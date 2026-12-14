import { randomUUID } from "node:crypto";
import {
  AiDiagnosticSafetyError,
  runAiDiagnostic,
  type AiDiagnosticMode,
} from "@foundry/analytics";
import { AuthConfigurationError, type AuthenticatedPrincipal } from "@foundry/auth";
import { PrismaAuditLogWriter } from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
  type Permission,
} from "@foundry/security";
import {
  createRequestAuth,
  createRequestRateLimiter,
  getFoundryCloudflareContext,
} from "@/lib/cloudflare-runtime";

const aiRateLimiter = new FixedWindowRateLimiter(30, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

function readSchemaTables(rawConfig: unknown) {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) return [];
  const snap = (rawConfig as Record<string, unknown>).snapshot;
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return [];
  const tables = (snap as Record<string, unknown>).tables;
  if (!Array.isArray(tables)) return [];
  return tables
    .map((t) => {
      if (!t || typeof t !== "object") return null;
      const rec = t as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name : "";
      if (!name) return null;
      const schema = typeof rec.schema === "string" ? rec.schema : "public";
      const columns = Array.isArray(rec.columns)
        ? rec.columns
            .map((c) =>
              c && typeof c === "object" && typeof (c as Record<string, unknown>).name === "string"
                ? ((c as Record<string, unknown>).name as string)
                : "",
            )
            .filter(Boolean)
        : [];
      return { schema, name, columns };
    })
    .filter((item): item is { schema: string; name: string; columns: string[] } => item !== null);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let disposeDb: (() => Promise<void>) | undefined;

  try {
    const cf = await getFoundryCloudflareContext();
    const requestAuth = createRequestAuth(cf.env);
    const client = requestAuth.database;
    disposeDb = requestAuth.dispose;
    const session = await requestAuth.auth.api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);

    const { projectId } = await context.params;
    if (!projectId.trim()) return errorResponse("INVALID_PROJECT", "A project is required.", 400);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const mode = typeof body?.mode === "string" ? body.mode : "security";
    const question = typeof body?.question === "string" ? body.question.trim() : "";
    if (!["sql", "security", "logs", "performance"].includes(mode)) {
      return errorResponse(
        "INVALID_INPUT",
        "mode must be sql, security, logs, or performance.",
        400,
      );
    }
    if (!question) {
      return errorResponse("INVALID_INPUT", "question is required.", 400);
    }

    // Strictly exclude Credential relation — AI diagnostics never touches secret ciphertext or keys.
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
          },
        },
        providerConnections: {
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { provider: true, status: true },
        },
        securityFindings: {
          where: { state: { in: ["open", "acknowledged"] } },
          orderBy: { lastSeenAt: "desc" },
          take: 25,
          select: {
            id: true,
            severity: true,
            state: true,
            title: true,
            resourceType: true,
            resourceId: true,
            evidence: true,
          },
        },
        metricSnapshots: {
          orderBy: { capturedAt: "desc" },
          take: 25,
          select: { metricName: true, value: true },
        },
      },
    });
    if (!project) return errorResponse("FORBIDDEN", "You cannot access this project.", 403);
    const membership = project.workspace.members[0];
    if (!membership) return errorResponse("FORBIDDEN", "Workspace membership required.", 403);

    const schemaIntegration = await client.integration.findFirst({
      where: {
        workspaceId: project.workspaceId,
        projectId: project.id,
        provider: "schema_snapshot",
      },
      orderBy: { createdAt: "desc" },
      select: { config: true },
    });

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: project.workspace.organizationId,
      workspaceId: project.workspaceId,
      role: membership.role,
    };
    const audit = new PrismaAuditLogWriter(client);
    const scopeResolver = {
      projectBelongsToWorkspace: async (candidateId: string, wsId: string) =>
        candidateId === project.id && wsId === project.workspaceId,
    };
    const permission: Permission = mode === "sql" ? "sql.execute" : "analytics.read";
    const conn = project.providerConnections[0];

    const metricsMap: Record<string, number | null> = {};
    for (const snap of project.metricSnapshots) {
      if (!(snap.metricName in metricsMap)) {
        metricsMap[snap.metricName] = Number(snap.value);
      }
    }

    const result = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action: `ai.diagnose.${mode}`,
        provider: conn?.provider,
        resourceType: "ai_diagnostic",
        resourceId: mode,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", aiRateLimiter),
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        execute: () =>
          runAiDiagnostic(
            {
              mode: mode as AiDiagnosticMode,
              question,
              projectId: project.id,
              projectName: project.name,
              provider: conn?.provider ?? "unassigned",
              tables: readSchemaTables(schemaIntegration?.config),
              findings: project.securityFindings.map((f) => {
                const ev =
                  f.evidence && typeof f.evidence === "object" && !Array.isArray(f.evidence)
                    ? (f.evidence as Record<string, unknown>)
                    : {};
                return {
                  id: f.id,
                  ruleCode: typeof ev.ruleCode === "string" ? ev.ruleCode : f.resourceType,
                  severity: f.severity,
                  state: f.state,
                  title: f.title,
                  ...(f.resourceId ? { resourceId: f.resourceId } : {}),
                };
              }),
              securityScore: metricsMap["security.score"] ?? null,
              metrics: metricsMap,
            },
            {
              workersAi: cf.env.AI,
              workersAiModel: cf.env.CLOUDFLARE_AI_MODEL,
              aiGatewayId: cf.env.CLOUDFLARE_AI_GATEWAY_ID,
            },
          ),
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data: result });
  } catch (error) {
    if (error instanceof AiDiagnosticSafetyError)
      return errorResponse(error.code, error.message, 400);
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
      return errorResponse("FORBIDDEN", "You do not have permission to run AI diagnostics.", 403);
    }
    if (error instanceof RateLimitError) return errorResponse(error.code, error.message, 429);
    throw error;
  } finally {
    await disposeDb?.();
  }
}
