import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  ALL_API_TOKEN_SCOPES,
  createDatabaseClient,
  PrismaApiTokenStore,
  PrismaAuditLogWriter,
  type ApiTokenScope,
} from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
} from "@foundry/security";

const tokenRateLimiter = new FixedWindowRateLimiter(30, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

export async function GET(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const url = new URL(request.url);
    const requestedWorkspaceId = url.searchParams.get("workspaceId")?.trim();

    const client = createDatabaseClient();
    database = client;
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
    const tokenStore = new PrismaApiTokenStore(client);
    const audit = new PrismaAuditLogWriter(client);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "credentials.manage",
        action: "api_token.list",
        resourceType: "api_token",
        requestId: requestId(request),
        rateLimiter: tokenRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => ({
          tokens: await tokenStore.listTokens(membership.workspaceId),
          availableScopes: ALL_API_TOKEN_SCOPES,
        }),
      },
      audit,
    );
    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can manage API tokens.", 403);
    }
    if (error instanceof RateLimitError) {
      return errorResponse(error.code, error.message, 429);
    }
    throw error;
  } finally {
    await database?.$disconnect();
  }
}

export async function POST(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return errorResponse("INVALID_INPUT", "JSON body is required.", 400);
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const requestedWorkspaceId =
      typeof body.workspaceId === "string" ? body.workspaceId.trim() : undefined;
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : undefined;
    const rawScopes = Array.isArray(body.scopes) ? body.scopes : [];
    const validScopeSet = new Set<string>(ALL_API_TOKEN_SCOPES);
    const scopes = rawScopes.filter(
      (s): s is ApiTokenScope => typeof s === "string" && validScopeSet.has(s),
    );
    if (!name || scopes.length === 0) {
      return errorResponse(
        "INVALID_INPUT",
        "Token name and at least one valid scope are required.",
        400,
      );
    }
    const expiresAt =
      typeof body.expiresInDays === "number" && body.expiresInDays > 0
        ? new Date(Date.now() + body.expiresInDays * 86_400_000)
        : undefined;

    const client = createDatabaseClient();
    database = client;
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
    const tokenStore = new PrismaApiTokenStore(client);
    const audit = new PrismaAuditLogWriter(client);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "credentials.manage",
        action: "api_token.create",
        resourceType: "api_token",
        requestId: requestId(request),
        rateLimiter: tokenRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: () =>
          tokenStore.createToken({
            workspaceId: membership.workspaceId,
            ...(projectId ? { projectId } : {}),
            userId: session.user.id,
            name,
            scopes,
            ...(expiresAt ? { expiresAt } : {}),
          }),
      },
      audit,
    );
    return Response.json({ data }, { status: 201 });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can create API tokens.", 403);
    }
    if (error instanceof RateLimitError) {
      return errorResponse(error.code, error.message, 429);
    }
    throw error;
  } finally {
    await database?.$disconnect();
  }
}

export async function DELETE(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const url = new URL(request.url);
    const tokenId = url.searchParams.get("tokenId")?.trim() ?? "";
    const requestedWorkspaceId = url.searchParams.get("workspaceId")?.trim();
    if (!tokenId) return errorResponse("INVALID_INPUT", "tokenId is required.", 400);

    const client = createDatabaseClient();
    database = client;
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
    const tokenStore = new PrismaApiTokenStore(client);
    const audit = new PrismaAuditLogWriter(client);

    const revoked = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "credentials.manage",
        action: "api_token.revoke",
        resourceType: "api_token",
        resourceId: tokenId,
        requestId: requestId(request),
        rateLimiter: tokenRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: () => tokenStore.revokeToken(membership.workspaceId, tokenId),
      },
      audit,
    );
    if (!revoked) return errorResponse("NOT_FOUND", "API token not found.", 404);
    return Response.json({ data: { token: revoked } });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can revoke API tokens.", 403);
    }
    if (error instanceof RateLimitError) {
      return errorResponse(error.code, error.message, 429);
    }
    throw error;
  } finally {
    await database?.$disconnect();
  }
}
