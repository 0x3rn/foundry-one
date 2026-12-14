import { Buffer } from "node:buffer";
import { createHash, createSign } from "node:crypto";
import { URLSearchParams } from "node:url";
import {
  ProviderError,
  type CreateBucketInput,
  type NormalizedFile,
  type NormalizedStorageBucket,
  type ProviderPage,
  type StorageAnalyticsSummary,
  type StorageCapabilities,
  type StorageListQuery,
  type StorageListResult,
  type StorageMoveCopyInput,
  type StorageObjectDownloadResult,
  type StorageObjectPreview,
  type StorageProvider,
  type StorageSignedUrlResult,
  type StorageUploadInput,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

const MAX_PREVIEW_BYTES = 65_536;

interface GcsBucketResource {
  readonly id?: string;
  readonly name?: string;
  readonly timeCreated?: string;
  readonly updated?: string;
  readonly iamConfiguration?: {
    readonly uniformBucketLevelAccess?: { readonly enabled?: boolean };
  };
}

interface GcsObjectResource {
  readonly name?: string;
  readonly bucket?: string;
  readonly size?: string | number;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly etag?: string;
  readonly timeCreated?: string;
  readonly updated?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

function validateBucketName(bucket: string): string {
  const trimmed = bucket
    .trim()
    .replace(/^gs:\/\//, "")
    .replace(/\/+$/, "");
  if (!/^[a-z0-9._-]{3,222}$/.test(trimmed) || trimmed.includes("..")) {
    throw new ProviderError("invalid_configuration", "Invalid Firebase Storage bucket name.", {
      provider: "firebase",
      operation: "validate Storage bucket",
    });
  }
  return trimmed;
}

export function sanitizeStorageObjectPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/^\/+/, "");
  if (!normalized || normalized.endsWith("/")) {
    throw new ProviderError("invalid_configuration", "Object path must target a file.", {
      provider: "firebase",
      operation: "validate Storage object path",
    });
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\r\n]/.test(segment)) {
      throw new ProviderError(
        "invalid_configuration",
        "Storage object path contains unsafe or empty path segments.",
        { provider: "firebase", operation: "validate Storage object path" },
      );
    }
  }
  return segments.join("/");
}

function encodeObjectName(path: string): string {
  return encodeURIComponent(path);
}

function mapBucket(raw: GcsBucketResource): NormalizedStorageBucket {
  const name = raw.name ?? raw.id ?? "";
  return {
    id: name,
    name,
    public: false,
    visibility: "private",
    ...(raw.timeCreated ? { createdAt: raw.timeCreated } : {}),
    ...(raw.updated ? { updatedAt: raw.updated } : {}),
  };
}

function mapObject(bucket: string, raw: GcsObjectResource): NormalizedFile {
  const fullPath = raw.name ?? "";
  const leaf = fullPath.split("/").pop() ?? fullPath;
  const resolvedBucket = raw.bucket ?? bucket;
  const parsedSize = raw.size !== undefined ? Number(raw.size) : undefined;
  return {
    id: fullPath,
    name: leaf,
    bucket: resolvedBucket,
    path: fullPath,
    bucketId: resolvedBucket,
    isFolder: false,
    visibility: "private",
    ...(parsedSize !== undefined && Number.isFinite(parsedSize) ? { sizeBytes: parsedSize } : {}),
    ...(raw.contentType ? { contentType: raw.contentType } : {}),
    ...(raw.cacheControl ? { cacheControl: raw.cacheControl } : {}),
    ...(raw.etag ? { etag: raw.etag } : {}),
    ...(raw.timeCreated ? { createdAt: raw.timeCreated } : {}),
    ...(raw.updated ? { updatedAt: raw.updated } : {}),
    ...(raw.metadata ? { metadata: raw.metadata } : {}),
  };
}

function formatGcsV4Timestamp(date: Date): {
  readonly dateStamp: string;
  readonly isoBasic: string;
} {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const timeStamp = iso.slice(11, 19).replace(/:/g, "");
  return {
    dateStamp,
    isoBasic: `${dateStamp}T${timeStamp}Z`,
  };
}

