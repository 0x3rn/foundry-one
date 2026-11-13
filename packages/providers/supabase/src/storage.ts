import { Buffer } from "node:buffer";
import { URL } from "node:url";
import type {
  CreateBucketInput,
  NormalizedFile,
  NormalizedStorageBucket,
  ProviderPage,
  StorageAnalyticsSummary,
  StorageBucketUsageEntry,
  StorageCapabilities,
  StorageExposureSummary,
  StorageExposureWarning,
  StorageListQuery,
  StorageListResult,
  StorageMimeBreakdownEntry,
  StorageMoveCopyInput,
  StorageObjectDownloadResult,
  StorageObjectPreview,
  StorageOrphanCandidate,
  StorageProvider,
  StorageSignedUrlResult,
  StorageUploadInput,
  UpdateBucketInput,
} from "@foundry/providers-core";
import { ProviderError } from "@foundry/providers-core";
import type { SupabaseCredentials, SupabaseDatabaseClient, SupabaseHttpClient } from "./index";

const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 100;
const MIN_SIGNED_URL_SECONDS = 60;
const MAX_SIGNED_URL_SECONDS = 3600;
const DEFAULT_PREVIEW_MAX_BYTES = 128 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 512 * 1024;
const MAX_DELETE_BATCH = 100;
const MAX_REST_ANALYTICS_BUCKETS = 40;
const MAX_REST_FOLDERS_PER_BUCKET = 20;
const STALE_OBJECT_DAYS = 30;

/** Context dependencies required by the Supabase storage adapter service. */
export interface SupabaseStorageServiceContext {
  readonly credentials: SupabaseCredentials;
  readonly client: SupabaseHttpClient;
  readonly databaseClient?: SupabaseDatabaseClient;
}

interface RawBucketRow {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly public?: unknown;
  readonly owner?: unknown;
  readonly file_size_limit?: unknown;
  readonly allowed_mime_types?: unknown;
  readonly created_at?: unknown;
  readonly updated_at?: unknown;
}

type BucketUsageRow = {
  readonly bucket_id: string;
  readonly object_count: string | number;
  readonly total_bytes: string | number;
  readonly last_modified_at: string | Date | null;
};

type LargestObjectRow = {
  readonly id: string | null;
  readonly bucket_id: string;
  readonly name: string;
  readonly size_bytes: string | number | null;
  readonly mime_type: string | null;
  readonly cache_control: string | null;
  readonly created_at: string | Date | null;
  readonly updated_at: string | Date | null;
  readonly last_accessed_at: string | Date | null;
};

type MimeBreakdownRow = {
  readonly mime_type: string;
  readonly object_count: string | number;
  readonly total_bytes: string | number;
};

type StoragePolicyRow = {
  readonly tablename: string;
  readonly policyname: string;
  readonly cmd: string;
  readonly roles: unknown;
  readonly qual: string | null;
  readonly with_check: string | null;
};

function projectHeaders(credentials: SupabaseCredentials): Readonly<Record<string, string>> {
  return {
    apikey: credentials.serviceRoleKey,
    Authorization: `Bearer ${credentials.serviceRoleKey}`,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asIsoString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  return undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asRecords(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
  );
}

function scrubStorageMessage(message: string, credentials?: SupabaseCredentials): string {
  let scrubbed = message
    .replace(/Bearer\s+[A-Za-z0-9\-_.~+/]+=*/gi, "Bearer [redacted]")
    .replace(/([?&]|\b)(token|apikey|access_token|refresh_token)=[^\s&"']+/gi, "$1$2=[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted-db-url]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-jwt]");

  if (credentials) {
    for (const secret of [
      credentials.serviceRoleKey,
      credentials.managementApiToken,
      credentials.databaseUrl,
    ]) {
      if (secret && secret.trim().length > 0) {
        scrubbed = scrubbed.split(secret).join("[redacted]");
      }
    }
  }

  return scrubbed.trim();
}

function hasControlOrQueryChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return value.includes("\\") || value.includes("?") || value.includes("#");
}

function normalizeBucketId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 63 || hasControlOrQueryChars(trimmed)) {
    throw new ProviderError("invalid_configuration", "Bucket ID contains invalid characters.", {
      provider: "supabase",
      operation: "validate bucket",
    });
  }
  if (trimmed.includes("/") || trimmed === "." || trimmed === "..") {
    throw new ProviderError("invalid_configuration", "Bucket ID must be a single segment.", {
      provider: "supabase",
      operation: "validate bucket",
    });
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) {
    throw new ProviderError(
      "invalid_configuration",
      "Bucket ID may contain only letters, numbers, dots, underscores, and hyphens.",
      { provider: "supabase", operation: "validate bucket" },
    );
  }
  return trimmed;
}

function normalizeObjectSegments(raw: string, allowEmpty: boolean): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (allowEmpty) return [];
    throw new ProviderError("invalid_configuration", "Object path is required.", {
      provider: "supabase",
      operation: "validate storage path",
    });
  }
  if (hasControlOrQueryChars(trimmed)) {
    throw new ProviderError(
      "invalid_configuration",
      "Object path contains disallowed control or query characters.",
      { provider: "supabase", operation: "validate storage path" },
    );
  }
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new ProviderError(
        "invalid_configuration",
        "Object path cannot contain relative traversal segments.",
        { provider: "supabase", operation: "validate storage path" },
      );
    }
  }
  if (!allowEmpty && segments.length === 0) {
    throw new ProviderError("invalid_configuration", "Object path cannot be empty.", {
      provider: "supabase",
      operation: "validate storage path",
    });
  }
  return segments;
}

function normalizeStoragePrefix(prefix?: string): string {
  if (!prefix) return "";
  const segments = normalizeObjectSegments(prefix, true);
  return segments.length > 0 ? `${segments.join("/")}/` : "";
}

function normalizeStoragePath(path: string): string {
  return normalizeObjectSegments(path, false).join("/");
}

function encodeStoragePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function clampListLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(limit)));
}

function clampSignedTtl(expiresInSeconds?: number): number {
  if (expiresInSeconds === undefined || !Number.isFinite(expiresInSeconds)) return 300;
  return Math.max(
    MIN_SIGNED_URL_SECONDS,
    Math.min(MAX_SIGNED_URL_SECONDS, Math.trunc(expiresInSeconds)),
  );
}

function normalizeAllowedMimeTypes(
  mimeTypes: readonly string[] | null | undefined,
): readonly string[] | null | undefined {
  if (mimeTypes === undefined) return undefined;
  if (mimeTypes === null) return null;
  const cleaned = mimeTypes
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !hasControlOrQueryChars(entry));
  return cleaned;
}

