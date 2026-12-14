import { randomUUID } from "node:crypto";
import {
  ApiTokenAuthError,
  createDatabaseClient,
  PrismaApiTokenStore,
  PrismaAuditLogWriter,
  type ApiTokenScope,
  type VerifiedApiTokenPrincipal,
} from "@foundry/database";
import { FixedWindowRateLimiter, RateLimitError } from "@foundry/security";

const publicApiLimiter = new FixedWindowRateLimiter(120, 60_000);

export interface AuthenticatedPublicApiContext {
  readonly database: ReturnType<typeof createDatabaseClient>;
  readonly principal: VerifiedApiTokenPrincipal;
  readonly audit: PrismaAuditLogWriter;
  readonly requestId: string;
}

export function publicApiError(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

export function extractBearerToken(authorizationHeader: string | null): string {
  if (!authorizationHeader) {
    throw new ApiTokenAuthError(
      "INVALID_API_TOKEN",
      "Authorization Bearer token is required.",
      401,
    );
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    throw new ApiTokenAuthError(
      "INVALID_API_TOKEN",
      "Authorization header must use Bearer scheme.",
      401,
    );
  }
  return match[1].trim();
}

export async function authenticatePublicApiRequest(input: {
  readonly request: Request;
  readonly requiredScope: ApiTokenScope;
  readonly projectId?: string;
  readonly action: string;
  readonly resourceType: string;
}): Promise<{ readonly context: AuthenticatedPublicApiContext } | { readonly error: Response }> {
  const reqId = input.request.headers.get("x-request-id")?.trim() || randomUUID();
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const rawToken = extractBearerToken(input.request.headers.get("authorization"));
    database = createDatabaseClient();
    const tokenStore = new PrismaApiTokenStore(database);
    const principal = await tokenStore.verifyBearerToken({
      rawToken,
      requiredScope: input.requiredScope,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });

    publicApiLimiter.consume(`token:${principal.tokenId}`);

    if (input.projectId) {
      const owned = await database.project.findFirst({
        where: { id: input.projectId, workspaceId: principal.workspaceId },
        select: { id: true },
      });
      if (!owned) {
        await database.$disconnect();
        return {
          error: publicApiError(
            "FORBIDDEN",
            "Project is outside the API token workspace scope.",
            403,
          ),
        };
      }
    }

    const audit = new PrismaAuditLogWriter(database);
    await audit.write({
      workspaceId: principal.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      actorUserId: principal.userId,
      action: input.action,
      resourceType: input.resourceType,
      ...(input.projectId ? { resourceId: input.projectId } : {}),
      result: "success",
      requestId: reqId,
      metadata: {
        authMode: "api_token",
        tokenId: principal.tokenId,
        requiredScope: input.requiredScope,
      },
    });

    return {
      context: {
        database,
        principal,
        audit,
        requestId: reqId,
      },
    };
  } catch (error) {
    await database?.$disconnect();
    if (error instanceof ApiTokenAuthError) {
      return { error: publicApiError(error.code, error.message, error.statusCode) };
    }
    if (error instanceof RateLimitError) {
      return {
        error: new Response(
          JSON.stringify({ error: { code: error.code, message: error.message } }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)),
            },
          },
        ),
      };
    }
    return {
      error: publicApiError("PUBLIC_API_AUTH_ERROR", "Unable to authenticate API request.", 500),
    };
  }
}