export function createGcsV4SignedUrl(options: {
  readonly bucket: string;
  readonly objectPath: string;
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly expiresInSeconds: number;
  readonly now?: Date;
}): StorageSignedUrlResult {
  const now = options.now ?? new Date();
  const expiresInSeconds = Math.min(Math.max(Math.floor(options.expiresInSeconds), 30), 604_800);
  const { dateStamp, isoBasic } = formatGcsV4Timestamp(now);
  const credentialScope = `${dateStamp}/auto/storage/goog4_request`;
  const host = "storage.googleapis.com";
  const encodedPath = `/${encodeURIComponent(options.bucket)}/${options.objectPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;

  const queryParams: Record<string, string> = {
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": `${options.clientEmail}/${credentialScope}`,
    "X-Goog-Date": isoBasic,
    "X-Goog-Expires": String(expiresInSeconds),
    "X-Goog-SignedHeaders": "host",
  };

  const canonicalQuery = Object.keys(queryParams)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(queryParams[key] ?? "")}`)
    .join("&");

  const canonicalRequest = [
    "GET",
    encodedPath,
    canonicalQuery,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const canonicalHash = createHash("sha256").update(canonicalRequest).digest("hex");
  const stringToSign = ["GOOG4-RSA-SHA256", isoBasic, credentialScope, canonicalHash].join("\n");

  const signer = createSign("RSA-SHA256");
  signer.update(stringToSign);
  signer.end();
  const signatureHex = signer.sign(options.privateKey).toString("hex");

  return {
    bucket: options.bucket,
    path: options.objectPath,
    visibility: "private",
    signedUrl: `https://${host}${encodedPath}?${canonicalQuery}&X-Goog-Signature=${signatureHex}`,
    expiresInSeconds,
    expiresAt: new Date(now.getTime() + expiresInSeconds * 1000).toISOString(),
  };
}

