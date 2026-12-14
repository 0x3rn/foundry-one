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
  type NormalizedStorageBucket,
  type StorageAnalyticsSummary,
  type StorageCapabilities,
  type StorageExposureSummary,
  type StorageListResult,
  type StorageObjectDownloadResult,
  type StorageProvider,
} from "@foundry/providers-core";
import { FirebaseCredentialError } from "@foundry/providers-firebase";
import { SupabaseCredentialError } from "@foundry/providers-supabase";
import type { ProviderName } from "@foundry/types";
import { createProviderFromConnection } from "@/lib/provider-factory";
import {
  AuthorizationError,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
  type Permission,
} from "@foundry/security";
import {
  parseStorageGetRequest,
  parseStoragePostRequest,
  scrubStorageAuditMetadata,
  StorageRequestValidationError,
} from "@/lib/storage-management";

const storageRateLimiter = new FixedWindowRateLimiter(90, 60_000);
const MIN_SNAPSHOT_INTERVAL_MS = 60_000;

interface StorageMetricSnapshotView {
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly capturedAt: string;
}

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function defaultStorageCapabilitiesFromService(service: StorageProvider): StorageCapabilities {
  return {
    listBuckets: Boolean(service.listBuckets),
    createBucket: Boolean(service.createBucket),
    updateBucket: Boolean(service.updateBucket),
    deleteBucket: Boolean(service.deleteBucket),
    listObjects: Boolean(service.listObjects),
    uploadObject: Boolean(service.uploadObject),
    downloadObject: Boolean(service.downloadObject),
    previewObject: Boolean(service.previewObject),
    signedUrls: Boolean(service.createSignedUrl),
    moveObject: Boolean(service.moveObject),
    copyObject: Boolean(service.copyObject),
    deleteObject: Boolean(service.deleteObjects),
    analytics: Boolean(service.getStorageAnalytics),
    exposureInspection: Boolean(service.inspectStorageExposure),
    databaseMetrics: false,
  };
}

function mapSnapshots(
  rows: readonly {
    readonly metricName: string;
    readonly value: number | { readonly toString: () => string };
    readonly unit: string | null;
    readonly capturedAt: Date;
  }[],
): readonly StorageMetricSnapshotView[] {
  return rows.map((row) => ({
    metricName: row.metricName,
    value: typeof row.value === "number" ? row.value : Number(row.value),
    ...(row.unit ? { unit: row.unit } : {}),
    capturedAt: row.capturedAt.toISOString(),
  }));
}

async function maybeRecordStorageSnapshots(
  database: ReturnType<typeof createDatabaseClient>,
  projectId: string,
  analytics: StorageAnalyticsSummary | undefined,
  existingSnapshots: readonly StorageMetricSnapshotView[],
): Promise<readonly StorageMetricSnapshotView[]> {
  if (!analytics || analytics.status === "unavailable") {
    return existingSnapshots;
  }

  const latestStorageMetric = existingSnapshots.find((entry) =>
    ["storage.bytes", "storage.objects", "storage.buckets"].includes(entry.metricName),
  );
  if (
    latestStorageMetric &&
    Date.now() - Date.parse(latestStorageMetric.capturedAt) < MIN_SNAPSHOT_INTERVAL_MS
  ) {
    return existingSnapshots;
  }

  const capturedAt = new Date();
  const entries = [
    {
      projectId,
      metricName: "storage.bytes",
      value: analytics.totalBytes,
      unit: "bytes",
      source: analytics.source,
      capturedAt,
    },
    {
      projectId,
      metricName: "storage.objects",
      value: analytics.totalObjects,
      unit: "objects",
      source: analytics.source,
      capturedAt,
    },
    {
      projectId,
      metricName: "storage.buckets",
      value: analytics.totalBuckets,
      unit: "buckets",
      source: analytics.source,
      capturedAt,
    },
    {
      projectId,
      metricName: "storage.public_buckets",
      value: analytics.publicBuckets,
      unit: "buckets",
      source: analytics.source,
      capturedAt,
    },
  ];

  try {
    await database.metricSnapshot.createMany({ data: entries });
    const appended: StorageMetricSnapshotView[] = entries.map((entry) => ({
      metricName: entry.metricName,
      value: entry.value,
      unit: entry.unit,
      capturedAt: capturedAt.toISOString(),
    }));
    return [...appended, ...existingSnapshots].slice(0, 32);
  } catch {
    return [...existingSnapshots];
  }
}

