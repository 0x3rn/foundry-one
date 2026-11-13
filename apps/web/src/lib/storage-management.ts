import type {
  StorageExposureSummary,
  StorageListQuery,
  StorageUploadInput,
} from "@foundry/providers-core";

function decodeBase64Bytes(base64: string): Uint8Array {
  const normalized = base64.trim();
  if (!normalized) {
    return new Uint8Array(0);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new StorageRequestValidationError("contentBase64 must be a valid base64 payload.");
  }
  try {
    const binary = globalThis.atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    throw new StorageRequestValidationError("contentBase64 could not be decoded.");
  }
}

export const MAX_STORAGE_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_BUCKET_FILE_SIZE_LIMIT_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_SIGNED_URL_SECONDS = 3600;
export const MIN_SIGNED_URL_SECONDS = 60;
export const MAX_BULK_DELETE_PATHS = 100;

export type StorageGetResource =
  "overview" | "buckets" | "objects" | "preview" | "download" | "analytics" | "exposure";

export type StoragePostOperation =
  | "create-bucket"
  | "update-bucket"
  | "prepare-delete-bucket"
  | "delete-bucket"
  | "upload"
  | "signed-url"
  | "move-object"
  | "copy-object"
  | "prepare-delete-objects"
  | "delete-objects";

export interface ParsedStorageGetRequest {
  readonly resource: StorageGetResource;
  readonly bucket?: string;
  readonly prefix?: string;
  readonly path?: string;
  readonly query?: StorageListQuery;
}

export type ParsedStoragePostRequest =
  | {
      readonly operation: "create-bucket";
      readonly bucket: string;
      readonly public: boolean;
      readonly fileSizeLimitBytes?: number | null;
      readonly allowedMimeTypes?: readonly string[] | null;
    }
  | {
      readonly operation: "update-bucket";
      readonly bucket: string;
      readonly public?: boolean;
      readonly fileSizeLimitBytes?: number | null;
      readonly allowedMimeTypes?: readonly string[] | null;
    }
  | {
      readonly operation: "prepare-delete-bucket";
      readonly bucket: string;
      readonly emptyFirst: boolean;
    }
  | {
      readonly operation: "delete-bucket";
      readonly bucket: string;
      readonly emptyFirst: boolean;
      readonly confirmationToken: string;
    }
  | {
      readonly operation: "upload";
      readonly bucket: string;
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly contentType: string;
      readonly cacheControl?: string;
      readonly upsert: boolean;
    }
  | {
      readonly operation: "signed-url";
      readonly bucket: string;
      readonly path: string;
      readonly expiresInSeconds: number;
    }
  | {
      readonly operation: "move-object" | "copy-object";
      readonly sourceBucket: string;
      readonly sourcePath: string;
      readonly destinationBucket: string;
      readonly destinationPath: string;
    }
  | {
      readonly operation: "prepare-delete-objects";
      readonly bucket: string;
      readonly paths: readonly string[];
    }
  | {
      readonly operation: "delete-objects";
      readonly bucket: string;
      readonly paths: readonly string[];
      readonly confirmationToken?: string;
    };

export class StorageRequestValidationError extends Error {
  readonly code = "INVALID_STORAGE_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "StorageRequestValidationError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StorageRequestValidationError("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function hasDisallowedPathChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return value.includes("\\") || value.includes("?") || value.includes("#");
}

/** Validates and normalizes a storage bucket identifier. */
export function parseBucketId(value: unknown, fieldName = "bucket"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new StorageRequestValidationError(`${fieldName} is required.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 63 || hasDisallowedPathChars(trimmed) || trimmed.includes("/")) {
    throw new StorageRequestValidationError(
      `${fieldName} must be 1–63 characters without slashes or control characters.`,
    );
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) {
    throw new StorageRequestValidationError(
      `${fieldName} may contain only letters, numbers, dots, underscores, and hyphens.`,
    );
  }
  return trimmed;
}

/** Validates and normalizes a storage object path while blocking traversal segments. */
export function parseStoragePath(value: unknown, fieldName = "path"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new StorageRequestValidationError(`${fieldName} is required.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 1024 || hasDisallowedPathChars(trimmed)) {
    throw new StorageRequestValidationError(
      `${fieldName} contains disallowed characters or exceeds 1024 characters.`,
    );
  }
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new StorageRequestValidationError(`${fieldName} cannot be empty.`);
  }
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new StorageRequestValidationError(
        `${fieldName} cannot contain relative path traversal segments.`,
      );
    }
  }
  return segments.join("/");
}