export class FirebaseStorageService implements StorageProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private async requestJson<T>(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "DELETE";
      readonly body?: string | Uint8Array;
      readonly headers?: Readonly<Record<string, string>>;
    },
    operation: string,
  ): Promise<T> {
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, operation, errorText);
    }
    if (response.status === 204) {
      return {} as T;
    }
    return (await response.json()) as T;
  }

  async getStorageCapabilities(): Promise<StorageCapabilities> {
    return {
      listBuckets: true,
      createBucket: true,
      updateBucket: false,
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
      exposureInspection: false,
      databaseMetrics: false,
    };
  }

  async listBuckets(): Promise<readonly NormalizedStorageBucket[]> {
    if (this.context.credentials.storageBucket) {
      try {
        const single = await this.requestJson<GcsBucketResource>(
          `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.context.credentials.storageBucket)}?projection=noAcl`,
          { method: "GET" },
          "inspect configured Firebase Storage bucket",
        );
        return [mapBucket(single)];
      } catch {
        // Fallback to project bucket listing if accessible
      }
    }

    const data = await this.requestJson<{ readonly items?: readonly GcsBucketResource[] }>(
      `https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(this.context.credentials.projectId)}`,
      { method: "GET" },
      "list Firebase Storage buckets",
    );
    return (data.items ?? []).map((item) => mapBucket(item));
  }

  async createBucket(input: CreateBucketInput): Promise<NormalizedStorageBucket> {
    const bucketName = validateBucketName(input.name || input.id);
    const created = await this.requestJson<GcsBucketResource>(
      `https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(this.context.credentials.projectId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: bucketName,
          iamConfiguration: { uniformBucketLevelAccess: { enabled: true } },
        }),
      },
      `create Firebase Storage bucket ${bucketName}`,
    );
    return mapBucket(created);
  }

  async deleteBucket(
    bucket: string,
    options: { readonly emptyFirst?: boolean } = {},
  ): Promise<{
    readonly deleted: boolean;
    readonly bucket: string;
    readonly removedObjects?: number;
  }> {
    const validatedBucket = validateBucketName(bucket);
    let removedObjects = 0;
    if (options.emptyFirst) {
      const listed = await this.listObjects({ bucket: validatedBucket, limit: 200 });
      const files = listed.items.filter((item) => !item.isFolder && item.path);
      if (files.length > 0) {
        const deletion = await this.deleteObjects(
          validatedBucket,
          files.map((item) => item.path as string),
        );
        removedObjects = deletion.deletedCount;
      }
    }
    await this.requestJson<unknown>(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(validatedBucket)}`,
      { method: "DELETE" },
      `delete Firebase Storage bucket ${validatedBucket}`,
    );
    return {
      deleted: true,
      bucket: validatedBucket,
      ...(options.emptyFirst ? { removedObjects } : {}),
    };
  }

  async listFiles(bucket?: string, cursor?: string): Promise<ProviderPage<NormalizedFile>> {
    const resolvedBucket = bucket
      ? validateBucketName(bucket)
      : this.context.credentials.storageBucket;
    if (!resolvedBucket) {
      const buckets = await this.listBuckets();
      const first = buckets[0];
      if (!first) return { items: [] };
      const result = await this.listObjects({
        bucket: first.id,
        offset: cursor ? Number(cursor) || 0 : 0,
      });
      return { items: result.items };
    }
    const result = await this.listObjects({
      bucket: resolvedBucket,
      offset: cursor ? Number(cursor) || 0 : 0,
    });
    return {
      items: result.items,
      ...(result.hasMore ? { nextCursor: String(result.offset + result.limit) } : {}),
    };
  }

  async listObjects(query: StorageListQuery): Promise<StorageListResult> {
    const bucket = validateBucketName(query.bucket);
    const prefix = query.prefix ? query.prefix.replace(/^\/+/, "") : "";
    const normalizedPrefix = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);

    const params = new URLSearchParams({
      delimiter: "/",
      maxResults: String(Math.min(200, limit + offset + 50)),
    });
    if (normalizedPrefix) params.set("prefix", normalizedPrefix);

    const data = await this.requestJson<{
      readonly prefixes?: readonly string[];
      readonly items?: readonly GcsObjectResource[];
    }>(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?${params.toString()}`,
      { method: "GET" },
      `list objects in Firebase bucket ${bucket}`,
    );

    const folderItems: NormalizedFile[] = (data.prefixes ?? []).map((folderPrefix) => {
      const clean = folderPrefix.replace(/\/+$/, "");
      const leaf = clean.split("/").pop() ?? clean;
      return {
        id: folderPrefix,
        name: leaf,
        bucket,
        path: clean,
        bucketId: bucket,
        isFolder: true,
        visibility: "private",
      };
    });

    const objectItems = (data.items ?? [])
      .filter((item) => item.name && item.name !== normalizedPrefix)
      .map((item) => mapObject(bucket, item));

    let combined = [...folderItems, ...objectItems];
    if (query.search?.trim()) {
      const needle = query.search.trim().toLowerCase();
      combined = combined.filter(
        (item) =>
          item.name.toLowerCase().includes(needle) ||
          (item.path ?? "").toLowerCase().includes(needle),
      );
    }

    const slice = combined.slice(offset, offset + limit);
    return {
      bucket,
      prefix: normalizedPrefix,
      items: slice,
      limit,
      offset,
      total: combined.length,
      hasMore: offset + limit < combined.length,
    };
  }

  async uploadObject(input: StorageUploadInput): Promise<NormalizedFile> {
    const bucket = validateBucketName(input.bucket);
    const path = sanitizeStorageObjectPath(input.path);
    const contentType = input.contentType ?? "application/octet-stream";

    const uploaded = await this.requestJson<GcsObjectResource>(
      `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeObjectName(path)}`,
      {
        method: "POST",
        headers: {
          "content-type": contentType,
          ...(input.cacheControl ? { "cache-control": input.cacheControl } : {}),
        },
        body: input.bytes,
      },
      `upload ${path} to Firebase Storage bucket ${bucket}`,
    );
    return mapObject(bucket, uploaded);
  }

  async downloadObject(bucket: string, path: string): Promise<StorageObjectDownloadResult> {
    const validBucket = validateBucketName(bucket);
    const validPath = sanitizeStorageObjectPath(path);
    const token = await this.context.tokenManager.getAccessToken();
    const meta = await this.requestJson<GcsObjectResource>(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(validBucket)}/o/${encodeObjectName(validPath)}`,
      { method: "GET" },
      `read metadata for ${validPath}`,
    );

    const mediaResponse = await this.context.client.request(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(validBucket)}/o/${encodeObjectName(validPath)}?alt=media`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    if (mediaResponse.status < 200 || mediaResponse.status >= 300) {
      const errorText = mediaResponse.text ? await mediaResponse.text() : undefined;
      throw mapGoogleHttpError(mediaResponse.status, `download ${validPath}`, errorText);
    }

    const rawText = mediaResponse.text ? await mediaResponse.text() : "";
    const bytes = new Uint8Array(Buffer.from(rawText, "utf8"));
    return {
      bucket: validBucket,
      path: validPath,
      contentType: meta.contentType ?? "application/octet-stream",
      sizeBytes: meta.size !== undefined ? Number(meta.size) : bytes.byteLength,
      ...(meta.etag ? { etag: meta.etag } : {}),
      ...(meta.cacheControl ? { cacheControl: meta.cacheControl } : {}),
      bytes,
    };
  }

  async previewObject(
    bucket: string,
    path: string,
    maxBytes = MAX_PREVIEW_BYTES,
  ): Promise<StorageObjectPreview> {
    const downloaded = await this.downloadObject(bucket, path);
    const capped = downloaded.bytes.slice(0, maxBytes);
    const contentType = downloaded.contentType.toLowerCase();
    const isJson = contentType.includes("json") || path.toLowerCase().endsWith(".json");
    const isText = isJson || contentType.startsWith("text/");
    const isImage = contentType.startsWith("image/");

    if (isJson || isText) {
      return {
        bucket: downloaded.bucket,
        path: downloaded.path,
        visibility: "private",
        mode: isJson ? "json" : "text",
        contentType: downloaded.contentType,
        sizeBytes: downloaded.sizeBytes,
        textContent: Buffer.from(capped).toString("utf8"),
        truncated: downloaded.bytes.byteLength > capped.byteLength,
      };
    }

    return {
      bucket: downloaded.bucket,
      path: downloaded.path,
      visibility: "private",
      mode: isImage ? "image" : "binary",
      contentType: downloaded.contentType,
      sizeBytes: downloaded.sizeBytes,
      dataBase64: Buffer.from(capped).toString("base64"),
      truncated: downloaded.bytes.byteLength > capped.byteLength,
    };
  }

  async createSignedUrl(
    bucket: string,
    path: string,
    expiresInSeconds = 900,
  ): Promise<StorageSignedUrlResult> {
    return createGcsV4SignedUrl({
      bucket: validateBucketName(bucket),
      objectPath: sanitizeStorageObjectPath(path),
      clientEmail: this.context.credentials.clientEmail,
      privateKey: this.context.credentials.privateKey,
      expiresInSeconds,
    });
  }

  async copyObject(input: StorageMoveCopyInput): Promise<{
    readonly copied: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }> {
    const sourceBucket = validateBucketName(input.sourceBucket);
    const sourcePath = sanitizeStorageObjectPath(input.sourcePath);
    const destinationBucket = validateBucketName(input.destinationBucket ?? input.sourceBucket);
    const destinationPath = sanitizeStorageObjectPath(input.destinationPath);

    await this.requestJson<unknown>(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(sourceBucket)}/o/${encodeObjectName(sourcePath)}/copyTo/b/${encodeURIComponent(destinationBucket)}/o/${encodeObjectName(destinationPath)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      `copy ${sourcePath} to ${destinationPath}`,
    );

    return { copied: true, sourceBucket, sourcePath, destinationBucket, destinationPath };
  }

  async moveObject(input: StorageMoveCopyInput): Promise<{
    readonly moved: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }> {
    const copied = await this.copyObject(input);
    await this.deleteObjects(copied.sourceBucket, [copied.sourcePath]);
    return {
      moved: true,
      sourceBucket: copied.sourceBucket,
      sourcePath: copied.sourcePath,
      destinationBucket: copied.destinationBucket,
      destinationPath: copied.destinationPath,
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
    const validBucket = validateBucketName(bucket);
    const deletedPaths: string[] = [];
    for (const rawPath of paths) {
      const validPath = sanitizeStorageObjectPath(rawPath);
      await this.requestJson<unknown>(
        `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(validBucket)}/o/${encodeObjectName(validPath)}`,
        { method: "DELETE" },
        `delete ${validPath} from Firebase Storage`,
      );
      deletedPaths.push(validPath);
    }
    return {
      deletedCount: deletedPaths.length,
      bucket: validBucket,
      deletedPaths,
    };
  }

  async getStorageAnalytics(): Promise<StorageAnalyticsSummary> {
    const buckets = await this.listBuckets();
    let totalObjects = 0;
    let totalBytes = 0;
    const largestBuckets: {
      readonly bucket: string;
      readonly public: boolean;
      readonly objectCount: number;
      readonly totalBytes: number;
    }[] = [];
    const allFiles: NormalizedFile[] = [];
    const mimeAccumulator = new Map<string, { objectCount: number; totalBytes: number }>();

    for (const bucket of buckets.slice(0, 5)) {
      const listed = await this.listObjects({ bucket: bucket.id, limit: 200 });
      const files = listed.items.filter((item) => !item.isFolder);
      const bytes = files.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
      totalObjects += files.length;
      totalBytes += bytes;
      largestBuckets.push({
        bucket: bucket.id,
        public: bucket.public,
        objectCount: files.length,
        totalBytes: bytes,
      });
      for (const file of files) {
        allFiles.push(file);
        const mime = file.contentType ?? "application/octet-stream";
        const current = mimeAccumulator.get(mime) ?? { objectCount: 0, totalBytes: 0 };
        current.objectCount += 1;
        current.totalBytes += file.sizeBytes ?? 0;
        mimeAccumulator.set(mime, current);
      }
    }

    const largestFiles = [...allFiles]
      .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
      .slice(0, 10);
    const mimeBreakdown = [...mimeAccumulator.entries()].map(([mimeType, entry]) => ({
      mimeType,
      objectCount: entry.objectCount,
      totalBytes: entry.totalBytes,
    }));

    return {
      status: "available",
      source: "storage_api",
      capturedAt: new Date().toISOString(),
      totalBuckets: buckets.length,
      publicBuckets: 0,
      privateBuckets: buckets.length,
      totalObjects,
      totalBytes,
      largestBuckets: [...largestBuckets].sort((a, b) => b.totalBytes - a.totalBytes),
      largestFiles,
      mimeBreakdown,
      orphanCandidates: [],
      scanTruncated: buckets.length > 5,
    };
  }
}
