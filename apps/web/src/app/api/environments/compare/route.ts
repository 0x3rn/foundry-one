import { randomUUID } from "node:crypto";
import {
  buildUnifiedTimeline,
  compareEnvironments,
  groupLogicalApplications,
  type UnifiedTimelineEventKind,
} from "@foundry/analytics";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaEnvironmentStore,
} from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
  WorkspaceScopeError,
} from "@foundry/security";
import type { EnvironmentName, ProviderName } from "@foundry/types";

const envCompareRateLimiter = new FixedWindowRateLimiter(60, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

export async function GET(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);

    const url = new URL(request.url);
    const requestedWorkspaceId = url.searchParams.get("workspaceId")?.trim();
    const baselineId = url.searchParams.get("baselineId")?.trim();
    const targetId = url.searchParams.get("targetId")?.trim();
    const providerFilter = (url.searchParams.get("provider")?.trim() || "all") as
      ProviderName | "all";
    const environmentFilter = (url.searchParams.get("environment")?.trim() || "all") as
      EnvironmentName | "all";
    const kindFilter = (url.searchParams.get("kind")?.trim() || "all") as
      UnifiedTimelineEventKind | "all";

    const client = createDatabaseClient();
    database = client;
    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        workspaceId: true,
        role: true,
        workspace: { select: { organizationId: true, name: true } },
      },
    });
    if (!membership) {
      return errorResponse("FORBIDDEN", "You do not have access to this workspace.", 403);
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };
    const audit = new PrismaAuditLogWriter(client);
    const store = new PrismaEnvironmentStore(client);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "analytics.read",
        action: "environments.compare.read",
        resourceType: "environment_comparison",
        requestId: requestId(request),
        rateLimiter: envCompareRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => {
          const context = await store.loadWorkspaceEnvironmentContext(membership.workspaceId);
          const logicalApplications = groupLogicalApplications(context.environments);

          const resolvedBaseline =
            context.environments.find((env) => env.id === baselineId) ?? context.environments[0];
          const resolvedTarget =
            context.environments.find((env) => env.id === targetId) ??
            context.environments.find((env) => env.id !== resolvedBaseline?.id) ??
            resolvedBaseline;

          const comparison =
            resolvedBaseline && resolvedTarget
              ? compareEnvironments(resolvedBaseline, resolvedTarget)
              : null;

          const timeline = buildUnifiedTimeline(context.timeline, {
            provider: providerFilter,
            environment: environmentFilter,
            kind: kindFilter,
            limit: 100,
          });

          return {
            workspaceId: membership.workspaceId,
            workspaceName: membership.workspace.name,
            logicalApplications,
            environments: context.environments,
            ...(resolvedBaseline ? { baselineId: resolvedBaseline.id } : {}),
            ...(resolvedTarget ? { targetId: resolvedTarget.id } : {}),
            comparison,
            timeline,
          };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
      return errorResponse("FORBIDDEN", "You do not have permission to compare environments.", 403);
    }
    if (error instanceof RateLimitError) {
      return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)),
        },
      });
    }
    throw error;
  } finally {
    await database?.$disconnect();
  }
}