function mapSortColumn(
  sortBy?: StorageListQuery["sortBy"],
): "name" | "updated_at" | "created_at" | "last_accessed_at" {
  switch (sortBy) {
    case "updated_at":
    case "created_at":
    case "last_accessed_at":
      return sortBy;
    default:
      return "name";
  }
}

function normalizeBucketRecord(
  raw: RawBucketRow | Record<string, unknown>,
  fallbackId?: string,
  usage?: BucketUsageRow,
): NormalizedStorageBucket {
  const id = asString(raw.id) ?? asString(raw.name) ?? fallbackId ?? "unknown";
  const name = asString(raw.name) ?? id;
  const isPublic = Boolean(raw.public);
  const fileSizeLimitBytes = asFiniteNumber(raw.file_size_limit);
  const allowedMimeTypes = Array.isArray(raw.allowed_mime_types)
    ? raw.allowed_mime_types.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const owner = asString(raw.owner);
  const createdAt = asIsoString(raw.created_at);
  const updatedAt = asIsoString(raw.updated_at);
  const objectCount = usage ? asFiniteNumber(usage.object_count) : undefined;
  const totalBytes = usage ? asFiniteNumber(usage.total_bytes) : undefined;

  return {
    id,
    name,
    public: isPublic,
    visibility: isPublic ? "public" : "private",
    ...(fileSizeLimitBytes !== undefined ? { fileSizeLimitBytes } : {}),
    ...(allowedMimeTypes ? { allowedMimeTypes } : {}),
    ...(owner ? { owner } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(objectCount !== undefined ? { objectCount } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
  };
}

function normalizeObjectRecord(
  raw: Record<string, unknown>,
  bucket: string,
  prefix: string,
  visibility: "public" | "private",
): NormalizedFile {
  const name = asString(raw.name) ?? "unknown";
  const rawMetadata = asRecord(raw.metadata);
  const id = asString(raw.id);
  const isFolder = !id && !rawMetadata;
  const fullPath = isFolder
    ? `${prefix}${name}/`
    : prefix && !name.startsWith(prefix)
      ? `${prefix}${name}`
      : name;
  const sizeBytes = asFiniteNumber(rawMetadata?.size);
  const contentType = asString(rawMetadata?.mimetype);
  const cacheControl = asString(rawMetadata?.cacheControl);
  const etag = asString(rawMetadata?.eTag) ?? asString(rawMetadata?.etag);
  const createdAt = asIsoString(raw.created_at);
  const updatedAt = asIsoString(raw.updated_at);
  const lastAccessedAt = asIsoString(raw.last_accessed_at);

  return {
    id: id ?? `folder:${bucket}:${fullPath}`,
    name,
    bucket,
    bucketId: bucket,
    path: fullPath,
    isFolder,
    visibility,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(contentType ? { contentType } : {}),
    ...(cacheControl ? { cacheControl } : {}),
    ...(etag ? { etag } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(lastAccessedAt ? { lastAccessedAt } : {}),
    ...(rawMetadata ? { metadata: rawMetadata } : {}),
  };
}

function resolveSignedStorageUrl(projectUrl: string, rawUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) {
    const parsed = new URL(rawUrl);
    return parsed.toString();
  }
  const trimmed = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const path = trimmed.startsWith("/storage/v1/") ? trimmed : `/storage/v1${trimmed}`;
  return `${projectUrl}${path}`;
}

function classifyPreviewMimeType(contentType: string): "json" | "text" | "image" | "binary" {
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
  if (normalized === "application/json" || normalized.endsWith("+json")) {
    return "json";
  }
  // Render HTML and SVG strictly as source text so untrusted bucket uploads never execute scripts.
  if (
    normalized.startsWith("text/") ||
    normalized === "image/svg+xml" ||
    normalized === "application/xml" ||
    normalized === "text/xml" ||
    normalized === "application/javascript" ||
    normalized === "application/x-ndjson"
  ) {
    return "text";
  }
  if (
    normalized === "image/png" ||
    normalized === "image/jpeg" ||
    normalized === "image/webp" ||
    normalized === "image/gif" ||
    normalized === "image/avif"
  ) {
    return "image";
  }
  return "binary";
}

function decodePreviewBytes(
  bytes: Uint8Array,
  limit: number,
): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const truncated = bytes.byteLength > limit;
  const slice = truncated ? bytes.slice(0, limit) : bytes;
  const text = Buffer.from(slice).toString("utf8");
  return { text, truncated };
}

function extractRolesList(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value === "string") {
    return value
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

function isTemporaryStoragePath(path: string): boolean {
  const lower = path.toLowerCase();
  const fileName = lower.split("/").pop() ?? lower;
  return (
    fileName === ".emptyfolderplaceholder" ||
    fileName.endsWith(".tmp") ||
    lower.startsWith("tmp/") ||
    lower.startsWith("temp/") ||
    lower.includes("/tmp/") ||
    lower.includes("/temp/")
  );
}

function detectOrphanCandidate(file: NormalizedFile, nowMs: number): StorageOrphanCandidate | null {
  const path = file.path ?? file.name;
  const sizeBytes = file.sizeBytes ?? 0;
  if (isTemporaryStoragePath(path)) {
    return {
      bucket: file.bucket,
      path,
      sizeBytes,
      ...(file.contentType ? { contentType: file.contentType } : {}),
      ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}),
      ...(file.lastAccessedAt ? { lastAccessedAt: file.lastAccessedAt } : {}),
      reason: "temporary_prefix",
      detail: "Object sits under a temporary path or placeholder convention.",
    };
  }
  if (sizeBytes === 0 && !file.isFolder) {
    return {
      bucket: file.bucket,
      path,
      sizeBytes: 0,
      ...(file.contentType ? { contentType: file.contentType } : {}),
      ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}),
      ...(file.lastAccessedAt ? { lastAccessedAt: file.lastAccessedAt } : {}),
      reason: "zero_byte_object",
      detail: "Zero-byte object may indicate an aborted or incomplete upload.",
    };
  }
  const referenceIso = file.lastAccessedAt ?? file.updatedAt ?? file.createdAt;
  if (referenceIso) {
    const timestamp = Date.parse(referenceIso);
    const staleCutoffMs = STALE_OBJECT_DAYS * 24 * 60 * 60 * 1000;
    if (!Number.isNaN(timestamp) && nowMs - timestamp >= staleCutoffMs) {
      return {
        bucket: file.bucket,
        path,
        sizeBytes,
        ...(file.contentType ? { contentType: file.contentType } : {}),
        ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}),
        ...(file.lastAccessedAt ? { lastAccessedAt: file.lastAccessedAt } : {}),
        reason: "stale_unaccessed",
        detail: `No recorded access or update in at least ${STALE_OBJECT_DAYS} days.`,
      };
    }
  }
  return null;
}

/** Provider-neutral Supabase Storage service wrapping Storage v1 REST APIs and optional Postgres introspection. */
export class SupabaseStorageService implements StorageProvider {
  constructor(private readonly context: SupabaseStorageServiceContext) {}