/** Validates an optional virtual folder prefix and formats it with a trailing slash. */
export function parseStoragePrefix(value: string | null | undefined): string {
  if (!value || !value.trim()) return "";
  const trimmed = value.trim();
  if (trimmed.length > 1024 || hasDisallowedPathChars(trimmed)) {
    throw new StorageRequestValidationError("prefix contains disallowed characters.");
  }
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new StorageRequestValidationError("prefix cannot contain traversal segments.");
    }
  }
  return segments.length > 0 ? `${segments.join("/")}/` : "";
}

function parseOptionalBucketFileSizeLimit(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  if (
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 1 ||
    numeric > MAX_BUCKET_FILE_SIZE_LIMIT_BYTES
  ) {
    throw new StorageRequestValidationError(
      `fileSizeLimitBytes must be an integer between 1 byte and ${MAX_BUCKET_FILE_SIZE_LIMIT_BYTES} bytes.`,
    );
  }
  return numeric;
}

function parseOptionalAllowedMimeTypes(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (!items) {
    throw new StorageRequestValidationError("allowedMimeTypes must be a list of MIME patterns.");
  }
  const cleaned = Array.from(
    new Set(
      items
        .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
        .filter((entry) => entry.length > 0),
    ),
  );
  if (cleaned.length === 0) return null;
  for (const entry of cleaned) {
    if (entry.length > 120 || hasDisallowedPathChars(entry) || !/^[^/\s]+\/[^/\s]+$/.test(entry)) {
      throw new StorageRequestValidationError(
        `Invalid MIME pattern "${entry}". Expected format like image/png or image/*.`,
      );
    }
  }
  return cleaned;
}

function parseSignedUrlSeconds(value: unknown): number {
  if (value === undefined || value === null || value === "") return 300;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    throw new StorageRequestValidationError("expiresInSeconds must be a valid number.");
  }
  return Math.max(MIN_SIGNED_URL_SECONDS, Math.min(MAX_SIGNED_URL_SECONDS, Math.trunc(numeric)));
}

/** Parses and validates GET query parameters for the storage API route. */
export function parseStorageGetRequest(requestUrl: string): ParsedStorageGetRequest {
  const url = new URL(requestUrl);
  const resource = (url.searchParams.get("resource") ?? "overview") as StorageGetResource;
  const validResources: readonly StorageGetResource[] = [
    "overview",
    "buckets",
    "objects",
    "preview",
    "download",
    "analytics",
    "exposure",
  ];
  if (!validResources.includes(resource)) {
    throw new StorageRequestValidationError(
      "resource must be overview, buckets, objects, preview, download, analytics, or exposure.",
    );
  }

  const rawBucket = url.searchParams.get("bucket")?.trim() || undefined;
  const bucket = rawBucket ? parseBucketId(rawBucket) : undefined;
  const prefix = parseStoragePrefix(url.searchParams.get("prefix"));
  const rawPath = url.searchParams.get("path")?.trim() || undefined;
  const path = rawPath ? parseStoragePath(rawPath) : undefined;
  const search = url.searchParams.get("search")?.trim() || undefined;
  const rawLimit = url.searchParams.get("limit");
  const rawOffset = url.searchParams.get("offset");
  const rawSortBy = url.searchParams.get("sortBy");
  const rawSortOrder = url.searchParams.get("sortOrder");

  const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
  const offset = rawOffset ? Number.parseInt(rawOffset, 10) : 0;
  if (!Number.isFinite(limit) || limit < 1 || limit > 200) {
    throw new StorageRequestValidationError("limit must be between 1 and 200.");
  }
  if (!Number.isFinite(offset) || offset < 0) {
    throw new StorageRequestValidationError("offset must be 0 or greater.");
  }

  const sortBy =
    rawSortBy === "updated_at" ||
    rawSortBy === "created_at" ||
    rawSortBy === "last_accessed_at" ||
    rawSortBy === "size"
      ? rawSortBy
      : "name";
  const sortOrder = rawSortOrder === "desc" ? "desc" : "asc";

  if ((resource === "objects" || resource === "preview" || resource === "download") && !bucket) {
    throw new StorageRequestValidationError(`bucket is required for ${resource}.`);
  }
  if ((resource === "preview" || resource === "download") && !path) {
    throw new StorageRequestValidationError(`path is required for ${resource}.`);
  }

  return {
    resource,
    ...(bucket ? { bucket } : {}),
    ...(prefix ? { prefix } : {}),
    ...(path ? { path } : {}),
    ...(bucket
      ? {
          query: {
            bucket,
            ...(prefix ? { prefix } : {}),
            ...(search ? { search } : {}),
            limit,
            offset,
            sortBy,
            sortOrder,
          },
        }
      : {}),
  };
}

