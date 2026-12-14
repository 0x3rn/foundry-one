import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import { createDatabaseClient, PrismaAuditLogWriter } from "@foundry/database";
import {
  DEFAULT_OPERATIONAL_SCALING_POLICY,
  evaluateScalingPlan,
  ScalingPolicyValidationError,
  validateOperationalScalingPolicy,
  type OperationalScalingPolicy,
} from "@foundry/jobs";
import {
  AuthorizationError,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
} from "@foundry/security";

const scalingRateLimiter = new FixedWindowRateLimiter(30, 60_000);
const SCALING_PROVIDER_TAG = "foundry_scaling_policy";

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function integrationKey(projectId: string): string {
  return `scaling:${projectId}`;
}

function readStoredPolicy(raw: unknown): {
  readonly policy: OperationalScalingPolicy;
  readonly isDefault: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { policy: DEFAULT_OPERATIONAL_SCALING_POLICY, isDefault: true };
  }
  try {
    return {
      policy: validateOperationalScalingPolicy(raw),
      isDefault: false,
    };
  } catch {
    return { policy: DEFAULT_OPERATIONAL_SCALING_POLICY, isDefault: true };
  }
}

async function resolveProjectAccess(request: Request, projectId: string) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    return {
      error: errorResponse("UNAUTHENTICATED", "A valid session is required.", 401),
    } as const;
  }

  if (!projectId.trim()) {
    return {
      error: errorResponse("INVALID_PROJECT", "A valid project ID is required.", 400),
    } as const;
  }

  const client = createDatabaseClient();
  const project = await client.project.findFirst({
    where: {
      id: projectId,
      workspace: { members: { some: { userId: session.user.id } } },
    },
    select: {
      id: true,
      name: true,
      workspaceId: true,
      workspace: {
        select: {
          organizationId: true,
          members: { where: { userId: session.user.id }, select: { role: true }, take: 1 },
          projects: { select: { id: true } },
        },
      },
      providerConnections: {
        select: { provider: true },
      },
    },
  });

  if (!project || !project.workspace.members[0]) {
    return {
      database: client,
      error: errorResponse("FORBIDDEN", "You do not have access to this project.", 403),
    } as const;
  }

  const principal: AuthenticatedPrincipal = {
    userId: session.user.id,
    organizationId: project.workspace.organizationId,
    workspaceId: project.workspaceId,
    role: project.workspace.members[0].role,
  };

  return {
    database: client,
    session,
    project,
    principal,
  } as const;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const { projectId } = await context.params;
    const resolved = await resolveProjectAccess(request, projectId);
    database = "database" in resolved ? resolved.database : undefined;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { project, principal } = resolved;
    const audit = new PrismaAuditLogWriter(database!);
    const scopeResolver = {
      projectBelongsToWorkspace: async (candidateId: string, wsId: string) =>
        candidateId === project.id && wsId === project.workspaceId,
    };

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "analytics.read",
        action: "scaling.policy.read",
        resourceType: "scaling_policy",
        resourceId: project.id,
        requestId: requestId(request),
        rateLimiter: scalingRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const existing = await database!.integration.findUnique({
            where: {
              workspaceId_name: {
                workspaceId: project.workspaceId,
                name: integrationKey(project.id),
              },
            },
            select: { config: true, updatedAt: true },
          });

          const parsed = readStoredPolicy(existing?.config);
          const evaluation = evaluateScalingPlan(parsed.policy, {
            projectCount: project.workspace.projects.length,
            activeProviders: project.providerConnections.map((c) => c.provider),
          });

          return {
            projectId: project.id,
            projectName: project.name,
            isDefault: parsed.isDefault,
            updatedAt: existing?.updatedAt.toISOString() ?? null,
            policy: parsed.policy,
            evaluation,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
      return errorResponse("FORBIDDEN", "You cannot read scaling controls for this project.", 403);
    }
    if (error instanceof RateLimitError) {
      return errorResponse(error.code, error.message, 429);
    }
    return errorResponse("INTERNAL_ERROR", "Unable to load project scaling controls.", 500);
  } finally {
    await database?.$disconnect().catch(() => undefined);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const { projectId } = await context.params;
    const resolved = await resolveProjectAccess(request, projectId);
    database = "database" in resolved ? resolved.database : undefined;
    if ("error" in resolved && resolved.error) return resolved.error;

    const rawBody = (await request.json().catch(() => null)) as unknown;
    const validatedPolicy = validateOperationalScalingPolicy(rawBody);
    const { project, principal } = resolved;
    const audit = new PrismaAuditLogWriter(database!);
    const scopeResolver = {
      projectBelongsToWorkspace: async (candidateId: string, wsId: string) =>
        candidateId === project.id && wsId === project.workspaceId,
    };

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "workspace.manage",
        action: "scaling.policy.update",
        resourceType: "scaling_policy",
        resourceId: project.id,
        requestId: requestId(request),
        rateLimiter: scalingRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        metadata: {
          cacheMode: validatedPolicy.cacheStrategy.mode,
          metricSnapshotRetentionDays: validatedPolicy.retentionDays.metricSnapshots,
        },
        execute: async () => {
          const serializedConfig = JSON.parse(JSON.stringify(validatedPolicy));
          const saved = await database!.integration.upsert({
            where: {
              workspaceId_name: {
                workspaceId: project.workspaceId,
                name: integrationKey(project.id),
              },
            },
            update: {
              projectId: project.id,
              provider: SCALING_PROVIDER_TAG,
              status: "active",
              config: serializedConfig,
            },
            create: {
              workspaceId: project.workspaceId,
              projectId: project.id,
              name: integrationKey(project.id),
              provider: SCALING_PROVIDER_TAG,
              status: "active",
              config: serializedConfig,
            },
            select: { updatedAt: true },
          });

          const evaluation = evaluateScalingPlan(validatedPolicy, {
            projectCount: project.workspace.projects.length,
            activeProviders: project.providerConnections.map((c) => c.provider),
          });

          return {
            projectId: project.id,
            projectName: project.name,
            isDefault: false,
            updatedAt: saved.updatedAt.toISOString(),
            policy: validatedPolicy,
            evaluation,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (error instanceof ScalingPolicyValidationError) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
      return errorResponse(
        "FORBIDDEN",
        "Owner or admin access is required to change scaling controls.",
        403,
      );
    }
    if (error instanceof RateLimitError) {
      return errorResponse(error.code, error.message, 429);
    }
    return errorResponse("INTERNAL_ERROR", "Unable to save project scaling controls.", 500);
  } finally {
    await database?.$disconnect().catch(() => undefined);
  }
}
