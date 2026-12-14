import { randomUUID } from "node:crypto";
import { AiDiagnosticSafetyError, runAiDiagnostic } from "@foundry/analytics";
import { AuthConfigurationError, type AuthenticatedPrincipal } from "@foundry/auth";
import { PrismaAuditLogWriter, type PrismaClient } from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
} from "@foundry/security";
import {
  createRequestAuth,
  createRequestRateLimiter,
  getFoundryCloudflareContext,
} from "@/lib/cloudflare-runtime";

const globalAiLimiter = new FixedWindowRateLimiter(30, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

export async function POST(request: Request): Promise<Response> {
  let disposeDb: (() => Promise<void>) | undefined;

  try {
    const cf = await getFoundryCloudflareContext();
    const requestAuth = createRequestAuth(cf.env);
    const client: PrismaClient = requestAuth.database;
    disposeDb = requestAuth.dispose;
    const session = await requestAuth.auth.api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const requestedWorkspaceId =
      typeof body?.workspaceId === "string" ? body.workspaceId.trim() : undefined;
    const question = typeof body?.question === "string" ? body.question.trim() : "";
    if (!question) return errorResponse("INVALID_INPUT", "question is required.", 400);

    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: { workspaceId: true, role: true, workspace: { select: { organizationId: true } } },
    });
    if (!membership) return errorResponse("FORBIDDEN", "Workspace membership required.", 403);

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };
    const audit = new PrismaAuditLogWriter(client);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "analytics.read",
        action: "ai.diagnose.global_health",
        resourceType: "ai_diagnostic",
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", globalAiLimiter),
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => {
          const projects = await client.project.findMany({
            where: { workspaceId: membership.workspaceId },
            select: {
              id: true,
              name: true,
              environment: true,
              providerConnections: {
                take: 1,
                select: { provider: true, status: true },
              },
              securityFindings: {
                where: { state: { in: ["open", "acknowledged"] } },
                select: { severity: true },
              },
              metricSnapshots: {
                where: { metricName: "security.score" },
                orderBy: { capturedAt: "desc" },
                take: 1,
                select: { value: true },
              },
            },
          });

          return runAiDiagnostic(
            {
              mode: "global_health",
              question,
              workspaceProjects: projects.map((p) => ({
                id: p.id,
                name: p.name,
                environment: p.environment,
                provider: p.providerConnections[0]?.provider ?? "unassigned",
                connectionStatus: p.providerConnections[0]?.status ?? "not_connected",
                securityScore: p.metricSnapshots[0] ? Number(p.metricSnapshots[0].value) : null,
                openFindings: p.securityFindings.length,
                criticalFindings: p.securityFindings.filter((f) => f.severity === "critical")
                  .length,
              })),
            },
            {
              workersAi: cf.env.AI,
              workersAiModel: cf.env.CLOUDFLARE_AI_MODEL,
              aiGatewayId: cf.env.CLOUDFLARE_AI_GATEWAY_ID,
            },
          );
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AiDiagnosticSafetyError)
      return errorResponse(error.code, error.message, 400);
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "You do not have permission to run AI diagnostics.", 403);
    }
    if (error instanceof RateLimitError) return errorResponse(error.code, error.message, 429);
    throw error;
  } finally {
    await disposeDb?.();
  }
}