/** Parses and validates either a multipart upload or JSON mutation payload. */
export async function parseStoragePostRequest(request: Request): Promise<ParsedStoragePostRequest> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const bucket = parseBucketId(formData.get("bucket"));
    const fileEntry = formData.get("file");
    if (!(fileEntry instanceof globalThis.Blob)) {
      throw new StorageRequestValidationError("file field is required for multipart uploads.");
    }
    if (fileEntry.size > MAX_STORAGE_UPLOAD_BYTES) {
      throw new StorageRequestValidationError(
        `Upload exceeds the ${Math.round(MAX_STORAGE_UPLOAD_BYTES / (1024 * 1024))} MB server boundary limit.`,
      );
    }
    const rawPath = formData.get("path");
    const inferredName =
      "name" in fileEntry && typeof fileEntry.name === "string" ? fileEntry.name : "";
    const path = parseStoragePath(
      typeof rawPath === "string" && rawPath.trim() ? rawPath : inferredName,
    );
    const cacheControlValue = formData.get("cacheControl");
    const cacheControl =
      typeof cacheControlValue === "string" && cacheControlValue.trim()
        ? cacheControlValue.trim()
        : undefined;
    const upsert = String(formData.get("upsert") ?? "false").toLowerCase() === "true";
    const buffer = new Uint8Array(await fileEntry.arrayBuffer());
    return {
      operation: "upload",
      bucket,
      path,
      bytes: buffer,
      contentType: fileEntry.type || "application/octet-stream",
      ...(cacheControl ? { cacheControl } : {}),
      upsert,
    };
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new StorageRequestValidationError("Request body must be valid JSON.");
  }

  const record = asRecord(body);
  const operation = record.operation;
  if (typeof operation !== "string") {
    throw new StorageRequestValidationError("operation is required.");
  }

  switch (operation) {
    case "create-bucket": {
      const bucket = parseBucketId(record.bucket);
      const isPublic = Boolean(record.public);
      const fileSizeLimitBytes = parseOptionalBucketFileSizeLimit(record.fileSizeLimitBytes);
      const allowedMimeTypes = parseOptionalAllowedMimeTypes(record.allowedMimeTypes);
      return {
        operation,
        bucket,
        public: isPublic,
        ...(fileSizeLimitBytes !== undefined ? { fileSizeLimitBytes } : {}),
        ...(allowedMimeTypes !== undefined ? { allowedMimeTypes } : {}),
      };
    }

    case "update-bucket": {
      const bucket = parseBucketId(record.bucket);
      const isPublic = record.public !== undefined ? Boolean(record.public) : undefined;
      const fileSizeLimitBytes = parseOptionalBucketFileSizeLimit(record.fileSizeLimitBytes);
      const allowedMimeTypes = parseOptionalAllowedMimeTypes(record.allowedMimeTypes);
      if (
        isPublic === undefined &&
        fileSizeLimitBytes === undefined &&
        allowedMimeTypes === undefined
      ) {
        throw new StorageRequestValidationError(
          "Specify at least one setting (public, fileSizeLimitBytes, or allowedMimeTypes) to update.",
        );
      }
      return {
        operation,
        bucket,
        ...(isPublic !== undefined ? { public: isPublic } : {}),
        ...(fileSizeLimitBytes !== undefined ? { fileSizeLimitBytes } : {}),
        ...(allowedMimeTypes !== undefined ? { allowedMimeTypes } : {}),
      };
    }

    case "prepare-delete-bucket": {
      return {
        operation,
        bucket: parseBucketId(record.bucket),
        emptyFirst: Boolean(record.emptyFirst),
      };
    }

    case "delete-bucket": {
      const confirmationToken =
        typeof record.confirmationToken === "string" ? record.confirmationToken.trim() : "";
      if (!confirmationToken) {
        throw new StorageRequestValidationError(
          "confirmationToken is required to delete a bucket.",
        );
      }
      return {
        operation,
        bucket: parseBucketId(record.bucket),
        emptyFirst: Boolean(record.emptyFirst),
        confirmationToken,
      };
    }

    case "upload": {
      const bucket = parseBucketId(record.bucket);
      const path = parseStoragePath(record.path);
      if (typeof record.contentBase64 !== "string") {
        throw new StorageRequestValidationError("contentBase64 is required for JSON upload.");
      }
      const bytes = decodeBase64Bytes(record.contentBase64);
      if (bytes.byteLength > MAX_STORAGE_UPLOAD_BYTES) {
        throw new StorageRequestValidationError(
          `Upload exceeds the ${Math.round(MAX_STORAGE_UPLOAD_BYTES / (1024 * 1024))} MB limit.`,
        );
      }
      const uploadType =
        typeof record.contentType === "string" && record.contentType.trim()
          ? record.contentType.trim()
          : "application/octet-stream";
      const cacheControl =
        typeof record.cacheControl === "string" && record.cacheControl.trim()
          ? record.cacheControl.trim()
          : undefined;
      return {
        operation,
        bucket,
        path,
        bytes,
        contentType: uploadType,
        ...(cacheControl ? { cacheControl } : {}),
        upsert: Boolean(record.upsert),
      };
    }

    case "signed-url": {
      return {
        operation,
        bucket: parseBucketId(record.bucket),
        path: parseStoragePath(record.path),
        expiresInSeconds: parseSignedUrlSeconds(record.expiresInSeconds),
      };
    }

    case "move-object":
    case "copy-object": {
      const sourceBucket = parseBucketId(record.sourceBucket ?? record.bucket, "sourceBucket");
      const sourcePath = parseStoragePath(record.sourcePath, "sourcePath");
      const destinationBucket = record.destinationBucket
        ? parseBucketId(record.destinationBucket, "destinationBucket")
        : sourceBucket;
      const destinationPath = parseStoragePath(record.destinationPath, "destinationPath");
      if (sourceBucket === destinationBucket && sourcePath === destinationPath) {
        throw new StorageRequestValidationError("Destination path must differ from source path.");
      }
      return {
        operation,
        sourceBucket,
        sourcePath,
        destinationBucket,
        destinationPath,
      };
    }

    case "prepare-delete-objects": {
      const bucket = parseBucketId(record.bucket);
      const paths = parseDeletePaths(record.paths);
      return { operation, bucket, paths };
    }

    case "delete-objects": {
      const bucket = parseBucketId(record.bucket);
      const paths = parseDeletePaths(record.paths);
      const confirmationToken =
        typeof record.confirmationToken === "string" && record.confirmationToken.trim()
          ? record.confirmationToken.trim()
          : undefined;
      if (paths.length > 1 && !confirmationToken) {
        throw new StorageRequestValidationError(
          "confirmationToken is required when deleting multiple storage objects.",
        );
      }
      return {
        operation,
        bucket,
        paths,
        ...(confirmationToken ? { confirmationToken } : {}),
      };
    }

    default:
      throw new StorageRequestValidationError(`Unsupported storage operation: ${operation}.`);
  }
}

