import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  ConfirmationChallengeError,
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaConfirmationChallengeStore,
  PrismaProviderConnectionStore,
} from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault, VaultError } from "@foundry/encryption";
import { ProviderError, ProviderLifecycle } from "@foundry/providers-core";
import { FirebaseCredentialError } from "@foundry/providers-firebase";
import {
  AuthorizationError,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
  type Permission,
} from "@foundry/security";
import { createProviderFromConnection } from "@/lib/provider-factory";

const realtimeRateLimiter = new FixedWindowRateLimiter(90, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function isRootPath(path: string): boolean {
  return path.trim().replace(/^\/+|\/+$/g, "").length === 0;
}

function handleRealtimeRouteError(error: unknown, forbiddenMessage: string): Response | undefined {
  if (error instanceof AuthConfigurationError) {
    return errorResponse(error.code, error.message, 503);
  }
  if (error instanceof FirebaseCredentialError) {
    return errorResponse(error.code, error.message, 400);
  }
  if (error instanceof VaultError) {
    return errorResponse(error.code, "Credential encryption is not configured.", 503);
  }
  if (error instanceof ConfirmationChallengeError) {
    return errorResponse(error.code, error.message, 409);
  }
  if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
    return errorResponse("FORBIDDEN", forbiddenMessage, 403);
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
  if (error instanceof ProviderError) {
    return errorResponse(
      error.code,
      error.message,
      error.code === "capability_unsupported"
        ? 422
        : error.code === "invalid_configuration"
          ? 400
          : error.code === "permission_missing"
            ? 403
            : 502,
    );
  }
  return undefined;
}

async function resolveRealtimeProject(request: Request, projectId: string) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    return {
      error: errorResponse("UNAUTHENTICATED", "A valid session is required.", 401),
    } as const;
  }
  if (!projectId.trim()) {
    return { error: errorResponse("INVALID_PROJECT", "A project is required.", 400) } as const;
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
      environment: true,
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
        select: { id: true, provider: true },
      },
    },
  });
  if (!project) {
    return {
      database: client,
      error: errorResponse("FORBIDDEN", "You cannot access this project.", 403),
    } as const;
  }
  const membership = project.workspace.members[0];
  const connection = project.providerConnections[0];
  if (!membership || !connection) {
    return {
      database: client,
      error: errorResponse(
        "REALTIME_UNAVAILABLE",
        "Connect a Firebase project before managing Realtime Database.",
        409,
      ),
    } as const;
  }
  if (connection.provider !== "firebase") {
    return {
      database: client,
      error: errorResponse(
        "UNSUPPORTED_CAPABILITY",
        "Realtime Database explorer is only available for Firebase connections.",
        422,
      ),
    } as const;
  }

  const store = new PrismaProviderConnectionStore(client);
  const storedConnection = await store.findById(connection.id);
  if (!storedConnection) {
    return {
      database: client,
      error: errorResponse("REALTIME_UNAVAILABLE", "The provider connection is unavailable.", 409),
    } as const;
  }

  const principal: AuthenticatedPrincipal = {
    userId: session.user.id,
    organizationId: project.workspace.organizationId,
    workspaceId: project.workspaceId,
    role: membership.role,
  };

  return {
    database: client,
    session,
    project,
    membership,
    storedConnection,
    principal,
    audit: new PrismaAuditLogWriter(client),
    scopeResolver: {
      projectBelongsToWorkspace: async (candidateProjectId: string, workspaceId: string) =>
        candidateProjectId === project.id && workspaceId === project.workspaceId,
    },
  } as const;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    const resolved = await resolveRealtimeProject(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const url = new URL(request.url);
    const resource = url.searchParams.get("resource") ?? "node";
    const path = url.searchParams.get("path") ?? "/";
    const shallow = url.searchParams.get("shallow") === "true";
    const { project, membership, storedConnection, principal, audit, scopeResolver } = resolved;

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "database.read",
        action: `realtime.${resource}.read`,
        provider: storedConnection.provider,
        resourceType: "realtime_database",
        resourceId: path,
        requestId: requestId(request),
        rateLimiter: realtimeRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const vault = new CredentialVault(createKeyringFromEnvironment());
          const credentials = vault.decrypt(storedConnection.credential);
          const provider = await createProviderFromConnection({
            provider: storedConnection.provider,
            credentials,
          });
          lifecycle = new ProviderLifecycle(provider);
          await lifecycle.connect();
          const service = provider.services.realtimeDatabase;
          if (!service || !service.isConfigured()) {
            throw new ProviderError(
              "capability_unsupported",
              "Realtime Database URL is not configured on this Firebase connection.",
              { provider: "firebase", operation: `realtime.${resource}.read` },
            );
          }

          if (resource === "export") {
            return { path, jsonText: await service.exportJson(path) };
          }
          const node = await service.readNode(path, { shallow });
          return {
            project: {
              id: project.id,
              name: project.name,
              environment: project.environment.toLowerCase(),
              provider: storedConnection.provider,
              actorRole: membership.role,
            },
            node,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleRealtimeRouteError(
      error,
      "You do not have permission to read Realtime Database data for this project.",
    );
    if (handled) return handled;
    throw error;
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorResponse("INVALID_JSON", "Request body must be valid JSON.", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("INVALID_INPUT", "Realtime mutation body must be a JSON object.", 400);
    }
    const payload = body as Record<string, unknown>;
    const operation = typeof payload.operation === "string" ? payload.operation : "";
    if (!["write-node", "delete-node", "import-json", "prepare-confirm"].includes(operation)) {
      return errorResponse("INVALID_OPERATION", "Unsupported Realtime Database operation.", 400);
    }

    const resolved = await resolveRealtimeProject(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;
    const { session, project, storedConnection, principal, audit, scopeResolver } = resolved;
    const confirmationStore = new PrismaConfirmationChallengeStore(resolved.database);

    const path = typeof payload.path === "string" ? payload.path : "";
    const needsCollectionConfirmation =
      operation === "import-json" || (operation === "write-node" && isRootPath(path));
    const needsDocumentConfirmation = operation === "delete-node";
    const isDestructive =
      operation === "prepare-confirm" || needsCollectionConfirmation || needsDocumentConfirmation;
    const permission: Permission = isDestructive ? "destructive.execute" : "database.write";
    const confirmationToken =
      typeof payload.confirmationToken === "string" ? payload.confirmationToken : undefined;
    const confirmationAction = needsDocumentConfirmation ? "document.delete" : "collection.delete";

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action: needsDocumentConfirmation
          ? "document.delete"
          : needsCollectionConfirmation
            ? "collection.delete"
            : `realtime.${operation}`,
        ...(needsDocumentConfirmation || needsCollectionConfirmation
          ? {
              expectedConfirmation: {
                action: confirmationAction,
                token: confirmationToken ?? "",
              },
              providedConfirmation: {
                action: confirmationAction,
                token: confirmationToken ?? "",
              },
            }
          : {}),
        provider: storedConnection.provider,
        resourceType: "realtime_database_node",
        resourceId: path || "/",
        requestId: requestId(request),
        rateLimiter: realtimeRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        execute: async () => {
          if (operation === "prepare-confirm") {
            const requestedAction =
              payload.confirmAction === "collection.delete"
                ? "collection.delete"
                : "document.delete";
            const challenge = await confirmationStore.create({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: session.user.id,
              action: requestedAction,
            });
            return { confirmation: challenge };
          }

          const vault = new CredentialVault(createKeyringFromEnvironment());
          const credentials = vault.decrypt(storedConnection.credential);
          const provider = await createProviderFromConnection({
            provider: storedConnection.provider,
            credentials,
          });
          lifecycle = new ProviderLifecycle(provider);
          await lifecycle.connect();
          const service = provider.services.realtimeDatabase;
          if (!service || !service.isConfigured()) {
            throw new ProviderError(
              "capability_unsupported",
              "Realtime Database URL is not configured on this Firebase connection.",
              { provider: "firebase", operation: `realtime.${operation}` },
            );
          }

          if (needsDocumentConfirmation || needsCollectionConfirmation) {
            await confirmationStore.claim({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: session.user.id,
              action: confirmationAction,
              token: confirmationToken ?? "",
            });
          }

          if (operation === "delete-node") {
            return service.deleteNode(path);
          }
          if (operation === "import-json") {
            if (typeof payload.jsonText !== "string") {
              throw new ProviderError("invalid_configuration", "jsonText is required.", {
                provider: "firebase",
                operation: "realtime.import-json",
              });
            }
            return service.importJson({ path, jsonText: payload.jsonText });
          }

          return service.writeNode({
            path,
            value: payload.value,
            ...(typeof payload.merge === "boolean" ? { merge: payload.merge } : {}),
          });
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleRealtimeRouteError(
      error,
      "You do not have permission to mutate Realtime Database nodes for this project.",
    );
    if (handled) return handled;
    throw error;
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