function sanitizeAttachmentFilename(path: string): string {
  const leaf = path.split("/").pop() || "download";
  return leaf.replace(/[\r\n"\\/]/g, "_");
}

function unsupportedCapability(
  operation: string,
  message: string,
  provider: ProviderName = "supabase",
): never {
  throw new ProviderError("capability_unsupported", message, {
    provider,
    operation,
  });
}

function handleStorageRouteError(error: unknown, forbiddenMessage: string): Response | undefined {
  if (error instanceof AuthConfigurationError) {
    return errorResponse(error.code, error.message, 503);
  }
  if (
    error instanceof StorageRequestValidationError ||
    error instanceof SupabaseCredentialError ||
    error instanceof FirebaseCredentialError
  ) {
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
        ? 409
        : error.code === "invalid_configuration"
          ? 400
          : error.code === "permission_missing"
            ? 403
            : 502,
    );
  }
  return undefined;
}

async function resolveProjectStorageContext(request: Request, projectId: string) {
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
      metricSnapshots: {
        where: {
          metricName: {
            in: [
              "storage.bytes",
              "storage.storage_bytes",
              "storage.objects",
              "storage.buckets",
              "storage.public_buckets",
            ],
          },
        },
        orderBy: { capturedAt: "desc" },
        take: 32,
        select: { metricName: true, value: true, unit: true, capturedAt: true },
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
        "STORAGE_UNAVAILABLE",
        "Connect a backend project before managing storage.",
        409,
      ),
    } as const;
  }

  const store = new PrismaProviderConnectionStore(client);
  const storedConnection = await store.findById(connection.id);
  if (!storedConnection) {
    return {
      database: client,
      error: errorResponse("STORAGE_UNAVAILABLE", "The provider connection is unavailable.", 409),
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

async function connectStorageProvider(
  providerName: ProviderName,
  encryptedCredential: Awaited<
    ReturnType<PrismaProviderConnectionStore["findById"]>
  > extends infer R
    ? R extends { readonly credential: infer C }
      ? C
      : never
    : never,
  operation: string,
): Promise<{ readonly lifecycle: ProviderLifecycle; readonly service: StorageProvider }> {
  const vault = new CredentialVault(createKeyringFromEnvironment());
  const credentials = vault.decrypt(encryptedCredential);
  const provider = await createProviderFromConnection({ provider: providerName, credentials });
  const lifecycle = new ProviderLifecycle(provider);
  const connectionState = await lifecycle.connect();
  if (connectionState.state === "disconnected" || connectionState.state === "credentials_expired") {
    await lifecycle.close();
    throw new ProviderError(
      "provider_unavailable",
      `The connected ${providerName} project is currently unavailable.`,
      { provider: providerName, operation, retryable: true },
    );
  }

  const capabilities = await provider.getCapabilities();
  const service = provider.services.storage;
  if (!capabilities.storage || !service) {
    await lifecycle.close();
    throw new ProviderError(
      "capability_unsupported",
      "Storage management is unavailable for this connection.",
      { provider: providerName, operation },
    );
  }

  return { lifecycle, service };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    const parsed = parseStorageGetRequest(request.url);
    const resolved = await resolveProjectStorageContext(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) {
      return resolved.error;
    }

    const { project, membership, storedConnection, principal, audit, scopeResolver } = resolved;
    const storedSnapshots = mapSnapshots(project.metricSnapshots);

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "storage.read",
        action: `storage.${parsed.resource}.read`,
        provider: storedConnection.provider,
        resourceType: "storage",
        ...(parsed.bucket
          ? { resourceId: parsed.path ? `${parsed.bucket}/${parsed.path}` : parsed.bucket }
          : {}),
        requestId: requestId(request),
        rateLimiter: storageRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const connected = await connectStorageProvider(
            storedConnection.provider,
            storedConnection.credential,
            `storage.${parsed.resource}.read`,
          );
          lifecycle = connected.lifecycle;
          const service = connected.service;

          if (parsed.resource === "buckets") {
            const buckets = service.listBuckets
              ? await service.listBuckets()
              : (await service.listFiles()).items.map((entry): NormalizedStorageBucket => ({
                  id: entry.id,
                  name: entry.name,
                  public: false,
                  visibility: "private",
                  ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
                }));
            return { buckets };
          }

          if (parsed.resource === "objects") {
            if (service.listObjects && parsed.query) {
              return service.listObjects(parsed.query);
            }
            const page = await service.listFiles(parsed.bucket);
            const fallback: StorageListResult = {
              bucket: parsed.bucket as string,
              prefix: parsed.prefix ?? "",
              items: page.items,
              limit: page.items.length || 100,
              offset: 0,
              hasMore: Boolean(page.nextCursor),
            };
            return fallback;
          }

          if (parsed.resource === "preview") {
            if (!service.previewObject) {
              unsupportedCapability("storage.preview.read", "Object preview is unsupported.");
            }
            return service.previewObject(parsed.bucket as string, parsed.path as string);
          }

          if (parsed.resource === "download") {
            if (!service.downloadObject) {
              unsupportedCapability("storage.download.read", "Object download is unsupported.");
            }
            return service.downloadObject(parsed.bucket as string, parsed.path as string);
          }

          if (parsed.resource === "exposure") {
            if (!service.inspectStorageExposure) {
              const summary: StorageExposureSummary = {
                status: "unsupported",
                reason: "Storage exposure inspection is unsupported by this provider adapter.",
                publicBucketCount: 0,
                privateBucketCount: 0,
                warnings: [],
                checkedAt: new Date().toISOString(),
              };
              return summary;
            }
            return service.inspectStorageExposure();
          }

          if (parsed.resource === "analytics") {
            const analytics = service.getStorageAnalytics
              ? await service.getStorageAnalytics()
              : undefined;
            const snapshots = await maybeRecordStorageSnapshots(
              database as ReturnType<typeof createDatabaseClient>,
              project.id,
              analytics,
              storedSnapshots,
            );
            return { analytics, snapshots };
          }

          const storageCapabilities = service.getStorageCapabilities
            ? await service.getStorageCapabilities()
            : defaultStorageCapabilitiesFromService(service);
          const buckets = service.listBuckets
            ? await service.listBuckets()
            : (await service.listFiles()).items.map((entry): NormalizedStorageBucket => ({
                id: entry.id,
                name: entry.name,
                public: false,
                visibility: "private",
              }));

          const targetBucket = parsed.bucket ?? buckets[0]?.id;
          let initialListing: StorageListResult | undefined;
          if (targetBucket && service.listObjects) {
            initialListing = await service.listObjects({
              bucket: targetBucket,
              ...(parsed.prefix ? { prefix: parsed.prefix } : {}),
              limit: 100,
              offset: 0,
              sortBy: "name",
              sortOrder: "asc",
            });
          }

          const analytics = service.getStorageAnalytics
            ? await service.getStorageAnalytics()
            : undefined;
          const snapshots = await maybeRecordStorageSnapshots(
            database as ReturnType<typeof createDatabaseClient>,
            project.id,
            analytics,
            storedSnapshots,
          );
          const exposure: StorageExposureSummary = service.inspectStorageExposure
            ? await service.inspectStorageExposure()
            : {
                status: "unsupported",
                reason: "Exposure inspection is unsupported by this provider adapter.",
                publicBucketCount: buckets.filter((entry) => entry.public).length,
                privateBucketCount: buckets.filter((entry) => !entry.public).length,
                warnings: [],
                checkedAt: new Date().toISOString(),
              };

          return {
            project: {
              id: project.id,
              name: project.name,
              environment: project.environment.toLowerCase(),
              provider: storedConnection.provider,
              actorRole: membership.role,
            },
            capabilities: storageCapabilities,
            buckets,
            ...(initialListing ? { initialListing } : {}),
            ...(analytics ? { analytics } : {}),
            exposure,
            snapshots,
          };
        },
      },
      scopeResolver,
      audit,
    );

    if (parsed.resource === "download") {
      const download = data as StorageObjectDownloadResult;
      const filename = sanitizeAttachmentFilename(download.path);
      return new Response(new Uint8Array(download.bytes), {
        status: 200,
        headers: {
          "Content-Type": download.contentType || "application/octet-stream",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(download.sizeBytes),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return Response.json({ data });
  } catch (error) {
    const handled = handleStorageRouteError(
      error,
      "You do not have permission to inspect storage for this project.",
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
    const input = await parseStoragePostRequest(request);
    const resolved = await resolveProjectStorageContext(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) {
      return resolved.error;
    }

    const { session, project, storedConnection, principal, audit, scopeResolver } = resolved;
    const confirmationStore = new PrismaConfirmationChallengeStore(resolved.database);

    const isBucketDelete = input.operation === "delete-bucket";
    const isPrepareBucketDelete = input.operation === "prepare-delete-bucket";
    const isBulkObjectDelete = input.operation === "delete-objects" && input.paths.length > 1;
    const isPrepareObjectDelete = input.operation === "prepare-delete-objects";

    const isDestructive =
      isBucketDelete || isPrepareBucketDelete || isBulkObjectDelete || isPrepareObjectDelete;

    const permission: Permission = isDestructive ? "destructive.execute" : "storage.write";
    const action = isBucketDelete
      ? "bucket.delete"
      : isBulkObjectDelete
        ? "storage.delete"
        : `storage.${input.operation}`;

    const expectedConfirmation = isBucketDelete
      ? { action: "bucket.delete" as const, token: input.confirmationToken }
      : isBulkObjectDelete
        ? { action: "storage.delete" as const, token: input.confirmationToken as string }
        : undefined;

    const targetResourceId =
      "bucket" in input
        ? "path" in input
          ? `${input.bucket}/${input.path}`
          : input.bucket
        : `${input.sourceBucket}/${input.sourcePath}`;

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action,
        ...(expectedConfirmation
          ? {
              expectedConfirmation,
              providedConfirmation: expectedConfirmation,
            }
          : {}),
        provider: storedConnection.provider,
        resourceType: input.operation.includes("bucket") ? "storage_bucket" : "storage_object",
        resourceId: targetResourceId,
        requestId: requestId(request),
        rateLimiter: storageRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        metadata: scrubStorageAuditMetadata(input),
        execute: async () => {
          const connected = await connectStorageProvider(
            storedConnection.provider,
            storedConnection.credential,
            action,
          );
          lifecycle = connected.lifecycle;
          const service = connected.service;

          switch (input.operation) {
            case "create-bucket": {
              if (!service.createBucket) {
                unsupportedCapability(action, "Bucket creation is unsupported.");
              }
              return service.createBucket({
                id: input.bucket,
                name: input.bucket,
                public: input.public,
                ...(input.fileSizeLimitBytes !== undefined
                  ? { fileSizeLimitBytes: input.fileSizeLimitBytes }
                  : {}),
                ...(input.allowedMimeTypes !== undefined
                  ? { allowedMimeTypes: input.allowedMimeTypes }
                  : {}),
              });
            }

            case "update-bucket": {
              if (!service.updateBucket) {
                unsupportedCapability(action, "Bucket updates are unsupported.");
              }
              return service.updateBucket(input.bucket, {
                ...(input.public !== undefined ? { public: input.public } : {}),
                ...(input.fileSizeLimitBytes !== undefined
                  ? { fileSizeLimitBytes: input.fileSizeLimitBytes }
                  : {}),
                ...(input.allowedMimeTypes !== undefined
                  ? { allowedMimeTypes: input.allowedMimeTypes }
                  : {}),
              });
            }

            case "prepare-delete-bucket": {
              if (!service.deleteBucket) {
                unsupportedCapability(action, "Bucket deletion is unsupported.");
              }
              return confirmationStore.create({
                workspaceId: project.workspaceId,
                projectId: project.id,
                actorUserId: session.user.id,
                action: "bucket.delete",
              });
            }

            case "delete-bucket": {
              if (!service.deleteBucket) {
                unsupportedCapability(action, "Bucket deletion is unsupported.");
              }
              await confirmationStore.claim({
                workspaceId: project.workspaceId,
                projectId: project.id,
                actorUserId: session.user.id,
                action: "bucket.delete",
                token: input.confirmationToken,
              });
              return service.deleteBucket(input.bucket, { emptyFirst: input.emptyFirst });
            }

            case "upload": {
              if (!service.uploadObject) {
                unsupportedCapability(action, "Object upload is unsupported.");
              }
              return service.uploadObject({
                bucket: input.bucket,
                path: input.path,
                bytes: input.bytes,
                contentType: input.contentType,
                ...(input.cacheControl ? { cacheControl: input.cacheControl } : {}),
                upsert: input.upsert,
              });
            }

            case "signed-url": {
              if (!service.createSignedUrl) {
                unsupportedCapability(action, "Signed URL generation is unsupported.");
              }
              return service.createSignedUrl(input.bucket, input.path, input.expiresInSeconds);
            }

            case "move-object": {
              if (!service.moveObject) {
                unsupportedCapability(action, "Moving or renaming objects is unsupported.");
              }
              return service.moveObject({
                sourceBucket: input.sourceBucket,
                sourcePath: input.sourcePath,
                destinationBucket: input.destinationBucket,
                destinationPath: input.destinationPath,
              });
            }

            case "copy-object": {
              if (!service.copyObject) {
                unsupportedCapability(action, "Copying objects is unsupported.");
              }
              return service.copyObject({
                sourceBucket: input.sourceBucket,
                sourcePath: input.sourcePath,
                destinationBucket: input.destinationBucket,
                destinationPath: input.destinationPath,
              });
            }

            case "prepare-delete-objects": {
              if (!service.deleteObjects) {
                unsupportedCapability(action, "Object deletion is unsupported.");
              }
              return confirmationStore.create({
                workspaceId: project.workspaceId,
                projectId: project.id,
                actorUserId: session.user.id,
                action: "storage.delete",
              });
            }

            case "delete-objects": {
              if (!service.deleteObjects) {
                unsupportedCapability(action, "Object deletion is unsupported.");
              }
              if (input.paths.length > 1) {
                await confirmationStore.claim({
                  workspaceId: project.workspaceId,
                  projectId: project.id,
                  actorUserId: session.user.id,
                  action: "storage.delete",
                  token: input.confirmationToken as string,
                });
              }
              return service.deleteObjects(input.bucket, input.paths);
            }
          }
        },
      },
      scopeResolver,
      audit,
    );

    const status = input.operation === "create-bucket" || input.operation === "upload" ? 201 : 200;
    return Response.json({ data }, { status });
  } catch (error) {
    const handled = handleStorageRouteError(
      error,
      "You do not have permission to perform this managed storage action.",
    );
    if (handled) return handled;
    throw error;
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