function parseDeletePaths(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new StorageRequestValidationError("paths must be a non-empty array of object paths.");
  }
  const normalized = Array.from(new Set(value.map((entry) => parseStoragePath(entry, "paths[]"))));
  if (normalized.length > MAX_BULK_DELETE_PATHS) {
    throw new StorageRequestValidationError(
      `At most ${MAX_BULK_DELETE_PATHS} object paths can be deleted per batch.`,
    );
  }
  return normalized;
}

/** Strips raw bytes, signed URL tokens, and challenge secrets before writing audit metadata. */
export function scrubStorageAuditMetadata(
  input: ParsedStoragePostRequest,
): Readonly<Record<string, unknown>> {
  switch (input.operation) {
    case "create-bucket":
      return {
        operation: input.operation,
        bucket: input.bucket,
        public: input.public,
        ...(input.fileSizeLimitBytes !== undefined
          ? { fileSizeLimitBytes: input.fileSizeLimitBytes }
          : {}),
        ...(input.allowedMimeTypes !== undefined
          ? { allowedMimeTypesCount: input.allowedMimeTypes?.length ?? 0 }
          : {}),
      };
    case "update-bucket":
      return {
        operation: input.operation,
        bucket: input.bucket,
        ...(input.public !== undefined ? { public: input.public } : {}),
        ...(input.fileSizeLimitBytes !== undefined
          ? { fileSizeLimitBytes: input.fileSizeLimitBytes }
          : {}),
      };
    case "prepare-delete-bucket":
    case "delete-bucket":
      return {
        operation: input.operation,
        bucket: input.bucket,
        emptyFirst: input.emptyFirst,
        tokenRedacted: input.operation === "delete-bucket",
      };
    case "upload":
      return {
        operation: input.operation,
        bucket: input.bucket,
        path: input.path,
        sizeBytes: input.bytes.byteLength,
        contentType: input.contentType,
        upsert: input.upsert,
        bytesRedacted: true,
      };
    case "signed-url":
      return {
        operation: input.operation,
        bucket: input.bucket,
        path: input.path,
        expiresInSeconds: input.expiresInSeconds,
        signedTokenRedacted: true,
      };
    case "move-object":
    case "copy-object":
      return {
        operation: input.operation,
        sourceBucket: input.sourceBucket,
        sourcePath: input.sourcePath,
        destinationBucket: input.destinationBucket,
        destinationPath: input.destinationPath,
      };
    case "prepare-delete-objects":
    case "delete-objects":
      return {
        operation: input.operation,
        bucket: input.bucket,
        pathCount: input.paths.length,
        pathsSample: input.paths.slice(0, 10),
        tokenRedacted: Boolean("confirmationToken" in input && input.confirmationToken),
      };
  }
}