  async listFiles(bucket?: string, cursor?: string): Promise<ProviderPage<NormalizedFile>> {
    if (!bucket) {
      const buckets = await this.listBuckets();
      return {
        items: buckets.map((entry) => ({
          id: entry.id,
          name: entry.name,
          bucket: "default",
          ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        })),
      };
    }

    const offset = cursor && /^\d+$/.test(cursor) ? Math.max(0, Number.parseInt(cursor, 10)) : 0;
    const result = await this.listObjects({
      bucket,
      offset,
      limit: DEFAULT_LIST_LIMIT,
    });
    return {
      items: result.items,
      ...(result.hasMore ? { nextCursor: String(offset + result.items.length) } : {}),
    };
  }

  async getStorageCapabilities(): Promise<StorageCapabilities> {
    const canReadDb = await this.canSelectTable("storage.objects");
    return {
      listBuckets: true,
      createBucket: true,
      updateBucket: true,
      deleteBucket: true,
      listObjects: true,
      uploadObject: true,
      downloadObject: true,
      previewObject: true,
      signedUrls: true,
      moveObject: true,
      copyObject: true,
      deleteObject: true,
      analytics: true,
      exposureInspection: true,
      databaseMetrics: canReadDb,
    };
  }

  async listBuckets(): Promise<readonly NormalizedStorageBucket[]> {
    const response = await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/bucket`,
      {
        method: "GET",
        headers: projectHeaders(this.context.credentials),
      },
      "list Supabase storage buckets",
    );
    const records = asRecords(await response.json());
    const usageMap = await this.readBucketUsageMap();

    return records
      .map((row) => {
        const id = asString(row.id) ?? asString(row.name) ?? "unknown";
        return normalizeBucketRecord(row, id, usageMap.get(id));
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async createBucket(input: CreateBucketInput): Promise<NormalizedStorageBucket> {
    const bucketId = normalizeBucketId(input.id);
    const name = input.name?.trim() ? normalizeBucketId(input.name) : bucketId;
    const fileSizeLimit =
      input.fileSizeLimitBytes === undefined
        ? undefined
        : input.fileSizeLimitBytes === null
          ? null
          : Math.max(1, Math.trunc(input.fileSizeLimitBytes));
    const allowedMimeTypes = normalizeAllowedMimeTypes(input.allowedMimeTypes);

    const payload: Record<string, unknown> = {
      id: bucketId,
      name,
      public: Boolean(input.public),
      ...(fileSizeLimit !== undefined ? { file_size_limit: fileSizeLimit } : {}),
      ...(allowedMimeTypes !== undefined ? { allowed_mime_types: allowedMimeTypes } : {}),
    };

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/bucket`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      `create storage bucket "${bucketId}"`,
    );

