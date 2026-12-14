import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaGlobalSearchStore,
} from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
  WorkspaceScopeError,
} from "@foundry/security";
import { buildPermittedQuickActions } from "@/lib/alerts-search";

const searchRateLimiter = new FixedWindowRateLimiter(120, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

export async function GET(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) {
      return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    }
    const url = new URL(request.url);
    const q = url.searchParams.get("q")?.trim() ?? "";
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;

    database = createDatabaseClient();
    const membership = await database.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(workspaceId ? { workspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        workspaceId: true,
        role: true,
        workspace: { select: { organizationId: true } },
      },
    });
    if (!membership) {
      return errorResponse("FORBIDDEN", "You cannot search this workspace.", 403);
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };

    const searchStore = new PrismaGlobalSearchStore(database);
    const audit = new PrismaAuditLogWriter(database);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "workspace.view",
        action: "search.query",
        resourceType: "workspace_search",
        resourceId: membership.workspaceId,
        requestId: request.headers.get("x-request-id")?.trim() || randomUUID(),
        rateLimiter: searchRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => {
          const results = await searchStore.searchWorkspace({
            workspaceId: membership.workspaceId,
            role: membership.role,
            query: q,
          });
          const actions = buildPermittedQuickActions(membership.role).filter(
            (action) =>
              !q ||
              action.label.toLowerCase().includes(q.toLowerCase()) ||
              action.description.toLowerCase().includes(q.toLowerCase()),
          );
          return { results, actions };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
      return errorResponse("FORBIDDEN", "You cannot search this workspace.", 403);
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
    return errorResponse("SEARCH_FAILED", "Unable to run global workspace search.", 500);
  } finally {
    await database?.$disconnect();
  }
}
