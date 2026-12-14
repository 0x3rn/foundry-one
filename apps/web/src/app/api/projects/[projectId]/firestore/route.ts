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
import {
  ProviderError,
  ProviderLifecycle,
  type DocumentFilterOperator,
  type DocumentValue,
} from "@foundry/providers-core";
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

const firestoreRateLimiter = new FixedWindowRateLimiter(90, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function handleFirestoreRouteError(error: unknown, forbiddenMessage: string): Response | undefined {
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

async function resolveFirestoreProject(request: Request, projectId: string) {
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
        "FIRESTORE_UNAVAILABLE",
        "Connect a Firebase project before managing Firestore.",
        409,
      ),
    } as const;
  }
  if (connection.provider !== "firebase") {
    return {
      database: client,
      error: errorResponse(
        "UNSUPPORTED_CAPABILITY",
        "Firestore explorer is only available for Firebase connections.",
        422,
      ),
    } as const;
  }

  const store = new PrismaProviderConnectionStore(client);
  const storedConnection = await store.findById(connection.id);
  if (!storedConnection) {
    return {
      database: client,
      error: errorResponse("FIRESTORE_UNAVAILABLE", "The provider connection is unavailable.", 409),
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
    const resolved = await resolveFirestoreProject(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const url = new URL(request.url);
    const resource = url.searchParams.get("resource") ?? "overview";
    const collectionPath = url.searchParams.get("collectionPath")?.trim() || undefined;
    const parentDocumentPath = url.searchParams.get("parentDocumentPath")?.trim() || undefined;
    const documentPath = url.searchParams.get("documentPath")?.trim() || undefined;
    const pageToken = url.searchParams.get("pageToken")?.trim() || undefined;
    const pageSizeRaw = Number(url.searchParams.get("pageSize") ?? 25);
    const pageSize = Number.isFinite(pageSizeRaw)
      ? Math.min(Math.max(Math.floor(pageSizeRaw), 1), 100)
      : 25;
    const filterField = url.searchParams.get("filterField")?.trim() || undefined;
    const filterOpRaw = url.searchParams.get("filterOp")?.trim();
    const filterValueRaw = url.searchParams.get("filterValue")?.trim();
    const orderByField = url.searchParams.get("orderByField")?.trim() || undefined;
    const orderDirRaw = url.searchParams.get("orderDirection")?.trim();

    let parsedFilterValue: DocumentValue | undefined;
    if (filterValueRaw !== undefined && filterValueRaw !== "") {
      try {
        parsedFilterValue = JSON.parse(filterValueRaw) as DocumentValue;
      } catch {
        parsedFilterValue = filterValueRaw;
      }
    }

    const { project, membership, storedConnection, principal, audit, scopeResolver } = resolved;
    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "database.read",
        action: `firestore.${resource}.read`,
        provider: storedConnection.provider,
        resourceType: "firestore",
        ...(documentPath
          ? { resourceId: documentPath }
          : collectionPath
            ? { resourceId: collectionPath }
            : {}),
        requestId: requestId(request),
        rateLimiter: firestoreRateLimiter,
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
          const capabilities = await provider.getCapabilities();
          const service = provider.services.documentDatabase;
          if (!capabilities.documentDatabase || !service) {
            throw new ProviderError(
              "capability_unsupported",
              "Firestore document explorer is unavailable for this Firebase connection.",
              { provider: "firebase", operation: `firestore.${resource}.read` },
            );
          }

          if (resource === "collections") {
            const collections = await service.listCollections(parentDocumentPath);
            return { collections };
          }
          if (resource === "document") {
            if (!documentPath) {
              throw new ProviderError(
                "invalid_configuration",
                "documentPath is required for resource=document.",
                { provider: "firebase", operation: "firestore.document.read" },
              );
            }
            return service.getDocument(documentPath);
          }
          if (resource === "documents") {
            if (!collectionPath) {
              throw new ProviderError(
                "invalid_configuration",
                "collectionPath is required for resource=documents.",
                { provider: "firebase", operation: "firestore.documents.read" },
              );
            }
            return service.listDocuments({
              collectionPath,
              pageSize,
              ...(pageToken ? { pageToken } : {}),
              ...(filterField ? { filterField } : {}),
              ...(filterOpRaw ? { filterOp: filterOpRaw as DocumentFilterOperator } : {}),
              ...(parsedFilterValue !== undefined ? { filterValue: parsedFilterValue } : {}),
              ...(orderByField ? { orderByField } : {}),
              ...(orderDirRaw ? { orderDirection: orderDirRaw as "ASCENDING" | "DESCENDING" } : {}),
            });
          }
          if (resource === "indexes") {
            const indexes = service.listIndexes ? await service.listIndexes() : [];
            return { indexes };
          }

          const collections = await service.listCollections(parentDocumentPath);
          const selectedCollection = collectionPath ?? collections[0];
          const documents = selectedCollection
            ? await service.listDocuments({ collectionPath: selectedCollection, pageSize })
            : undefined;
          const indexes = service.listIndexes ? await service.listIndexes().catch(() => []) : [];

          return {
            project: {
              id: project.id,
              name: project.name,
              environment: project.environment.toLowerCase(),
              provider: storedConnection.provider,
              actorRole: membership.role,
            },
            capabilities,
            collections,
            selectedCollection,
            documents,
            indexes,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleFirestoreRouteError(
      error,
      "You do not have permission to read Firestore data for this project.",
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
      return errorResponse("INVALID_INPUT", "Firestore mutation body must be a JSON object.", 400);
    }
    const payload = body as Record<string, unknown>;
    const operation = typeof payload.operation === "string" ? payload.operation : "";
    if (
      ![
        "create-document",
        "update-document",
        "duplicate-document",
        "prepare-delete",
        "delete-document",
      ].includes(operation)
    ) {
      return errorResponse("INVALID_OPERATION", "Unsupported Firestore mutation operation.", 400);
    }

    const resolved = await resolveFirestoreProject(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;
    const { session, project, storedConnection, principal, audit, scopeResolver } = resolved;
    const confirmationStore = new PrismaConfirmationChallengeStore(resolved.database);

    const isDelete = operation === "delete-document";
    const isDestructive = isDelete || operation === "prepare-delete";
    const permission: Permission = isDestructive ? "destructive.execute" : "database.write";
    const confirmationToken =
      typeof payload.confirmationToken === "string" ? payload.confirmationToken : undefined;
    const resourceId =
      typeof payload.documentPath === "string"
        ? payload.documentPath
        : typeof payload.sourceDocumentPath === "string"
          ? payload.sourceDocumentPath
          : typeof payload.collectionPath === "string"
            ? payload.collectionPath
            : undefined;

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action: isDelete ? "document.delete" : `firestore.${operation}`,
        ...(isDelete
          ? {
              expectedConfirmation: {
                action: "document.delete" as const,
                token: confirmationToken ?? "",
              },
              providedConfirmation: {
                action: "document.delete" as const,
                token: confirmationToken ?? "",
              },
            }
          : {}),
        provider: storedConnection.provider,
        resourceType: "firestore_document",
        ...(resourceId ? { resourceId } : {}),
        requestId: requestId(request),
        rateLimiter: firestoreRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        execute: async () => {
          if (operation === "prepare-delete") {
            const targetPath =
              typeof payload.documentPath === "string" ? payload.documentPath.trim() : "";
            if (!targetPath) {
              throw new ProviderError(
                "invalid_configuration",
                "documentPath is required to confirm deletion.",
                { provider: "firebase", operation: "firestore.prepare-delete" },
              );
            }
            const challenge = await confirmationStore.create({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: session.user.id,
              action: "document.delete",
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
          const service = provider.services.documentDatabase;
          if (!service) {
            throw new ProviderError(
              "capability_unsupported",
              "Firestore service is unavailable on this connection.",
              { provider: "firebase", operation: `firestore.${operation}` },
            );
          }

          if (operation === "create-document") {
            const fields =
              payload.fields && typeof payload.fields === "object" && !Array.isArray(payload.fields)
                ? (payload.fields as Readonly<Record<string, DocumentValue>>)
                : null;
            if (typeof payload.collectionPath !== "string" || !fields) {
              throw new ProviderError(
                "invalid_configuration",
                "collectionPath and fields object are required.",
                { provider: "firebase", operation: "firestore.create-document" },
              );
            }
            return service.createDocument({
              collectionPath: payload.collectionPath,
              ...(typeof payload.documentId === "string" && payload.documentId.trim()
                ? { documentId: payload.documentId.trim() }
                : {}),
              fields,
            });
          }

          if (operation === "update-document") {
            const fields =
              payload.fields && typeof payload.fields === "object" && !Array.isArray(payload.fields)
                ? (payload.fields as Readonly<Record<string, DocumentValue>>)
                : null;
            if (typeof payload.documentPath !== "string" || !fields) {
              throw new ProviderError(
                "invalid_configuration",
                "documentPath and fields object are required.",
                { provider: "firebase", operation: "firestore.update-document" },
              );
            }
            return service.updateDocument({
              documentPath: payload.documentPath,
              fields,
              ...(typeof payload.merge === "boolean" ? { merge: payload.merge } : {}),
            });
          }

          if (operation === "duplicate-document") {
            if (
              typeof payload.sourceDocumentPath !== "string" ||
              typeof payload.targetDocumentId !== "string"
            ) {
              throw new ProviderError(
                "invalid_configuration",
                "sourceDocumentPath and targetDocumentId are required.",
                { provider: "firebase", operation: "firestore.duplicate-document" },
              );
            }
            return service.duplicateDocument({
              sourceDocumentPath: payload.sourceDocumentPath,
              targetDocumentId: payload.targetDocumentId,
              ...(typeof payload.targetCollectionPath === "string"
                ? { targetCollectionPath: payload.targetCollectionPath }
                : {}),
            });
          }

          if (typeof payload.documentPath !== "string" || !payload.documentPath.trim()) {
            throw new ProviderError("invalid_configuration", "documentPath is required.", {
              provider: "firebase",
              operation: "firestore.delete-document",
            });
          }
          await confirmationStore.claim({
            workspaceId: project.workspaceId,
            projectId: project.id,
            actorUserId: session.user.id,
            action: "document.delete",
            token: confirmationToken ?? "",
          });
          return service.deleteDocument(payload.documentPath);
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data }, { status: operation === "create-document" ? 201 : 200 });
  } catch (error) {
    const handled = handleFirestoreRouteError(
      error,
      "You do not have permission to mutate Firestore documents for this project.",
    );
    if (handled) return handled;
    throw error;
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