    return this.getBucketOrFallback(bucketId, payload);
  }

  async updateBucket(bucket: string, input: UpdateBucketInput): Promise<NormalizedStorageBucket> {
    const bucketId = normalizeBucketId(bucket);
    const current = await this.getBucket(bucketId);
    const fileSizeLimit =
      input.fileSizeLimitBytes === undefined
        ? (current?.fileSizeLimitBytes ?? null)
        : input.fileSizeLimitBytes === null
          ? null
          : Math.max(1, Math.trunc(input.fileSizeLimitBytes));
    const allowedMimeTypes =
      input.allowedMimeTypes === undefined
        ? (current?.allowedMimeTypes ?? null)
        : normalizeAllowedMimeTypes(input.allowedMimeTypes);

    const payload: Record<string, unknown> = {
      id: bucketId,
      name: current?.name ?? bucketId,
      public: input.public ?? current?.public ?? false,
      file_size_limit: fileSizeLimit,
      allowed_mime_types: allowedMimeTypes ?? null,
    };

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/bucket/${encodeURIComponent(bucketId)}`,
      {
        method: "PUT",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      `update storage bucket "${bucketId}"`,
    );

    return this.getBucketOrFallback(bucketId, payload);
  }

  async deleteBucket(
    bucket: string,
    options?: { readonly emptyFirst?: boolean },
  ): Promise<{
    readonly deleted: boolean;
    readonly bucket: string;
    readonly removedObjects?: number;
  }> {
    const bucketId = normalizeBucketId(bucket);
    let removedObjects = 0;

    if (options?.emptyFirst) {
      removedObjects = await this.emptyBucket(bucketId);
    }

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/bucket/${encodeURIComponent(bucketId)}`,
      {
        method: "DELETE",
        headers: projectHeaders(this.context.credentials),
      },
      `delete storage bucket "${bucketId}"`,
    );

    return {
      deleted: true,
      bucket: bucketId,
      ...(options?.emptyFirst ? { removedObjects } : {}),
    };
  }

  async listObjects(query: StorageListQuery): Promise<StorageListResult> {
    const bucketId = normalizeBucketId(query.bucket);
    const prefix = normalizeStoragePrefix(query.prefix);
    const search = query.search?.trim() ? scrubStorageMessage(query.search.trim()) : undefined;
    const limit = clampListLimit(query.limit);
    const offset =
      query.offset !== undefined && Number.isFinite(query.offset)
        ? Math.max(0, Math.trunc(query.offset))
        : 0;

    const bucketInfo = await this.getBucket(bucketId);
    const visibility: "public" | "private" = bucketInfo?.public ? "public" : "private";

    const response = await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/list/${encodeURIComponent(bucketId)}`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prefix,
          limit: limit + 1,
          offset,
          sortBy: {
            column: mapSortColumn(query.sortBy),
            order: query.sortOrder === "desc" ? "desc" : "asc",
          },
          ...(search ? { search } : {}),
        }),
      },
      `list objects in bucket "${bucketId}"`,
    );

    const records = asRecords(await response.json());
    const hasMore = records.length > limit;
    const sliced = hasMore ? records.slice(0, limit) : records;
    const items = sliced.map((row) => normalizeObjectRecord(row, bucketId, prefix, visibility));

    if (query.sortBy === "size") {
      const direction = query.sortOrder === "desc" ? -1 : 1;
      items.sort((left, right) => {
        if (left.isFolder && !right.isFolder) return -1;
        if (!left.isFolder && right.isFolder) return 1;
        return ((left.sizeBytes ?? 0) - (right.sizeBytes ?? 0)) * direction;
      });
    }

    return {
      bucket: bucketId,
      prefix,
      items,
      limit,
      offset,
      ...(bucketInfo?.objectCount !== undefined && !prefix && !search
        ? { total: bucketInfo.objectCount }
        : {}),
      hasMore,
    };
  }

  async uploadObject(input: StorageUploadInput): Promise<NormalizedFile> {
    const bucketId = normalizeBucketId(input.bucket);
    const objectPath = normalizeStoragePath(input.path);
    const contentType = input.contentType?.trim() || "application/octet-stream";

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/${encodeURIComponent(bucketId)}/${encodeStoragePath(objectPath)}`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": contentType,
          "x-upsert": input.upsert ? "true" : "false",
          ...(input.cacheControl?.trim() ? { "cache-control": input.cacheControl.trim() } : {}),
        },
        body: input.bytes,
      },
      `upload "${objectPath}" to bucket "${bucketId}"`,
    );

    const bucket = await this.getBucket(bucketId);
    const visibility: "public" | "private" = bucket?.public ? "public" : "private";
    const fileName = objectPath.split("/").pop() ?? objectPath;

    return {
      id: `${bucketId}:${objectPath}`,
      name: fileName,
      bucket: bucketId,
      bucketId,
      path: objectPath,
      isFolder: false,
      visibility,
      sizeBytes: input.bytes.byteLength,
      contentType,
      ...(input.cacheControl?.trim() ? { cacheControl: input.cacheControl.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
  }

  async downloadObject(bucket: string, path: string): Promise<StorageObjectDownloadResult> {
    const bucketId = normalizeBucketId(bucket);
    const objectPath = normalizeStoragePath(path);

    // Always use the authenticated Storage endpoint with the server service role header so private objects work without public links.
    const response = await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucketId)}/${encodeStoragePath(objectPath)}`,
      {
        method: "GET",
        headers: projectHeaders(this.context.credentials),
      },
      `download "${objectPath}" from bucket "${bucketId}"`,
    );

    const bytes = await this.readResponseBytes(response);
    const headers = response.headers ?? {};
    const contentType = headers["content-type"] || "application/octet-stream";

    return {
      bucket: bucketId,
      path: objectPath,
      contentType,
      sizeBytes: bytes.byteLength,
      ...(headers.etag ? { etag: headers.etag } : {}),
      ...(headers["cache-control"] ? { cacheControl: headers["cache-control"] } : {}),
      bytes,
    };
  }

  async previewObject(
    bucket: string,
    path: string,
    maxBytes = DEFAULT_PREVIEW_MAX_BYTES,
  ): Promise<StorageObjectPreview> {
    const bucketId = normalizeBucketId(bucket);
    const objectPath = normalizeStoragePath(path);
    const boundedMaxBytes = Math.max(1024, Math.min(MAX_IMAGE_PREVIEW_BYTES, Math.trunc(maxBytes)));

    const [bucketInfo, metadata] = await Promise.all([
      this.getBucket(bucketId),
      this.findObjectMetadata(bucketId, objectPath),
    ]);
    const visibility: "public" | "private" = bucketInfo?.public ? "public" : "private";

    if (
      metadata?.sizeBytes !== undefined &&
      metadata.contentType &&
      classifyPreviewMimeType(metadata.contentType) === "binary"
    ) {
      return {
        bucket: bucketId,
        path: objectPath,
        visibility,
        mode: "binary",
        contentType: metadata.contentType,
        sizeBytes: metadata.sizeBytes,
        ...(metadata.etag ? { etag: metadata.etag } : {}),
        ...(metadata.cacheControl ? { cacheControl: metadata.cacheControl } : {}),
        ...(metadata.createdAt ? { createdAt: metadata.createdAt } : {}),
        ...(metadata.updatedAt ? { updatedAt: metadata.updatedAt } : {}),
        ...(metadata.lastAccessedAt ? { lastAccessedAt: metadata.lastAccessedAt } : {}),
        ...(metadata.metadata ? { metadata: metadata.metadata } : {}),
        reason:
          "Binary object metadata loaded. Generate a short-lived signed URL or download the file to inspect its contents.",
      };
    }

    const downloaded = await this.downloadObject(bucketId, objectPath);
    const contentType =
      downloaded.contentType !== "application/octet-stream"
        ? downloaded.contentType
        : (metadata?.contentType ?? downloaded.contentType);
    const mode = classifyPreviewMimeType(contentType);

    const common = {
      bucket: bucketId,
      path: objectPath,
      visibility,
      contentType,
      sizeBytes: downloaded.sizeBytes,
      ...((downloaded.etag ?? metadata?.etag) ? { etag: downloaded.etag ?? metadata?.etag } : {}),
      ...((downloaded.cacheControl ?? metadata?.cacheControl)
        ? { cacheControl: downloaded.cacheControl ?? metadata?.cacheControl }
        : {}),
      ...(metadata?.createdAt ? { createdAt: metadata.createdAt } : {}),
      ...(metadata?.updatedAt ? { updatedAt: metadata.updatedAt } : {}),
      ...(metadata?.lastAccessedAt ? { lastAccessedAt: metadata.lastAccessedAt } : {}),
      ...(metadata?.metadata ? { metadata: metadata.metadata } : {}),
    };

    if (mode === "json" || mode === "text") {
      const { text, truncated } = decodePreviewBytes(downloaded.bytes, boundedMaxBytes);
      let formatted = text;
      if (mode === "json" && !truncated) {
        try {
          formatted = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          formatted = text;
        }
      }
      return {
        ...common,
        mode,
        textContent: formatted,
        truncated,
      };
    }

    if (mode === "image") {
      if (downloaded.sizeBytes > MAX_IMAGE_PREVIEW_BYTES) {
        return {
          ...common,
          mode: "binary",
          reason: `Image exceeds the inline preview cap (${Math.round(MAX_IMAGE_PREVIEW_BYTES / 1024)} KB). Use a short-lived signed URL or download.`,
        };
      }
      return {
        ...common,
        mode: "image",
        dataBase64: Buffer.from(downloaded.bytes).toString("base64"),
      };
    }

    return {
      ...common,
      mode: "binary",
      reason:
        "Binary payload is not rendered inline. Download or issue a temporary signed URL to open it safely.",
    };
  }

  async createSignedUrl(
    bucket: string,
    path: string,
    expiresInSeconds?: number,
  ): Promise<StorageSignedUrlResult> {
    const bucketId = normalizeBucketId(bucket);
    const objectPath = normalizeStoragePath(path);
    const boundedTtl = clampSignedTtl(expiresInSeconds);
    const bucketInfo = await this.getBucket(bucketId);
    const visibility: "public" | "private" = bucketInfo?.public ? "public" : "private";

    // Always mint an ephemeral /storage/v1/object/sign token rather than a permanent public link.
    const response = await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/sign/${encodeURIComponent(bucketId)}/${encodeStoragePath(objectPath)}`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: boundedTtl }),
      },
      `create signed URL for "${objectPath}" in bucket "${bucketId}"`,
    );

    const body = asRecord(await response.json());
    const rawSignedUrl = asString(body?.signedURL) ?? asString(body?.signedUrl);
    if (!rawSignedUrl) {
      throw new ProviderError(
        "provider_unavailable",
        "Supabase did not return a signed URL for this object.",
        { provider: "supabase", operation: "create signed storage URL" },
      );
    }

    const signedUrl = resolveSignedStorageUrl(this.context.credentials.projectUrl, rawSignedUrl);
    return {
      bucket: bucketId,
      path: objectPath,
      visibility,
      signedUrl,
      expiresInSeconds: boundedTtl,
      expiresAt: new Date(Date.now() + boundedTtl * 1000).toISOString(),
    };
  }

  async moveObject(input: StorageMoveCopyInput): Promise<{
    readonly moved: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }> {
    const sourceBucket = normalizeBucketId(input.sourceBucket);
    const destinationBucket = input.destinationBucket
      ? normalizeBucketId(input.destinationBucket)
      : sourceBucket;
    const sourcePath = normalizeStoragePath(input.sourcePath);
    const destinationPath = normalizeStoragePath(input.destinationPath);

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/move`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bucketId: sourceBucket,
          sourceKey: sourcePath,
          ...(destinationBucket !== sourceBucket ? { destinationBucket } : {}),
          destinationKey: destinationPath,
        }),
      },
      `move "${sourcePath}" in bucket "${sourceBucket}"`,
    );

    return {
      moved: true,
      sourceBucket,
      sourcePath,
      destinationBucket,
      destinationPath,
    };
  }

  async copyObject(input: StorageMoveCopyInput): Promise<{
    readonly copied: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }> {
    const sourceBucket = normalizeBucketId(input.sourceBucket);
    const destinationBucket = input.destinationBucket
      ? normalizeBucketId(input.destinationBucket)
      : sourceBucket;
    const sourcePath = normalizeStoragePath(input.sourcePath);
    const destinationPath = normalizeStoragePath(input.destinationPath);

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/copy`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bucketId: sourceBucket,
          sourceKey: sourcePath,
          ...(destinationBucket !== sourceBucket ? { destinationBucket } : {}),
          destinationKey: destinationPath,
        }),
      },
      `copy "${sourcePath}" from bucket "${sourceBucket}"`,
    );

    return {
      copied: true,
      sourceBucket,
      sourcePath,
      destinationBucket,
      destinationPath,
    };
  }

  async deleteObjects(
    bucket: string,
    paths: readonly string[],
  ): Promise<{
    readonly deletedCount: number;
    readonly bucket: string;
    readonly deletedPaths: readonly string[];
  }> {
    const bucketId = normalizeBucketId(bucket);
    const normalizedPaths = Array.from(new Set(paths.map((entry) => normalizeStoragePath(entry))));
    if (normalizedPaths.length === 0) {
      throw new ProviderError("invalid_configuration", "At least one object path is required.", {
        provider: "supabase",
        operation: "delete storage objects",
      });
    }
    if (normalizedPaths.length > MAX_DELETE_BATCH) {
      throw new ProviderError(
        "invalid_configuration",
        `At most ${MAX_DELETE_BATCH} objects can be deleted in a single request.`,
        { provider: "supabase", operation: "delete storage objects" },
      );
    }

    await this.requestStorage(
      `${this.context.credentials.projectUrl}/storage/v1/object/${encodeURIComponent(bucketId)}`,
      {
        method: "DELETE",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prefixes: normalizedPaths }),
      },
      `delete objects in bucket "${bucketId}"`,
    );

    return {
      deletedCount: normalizedPaths.length,
      bucket: bucketId,
      deletedPaths: normalizedPaths,
    };
  }

  async getStorageAnalytics(): Promise<StorageAnalyticsSummary> {
    const capturedAt = new Date().toISOString();
    const buckets = await this.listBuckets();

    if (this.context.databaseClient && (await this.canSelectTable("storage.objects"))) {
      try {
        return await this.buildDatabaseAnalytics(buckets, capturedAt);
      } catch {
        // Fall through cleanly to bounded REST traversal if storage.* metadata query fails.
      }
    }

    return this.buildRestAnalytics(buckets, capturedAt);
  }

  async inspectStorageExposure(): Promise<StorageExposureSummary> {
    const checkedAt = new Date().toISOString();
    const buckets = await this.listBuckets();
    const warnings: StorageExposureWarning[] = [];

    const publicBuckets = buckets.filter((bucket) => bucket.public);
    const privateBuckets = buckets.length - publicBuckets.length;

    for (const bucket of publicBuckets) {
      warnings.push({
        id: `public-bucket:${bucket.id}`,
        severity: "high",
        category: "public_bucket",
        bucket: bucket.id,
        title: `Bucket "${bucket.name}" is marked public`,
        detail:
          "Objects inside a public bucket can be served without authentication through Supabase public object URLs.",
        remediation:
          "Switch the bucket to private if it stores user-uploaded, tenant, or internal files and issue temporary signed URLs instead.",
      });

      if (
        !bucket.fileSizeLimitBytes &&
        (!bucket.allowedMimeTypes || bucket.allowedMimeTypes.length === 0)
      ) {
        warnings.push({
          id: `unrestricted-public-bucket:${bucket.id}`,
          severity: "medium",
          category: "unrestricted_upload",
          bucket: bucket.id,
          title: `Public bucket "${bucket.name}" has no size or MIME limit`,
          detail:
            "Neither file_size_limit nor allowed_mime_types is configured, permitting unrestricted file formats and large uploads if write policies allow client uploads.",
          remediation: "Set an explicit file size limit and allowed MIME type list on the bucket.",
        });
      }
    }

    if (!this.context.databaseClient) {
      return {
        status: "partial",
        reason:
          "Public bucket posture checked via Storage API. Connect a PostgreSQL database URL to audit storage.objects RLS and policy grants.",
        publicBucketCount: publicBuckets.length,
        privateBucketCount: privateBuckets,
        warnings,
        checkedAt,
      };
    }

    try {
      const rlsRows = await this.context.databaseClient.query<{
        relname: string;
        relrowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'storage' AND c.relname IN ('objects', 'buckets')`,
      );

      let rlsEnabledOnObjects: boolean | undefined;
      let rlsEnabledOnBuckets: boolean | undefined;

      for (const row of rlsRows) {
        if (row.relname === "objects") {
          rlsEnabledOnObjects = Boolean(row.relrowsecurity);
          if (!row.relrowsecurity) {
            warnings.push({
              id: "missing-rls:storage.objects",
              severity: "critical",
              category: "missing_rls",
              title: "Row-Level Security is disabled on storage.objects",
              detail:
                "Without RLS enabled on storage.objects, table-level grants could expose object records across tenants.",
              remediation: "Run ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;",
            });
          }
        }
        if (row.relname === "buckets") {
          rlsEnabledOnBuckets = Boolean(row.relrowsecurity);
          if (!row.relrowsecurity) {
            warnings.push({
              id: "missing-rls:storage.buckets",
              severity: "high",
              category: "missing_rls",
              title: "Row-Level Security is disabled on storage.buckets",
              detail: "Bucket metadata in storage.buckets is not protected by Row-Level Security.",
              remediation: "Run ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;",
            });
          }
        }
      }

      const policyRows = await this.context.databaseClient.query<StoragePolicyRow>(
        `SELECT tablename, policyname, cmd, roles, qual, with_check
         FROM pg_policies
         WHERE schemaname = 'storage' AND tablename IN ('objects', 'buckets')
         ORDER BY tablename, policyname`,
      );

      for (const policy of policyRows) {
        const roles = extractRolesList(policy.roles);
        const targetsAnonOrPublic =
          roles.includes("anon") || roles.includes("public") || roles.includes("PUBLIC");
        const qual = (policy.qual ?? "").trim().toLowerCase();
        const withCheck = (policy.with_check ?? "").trim().toLowerCase();
        const openPredicate =
          qual === "true" || withCheck === "true" || (qual === "" && withCheck === "");

        if (targetsAnonOrPublic && openPredicate) {
          warnings.push({
            id: `permissive-policy:${policy.tablename}:${policy.policyname}`,
            severity: policy.cmd === "SELECT" ? "high" : "critical",
            category: "permissive_policy",
            policyName: policy.policyname,
            title: `Permissive ${policy.cmd} policy "${policy.policyname}" on storage.${policy.tablename}`,
            detail: `Policy targets ${roles.join(", ") || "public"} with an unrestricted condition (${policy.qual || policy.with_check || "implicit allow"}).`,
            remediation:
              "Scope storage policies to authenticated roles and check bucket_id, auth.uid(), or folder ownership.",
          });
        }
      }

      return {
        status: "available",
        publicBucketCount: publicBuckets.length,
        privateBucketCount: privateBuckets,
        ...(rlsEnabledOnObjects !== undefined ? { rlsEnabledOnObjects } : {}),
        ...(rlsEnabledOnBuckets !== undefined ? { rlsEnabledOnBuckets } : {}),
        warnings,
        checkedAt,
      };
    } catch {
      return {
        status: "partial",
        reason:
          "Public bucket posture checked via Storage API, but PostgreSQL catalog inspection of storage RLS policies was denied or unavailable.",
        publicBucketCount: publicBuckets.length,
        privateBucketCount: privateBuckets,
        warnings,
        checkedAt,
      };
    }
  }

  private async requestStorage(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string | Uint8Array;
    },
    operation: string,
  ) {
    let response: Awaited<ReturnType<SupabaseHttpClient["request"]>>;
    try {
      response = await this.context.client.request(url, init);
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === "AbortError";
      throw new ProviderError(
        "provider_unavailable",
        isTimeout
          ? "Supabase Storage timed out while processing this request."
          : "Supabase Storage is currently unreachable.",
        {
          provider: "supabase",
          operation,
          retryable: true,
        },
      );
    }
    if (response.status >= 200 && response.status < 300) {
      return response;
    }

    if (response.status === 401 || response.status === 403) {
      throw new ProviderError("permission_missing", "Supabase denied this storage operation.", {
        provider: "supabase",
        operation,
      });
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new ProviderError(
        "provider_unavailable",
        "Supabase Storage is temporarily unavailable.",
        {
          provider: "supabase",
          operation,
          retryable: true,
        },
      );
    }

    const detail = await this.extractSafeErrorMessage(response);
    throw new ProviderError(
      response.status === 400 ||
        response.status === 404 ||
        response.status === 409 ||
        response.status === 413 ||
        response.status === 415 ||
        response.status === 422
        ? "invalid_configuration"
        : "connection_failed",
      detail ?? `Supabase rejected storage operation (${operation}).`,
      {
        provider: "supabase",
        operation,
      },
    );
  }

  private async extractSafeErrorMessage(response: {
    json(): Promise<unknown>;
    text?(): Promise<string>;
  }): Promise<string | undefined> {
    try {
      const payload = await response.json();
      const record = asRecord(payload);
      const raw = asString(record?.message) ?? asString(record?.error) ?? asString(record?.msg);
      if (raw) {
        return scrubStorageMessage(raw, this.context.credentials).slice(0, 240);
      }
    } catch {
      if (response.text) {
        try {
          const text = await response.text();
          if (text.trim()) {
            return scrubStorageMessage(text, this.context.credentials).slice(0, 240);
          }
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  private async readResponseBytes(response: {
    json(): Promise<unknown>;
    text?(): Promise<string>;
    arrayBuffer?(): Promise<ArrayBuffer>;
  }): Promise<Uint8Array> {
    if (response.arrayBuffer) {
      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    }
    if (response.text) {
      return Buffer.from(await response.text(), "utf8");
    }
    return Buffer.from(JSON.stringify(await response.json()), "utf8");
  }

  private async getBucket(bucketId: string): Promise<NormalizedStorageBucket | undefined> {
    try {
      const response = await this.requestStorage(
        `${this.context.credentials.projectUrl}/storage/v1/bucket/${encodeURIComponent(bucketId)}`,
        {
          method: "GET",
          headers: projectHeaders(this.context.credentials),
        },
        `inspect storage bucket "${bucketId}"`,
      );
      const record = asRecord(await response.json());
      return record ? normalizeBucketRecord(record, bucketId) : undefined;
    } catch (error) {
      if (error instanceof ProviderError && error.code === "permission_missing") {
        throw error;
      }
      return undefined;
    }
  }

  private async getBucketOrFallback(
    bucketId: string,
    payload: Record<string, unknown>,
  ): Promise<NormalizedStorageBucket> {
    const fetched = await this.getBucket(bucketId);
    if (fetched) return fetched;
    return normalizeBucketRecord(payload, bucketId);
  }

  private async findObjectMetadata(
    bucketId: string,
    objectPath: string,
  ): Promise<NormalizedFile | undefined> {
    const segments = objectPath.split("/");
    const name = segments.pop() ?? objectPath;
    const prefix = segments.length > 0 ? `${segments.join("/")}/` : "";
    try {
      const listing = await this.listObjects({
        bucket: bucketId,
        prefix,
        search: name,
        limit: 25,
      });
      return listing.items.find(
        (item) => !item.isFolder && (item.path === objectPath || item.name === name),
      );
    } catch {
      return undefined;
    }
  }

  private async emptyBucket(bucketId: string): Promise<number> {
    let removed = 0;
    const paths = await this.collectBucketObjectPaths(bucketId);
    for (let index = 0; index < paths.length; index += MAX_DELETE_BATCH) {
      const batch = paths.slice(index, index + MAX_DELETE_BATCH);
      const result = await this.deleteObjects(bucketId, batch);
      removed += result.deletedCount;
    }
    return removed;
  }

  private async collectBucketObjectPaths(bucketId: string): Promise<string[]> {
    const collected: string[] = [];
    const queue: string[] = [""];
    const visitedPrefixes = new Set<string>();

    while (queue.length > 0 && visitedPrefixes.size < 200) {
      const prefix = queue.shift() as string;
      if (visitedPrefixes.has(prefix)) continue;
      visitedPrefixes.add(prefix);

      let offset = 0;
      let hasMore = true;
      while (hasMore) {
        const page = await this.listObjects({
          bucket: bucketId,
          prefix,
          limit: MAX_LIST_LIMIT,
          offset,
        });
        for (const item of page.items) {
          if (item.isFolder) {
            queue.push(item.path ?? `${prefix}${item.name}/`);
          } else {
            collected.push(item.path ?? `${prefix}${item.name}`);
          }
        }
        hasMore = page.hasMore;
        offset += page.items.length;
        if (page.items.length === 0) break;
      }
    }

    return collected;
  }

  private async canSelectTable(tableName: string): Promise<boolean> {
    if (!this.context.databaseClient) return false;
    try {
      const rows = await this.context.databaseClient.query<{ allowed: boolean }>(
        `SELECT has_table_privilege(current_user, $1, 'SELECT') AS allowed`,
        [tableName],
      );
      return Boolean(rows[0]?.allowed);
    } catch {
      return false;
    }
  }

  private async readBucketUsageMap(): Promise<Map<string, BucketUsageRow>> {
    const usageMap = new Map<string, BucketUsageRow>();
    if (!this.context.databaseClient) return usageMap;
    try {
      if (!(await this.canSelectTable("storage.objects"))) {
        return usageMap;
      }
      const rows = await this.context.databaseClient.query<BucketUsageRow>(
        `SELECT bucket_id,
                COUNT(*)::bigint AS object_count,
                COALESCE(SUM(CASE
                  WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
                  ELSE 0
                END), 0)::bigint AS total_bytes,
                MAX(updated_at) AS last_modified_at
         FROM storage.objects
         GROUP BY bucket_id`,
      );
      for (const row of rows) {
        usageMap.set(row.bucket_id, row);
      }
    } catch {
      return usageMap;
    }
    return usageMap;
  }

  private async buildDatabaseAnalytics(
    buckets: readonly NormalizedStorageBucket[],
    capturedAt: string,
  ): Promise<StorageAnalyticsSummary> {
    const db = this.context.databaseClient as SupabaseDatabaseClient;
    const usageMap = new Map<string, BucketUsageRow>();

    // Execute sequentially because single-connection DB clients disallow concurrent queries.
    const bucketRows = await db.query<BucketUsageRow>(
      `SELECT bucket_id,
              COUNT(*)::bigint AS object_count,
              COALESCE(SUM(CASE
                WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
                ELSE 0
              END), 0)::bigint AS total_bytes,
              MAX(updated_at) AS last_modified_at
       FROM storage.objects
       GROUP BY bucket_id`,
    );
    for (const row of bucketRows) {
      usageMap.set(row.bucket_id, row);
    }

    const largestObjectRows = await db.query<LargestObjectRow>(
      `SELECT id::text AS id,
              bucket_id,
              name,
              CASE
                WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
                ELSE 0
              END AS size_bytes,
              metadata->>'mimetype' AS mime_type,
              metadata->>'cacheControl' AS cache_control,
              created_at,
              updated_at,
              last_accessed_at
       FROM storage.objects
       ORDER BY size_bytes DESC NULLS LAST, updated_at DESC NULLS LAST
       LIMIT 10`,
    );

    const mimeRows = await db.query<MimeBreakdownRow>(
      `SELECT COALESCE(NULLIF(metadata->>'mimetype', ''), 'application/octet-stream') AS mime_type,
              COUNT(*)::bigint AS object_count,
              COALESCE(SUM(CASE
                WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
                ELSE 0
              END), 0)::bigint AS total_bytes
       FROM storage.objects
       GROUP BY 1
       ORDER BY total_bytes DESC, object_count DESC
       LIMIT 12`,
    );

    const orphanRows = await db.query<LargestObjectRow>(
      `SELECT id::text AS id,
              bucket_id,
              name,
              CASE
                WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
                ELSE 0
              END AS size_bytes,
              metadata->>'mimetype' AS mime_type,
              metadata->>'cacheControl' AS cache_control,
              created_at,
              updated_at,
              last_accessed_at
       FROM storage.objects
       WHERE (metadata->>'size') = '0'
          OR name ILIKE '%.tmp'
          OR name ILIKE '%/.emptyFolderPlaceholder'
          OR name ILIKE '.emptyFolderPlaceholder'
          OR name ILIKE 'tmp/%'
          OR name ILIKE 'temp/%'
          OR COALESCE(last_accessed_at, updated_at, created_at) < NOW() - INTERVAL '30 days'
       ORDER BY size_bytes DESC NULLS LAST, COALESCE(last_accessed_at, updated_at, created_at) ASC
       LIMIT 25`,
    );

    const bucketById = new Map(buckets.map((bucket) => [bucket.id, bucket]));
    const largestObjectByBucket = new Map<string, LargestObjectRow>();
    for (const row of largestObjectRows) {
      if (!largestObjectByBucket.has(row.bucket_id)) {
        largestObjectByBucket.set(row.bucket_id, row);
      }
    }

    let totalBytes = 0;
    let totalObjects = 0;
    const largestBuckets: StorageBucketUsageEntry[] = buckets.map((bucket) => {
      const usage = usageMap.get(bucket.id);
      const count = usage ? (asFiniteNumber(usage.object_count) ?? 0) : (bucket.objectCount ?? 0);
      const bytes = usage ? (asFiniteNumber(usage.total_bytes) ?? 0) : (bucket.totalBytes ?? 0);
      totalObjects += count;
      totalBytes += bytes;
      const topFile = largestObjectByBucket.get(bucket.id);
      const lastModifiedAt = asIsoString(usage?.last_modified_at) ?? bucket.updatedAt;
      return {
        bucket: bucket.name,
        public: bucket.public,
        objectCount: count,
        totalBytes: bytes,
        ...(topFile
          ? {
              largestObjectPath: topFile.name,
              largestObjectBytes: asFiniteNumber(topFile.size_bytes) ?? 0,
            }
          : {}),
        ...(lastModifiedAt ? { lastModifiedAt } : {}),
      };
    });
    largestBuckets.sort((left, right) => right.totalBytes - left.totalBytes);

    const largestFiles: NormalizedFile[] = largestObjectRows.map((row) => {
      const bucketMeta = bucketById.get(row.bucket_id);
      const sizeBytes = asFiniteNumber(row.size_bytes) ?? 0;
      const contentType = asString(row.mime_type);
      const cacheControl = asString(row.cache_control);
      const createdAt = asIsoString(row.created_at);
      const updatedAt = asIsoString(row.updated_at);
      const lastAccessedAt = asIsoString(row.last_accessed_at);
      return {
        id: row.id ?? `${row.bucket_id}:${row.name}`,
        name: row.name.split("/").pop() ?? row.name,
        bucket: row.bucket_id,
        bucketId: row.bucket_id,
        path: row.name,
        isFolder: false,
        visibility: bucketMeta?.public ? "public" : "private",
        sizeBytes,
        ...(contentType ? { contentType } : {}),
        ...(cacheControl ? { cacheControl } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        ...(lastAccessedAt ? { lastAccessedAt } : {}),
      };
    });

    const mimeBreakdown: StorageMimeBreakdownEntry[] = mimeRows.map((row) => ({
      mimeType: row.mime_type,
      objectCount: asFiniteNumber(row.object_count) ?? 0,
      totalBytes: asFiniteNumber(row.total_bytes) ?? 0,
    }));

    const nowMs = Date.now();
    const orphanCandidates: StorageOrphanCandidate[] = [];
    for (const row of orphanRows) {
      const candidate = detectOrphanCandidate(
        {
          id: row.id ?? `${row.bucket_id}:${row.name}`,
          name: row.name.split("/").pop() ?? row.name,
          bucket: row.bucket_id,
          path: row.name,
          sizeBytes: asFiniteNumber(row.size_bytes) ?? 0,
          ...(asString(row.mime_type) ? { contentType: asString(row.mime_type) } : {}),
          ...(asIsoString(row.updated_at) ? { updatedAt: asIsoString(row.updated_at) } : {}),
          ...(asIsoString(row.last_accessed_at)
            ? { lastAccessedAt: asIsoString(row.last_accessed_at) }
            : {}),
        },
        nowMs,
      );
      if (candidate) orphanCandidates.push(candidate);
    }

    const publicBuckets = buckets.filter((bucket) => bucket.public).length;
    return {
      status: "available",
      source: "postgres",
      capturedAt,
      totalBytes,
      totalObjects,
      totalBuckets: buckets.length,
      publicBuckets,
      privateBuckets: buckets.length - publicBuckets,
      largestBuckets,
      largestFiles,
      mimeBreakdown,
      orphanCandidates,
    };
  }

  private async buildRestAnalytics(
    buckets: readonly NormalizedStorageBucket[],
    capturedAt: string,
  ): Promise<StorageAnalyticsSummary> {
    const nowMs = Date.now();
    let totalBytes = 0;
    let totalObjects = 0;
    let scanTruncated = buckets.length > MAX_REST_ANALYTICS_BUCKETS;
    const allFiles: NormalizedFile[] = [];
    const largestBuckets: StorageBucketUsageEntry[] = [];
    const mimeMap = new Map<string, { objectCount: number; totalBytes: number }>();
    const orphanCandidates: StorageOrphanCandidate[] = [];

    for (const bucket of buckets.slice(0, MAX_REST_ANALYTICS_BUCKETS)) {
      let bucketBytes = 0;
      let bucketObjects = 0;
      let largestObjectPath: string | undefined;
      let largestObjectBytes = -1;
      let lastModifiedAt = bucket.updatedAt;

      const queue: string[] = [""];
      const visited = new Set<string>();

      while (queue.length > 0) {
        if (visited.size >= MAX_REST_FOLDERS_PER_BUCKET) {
          scanTruncated = true;
          break;
        }
        const prefix = queue.shift() as string;
        if (visited.has(prefix)) continue;
        visited.add(prefix);

        const page = await this.listObjects({
          bucket: bucket.id,
          prefix,
          limit: MAX_LIST_LIMIT,
        });
        if (page.hasMore) scanTruncated = true;

        for (const item of page.items) {
          if (item.isFolder) {
            queue.push(item.path ?? `${prefix}${item.name}/`);
            continue;
          }
          const sizeBytes = item.sizeBytes ?? 0;
          bucketObjects += 1;
          bucketBytes += sizeBytes;
          totalObjects += 1;
          totalBytes += sizeBytes;
          allFiles.push(item);

          if (sizeBytes > largestObjectBytes) {
            largestObjectBytes = sizeBytes;
            largestObjectPath = item.path ?? item.name;
          }
          if (item.updatedAt && (!lastModifiedAt || item.updatedAt > lastModifiedAt)) {
            lastModifiedAt = item.updatedAt;
          }

          const mimeType = item.contentType ?? "application/octet-stream";
          const currentMime = mimeMap.get(mimeType) ?? { objectCount: 0, totalBytes: 0 };
          currentMime.objectCount += 1;
          currentMime.totalBytes += sizeBytes;
          mimeMap.set(mimeType, currentMime);

          if (orphanCandidates.length < 25) {
            const candidate = detectOrphanCandidate(item, nowMs);
            if (candidate) orphanCandidates.push(candidate);
          }
        }
      }

      largestBuckets.push({
        bucket: bucket.name,
        public: bucket.public,
        objectCount: bucketObjects,
        totalBytes: bucketBytes,
        ...(largestObjectPath
          ? {
              largestObjectPath,
              largestObjectBytes: Math.max(0, largestObjectBytes),
            }
          : {}),
        ...(lastModifiedAt ? { lastModifiedAt } : {}),
      });
    }

    largestBuckets.sort((left, right) => right.totalBytes - left.totalBytes);
    allFiles.sort((left, right) => (right.sizeBytes ?? 0) - (left.sizeBytes ?? 0));

    const mimeBreakdown: StorageMimeBreakdownEntry[] = Array.from(mimeMap.entries())
      .map(([mimeType, stats]) => ({
        mimeType,
        objectCount: stats.objectCount,
        totalBytes: stats.totalBytes,
      }))
      .sort(
        (left, right) => right.totalBytes - left.totalBytes || right.objectCount - left.objectCount,
      )
      .slice(0, 12);

    const publicBuckets = buckets.filter((bucket) => bucket.public).length;
    return {
      status: scanTruncated ? "partial" : "available",
      source: "storage_api",
      ...(scanTruncated
        ? {
            reason:
              "Storage REST scan reached safety pagination bounds. Connect a PostgreSQL database URL for exact project-wide totals.",
          }
        : {}),
      capturedAt,
      totalBytes,
      totalObjects,
      totalBuckets: buckets.length,
      publicBuckets,
      privateBuckets: buckets.length - publicBuckets,
      largestBuckets,
      largestFiles: allFiles.slice(0, 10),
      mimeBreakdown,
      orphanCandidates,
      ...(scanTruncated ? { scanTruncated: true } : {}),
    };
  }
}