/** Summarizes storage exposure posture for dashboard badges without inventing metrics. */
export function summarizeExposurePosture(exposure: StorageExposureSummary | undefined): {
  readonly tone: "ok" | "warn" | "danger" | "muted";
  readonly headline: string;
  readonly detail: string;
} {
  if (!exposure) {
    return {
      tone: "muted",
      headline: "Not inspected",
      detail: "Connect Storage to inspect bucket visibility and schema policies.",
    };
  }
  const criticalCount = exposure.warnings.filter(
    (warning) => warning.severity === "critical",
  ).length;
  const highCount = exposure.warnings.filter((warning) => warning.severity === "high").length;

  if (criticalCount > 0) {
    return {
      tone: "danger",
      headline: `${criticalCount} critical exposure risk${criticalCount === 1 ? "" : "s"}`,
      detail: exposure.reason ?? "Review missing RLS or permissive anonymous policies immediately.",
    };
  }
  if (highCount > 0 || exposure.publicBucketCount > 0) {
    return {
      tone: "warn",
      headline: `${exposure.warnings.length} exposure notice${exposure.warnings.length === 1 ? "" : "s"}`,
      detail:
        exposure.reason ??
        `${exposure.publicBucketCount} public bucket${exposure.publicBucketCount === 1 ? "" : "s"} and ${exposure.privateBucketCount} private.`,
    };
  }
  if (exposure.status === "partial") {
    return {
      tone: "warn",
      headline: "Private buckets verified",
      detail: exposure.reason ?? "Database URL needed for storage.objects RLS inspection.",
    };
  }
  return {
    tone: "ok",
    headline: "Private & RLS guarded",
    detail: `All ${exposure.privateBucketCount} buckets are private with storage RLS checks clear.`,
  };
}

/** Returns MIME-friendly human labels or normalized folder path parts for UI rendering. */
export function splitPrefixSegments(prefix: string): readonly {
  readonly label: string;
  readonly prefix: string;
}[] {
  const parts = prefix.split("/").filter((part) => part.length > 0);
  const result: Array<{ readonly label: string; readonly prefix: string }> = [];
  let running = "";
  for (const part of parts) {
    running = `${running}${part}/`;
    result.push({ label: part, prefix: running });
  }
  return result;
}

export type StorageUploadInputAlias = StorageUploadInput;
