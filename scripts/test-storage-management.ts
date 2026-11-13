import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import {
  AuthorizationError,
  createConfirmationChallenge,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  InvalidConfirmationError,
  ProjectScopeError,
  RateLimitError,
  type ProjectScopeResolver,
} from "@foundry/security";
import type { AuditLogEntry, AuditLogWriter } from "@foundry/observability";
import type { StorageExposureSummary } from "@foundry/providers-core";
import { extractDownloadFilename } from "../apps/web/src/lib/storage-api.ts";
import {
  MAX_STORAGE_UPLOAD_BYTES,
  parseBucketId,
  parseStorageGetRequest,
  parseStoragePath,
  parseStoragePostRequest,
  scrubStorageAuditMetadata,
  splitPrefixSegments,
  StorageRequestValidationError,
  summarizeExposurePosture,
} from "../apps/web/src/lib/storage-management.ts";

class MemoryAuditLog implements AuditLogWriter {
  readonly entries: AuditLogEntry[] = [];

  async write(entry: AuditLogEntry): Promise<void> {
    this.entries.push(entry);
  }
}

class MemoryProjectScope implements ProjectScopeResolver {
  constructor(private readonly scopedProjects: Readonly<Record<string, readonly string[]>>) {}

  async projectBelongsToWorkspace(projectId: string, workspaceId: string): Promise<boolean> {
    return (this.scopedProjects[workspaceId] ?? []).includes(projectId);
  }
}

test("parseStorageGetRequest validates bucket/path rules and rejects traversal or invalid params", () => {
  const overview = parseStorageGetRequest(
    "https://foundry.local/api/projects/p1/storage?resource=overview",
  );
  assert.equal(overview.resource, "overview");

  const objects = parseStorageGetRequest(
    "https://foundry.local/api/projects/p1/storage?resource=objects&bucket=user-uploads&prefix=/2026/invoices/&limit=50&offset=10&sortBy=size&sortOrder=desc",
  );
  assert.equal(objects.resource, "objects");
  assert.equal(objects.bucket, "user-uploads");
  assert.equal(objects.prefix, "2026/invoices/");
  assert.equal(objects.query?.limit, 50);
  assert.equal(objects.query?.offset, 10);
  assert.equal(objects.query?.sortBy, "size");
  assert.equal(objects.query?.sortOrder, "desc");

  const download = parseStorageGetRequest(
    "https://foundry.local/api/projects/p1/storage?resource=download&bucket=private-docs&path=contracts/nda.pdf",
  );
  assert.equal(download.resource, "download");
  assert.equal(download.bucket, "private-docs");
  assert.equal(download.path, "contracts/nda.pdf");

  assert.throws(
    () =>
      parseStorageGetRequest(
        "https://foundry.local/api/projects/p1/storage?resource=objects&bucket=private-docs&prefix=../secrets",
      ),
    StorageRequestValidationError,
  );
  assert.throws(
    () =>
      parseStorageGetRequest(
        "https://foundry.local/api/projects/p1/storage?resource=download&bucket=private-docs&path=a/../secret",
      ),
    StorageRequestValidationError,
  );
  assert.throws(
    () => parseStorageGetRequest("https://foundry.local/api/projects/p1/storage?resource=preview"),
    StorageRequestValidationError,
  );
  assert.throws(
    () => parseStorageGetRequest("https://foundry.local/api/projects/p1/storage?resource=bogus"),
    StorageRequestValidationError,
  );
  assert.throws(() => parseBucketId("../invalid"), StorageRequestValidationError);
  assert.throws(() => parseStoragePath("foo\\bar"), StorageRequestValidationError);
});

test("parseStoragePostRequest handles JSON, multipart upload, bounds, and audit metadata scrubbing", async () => {
  const createReq = new Request("https://foundry.local/api/projects/p1/storage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "create-bucket",
      bucket: "invoices-private",
      public: false,
      fileSizeLimitBytes: 10_485_760,
      allowedMimeTypes: ["application/pdf", "image/png"],
    }),
  });
  const parsedCreate = await parseStoragePostRequest(createReq);
  assert.equal(parsedCreate.operation, "create-bucket");
  assert.equal(parsedCreate.public, false);

  // Multipart upload streams File bytes safely and respects target path.
  const formData = new FormData();
  formData.set("bucket", "invoices-private");
  formData.set("path", "2026/01/receipt.txt");
  formData.set("upsert", "true");
  formData.set("file", new File(["hello foundry storage"], "receipt.txt", { type: "text/plain" }));
  const multipartReq = new Request("https://foundry.local/api/projects/p1/storage", {
    method: "POST",
    body: formData,
  });
  const parsedUpload = await parseStoragePostRequest(multipartReq);
  assert.equal(parsedUpload.operation, "upload");
  if (parsedUpload.operation === "upload") {
    assert.equal(parsedUpload.path, "2026/01/receipt.txt");
    assert.equal(Buffer.from(parsedUpload.bytes).toString("utf8"), "hello foundry storage");
  }
  const scrubbedUpload = scrubStorageAuditMetadata(parsedUpload);
  assert.equal(scrubbedUpload.bytesRedacted, true);
  assert.equal("bytes" in scrubbedUpload, false);

  // Signed URL TTL clamps safely between 60s and 3600s and never logs signed URL tokens.
  const signedReq = new Request("https://foundry.local/api/projects/p1/storage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "signed-url",
      bucket: "invoices-private",
      path: "2026/01/receipt.txt",
      expiresInSeconds: 86_400,
    }),
  });
  const parsedSigned = await parseStoragePostRequest(signedReq);
  assert.equal(parsedSigned.operation, "signed-url");
  if (parsedSigned.operation === "signed-url") {
    assert.equal(parsedSigned.expiresInSeconds, 3600);
  }
  assert.equal(scrubStorageAuditMetadata(parsedSigned).signedTokenRedacted, true);

  // 0-byte JSON upload is allowed for placeholder/empty-file edge cases; oversized payloads fail cleanly.
  const zeroByteReq = new Request("https://foundry.local/api/projects/p1/storage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "upload",
      bucket: "invoices-private",
      path: "empty.txt",
      contentBase64: "",
      contentType: "text/plain",
    }),
  });
  const parsedZeroByte = await parseStoragePostRequest(zeroByteReq);
  assert.equal(parsedZeroByte.operation, "upload");
  if (parsedZeroByte.operation === "upload") {
    assert.equal(parsedZeroByte.bytes.byteLength, 0);
  }

  // Same source & destination move fails validation cleanly.
  await assert.rejects(
    () =>
      parseStoragePostRequest(
        new Request("https://foundry.local/api/projects/p1/storage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "move-object",
            sourceBucket: "a",
            sourcePath: "same/file.txt",
            destinationBucket: "a",
            destinationPath: "same/file.txt",
          }),
        }),
      ),
    StorageRequestValidationError,
  );

  // Multi-object delete requires a confirmationToken; bucket delete requires confirmationToken.
  await assert.rejects(
    () =>
      parseStoragePostRequest(
        new Request("https://foundry.local/api/projects/p1/storage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "delete-objects",
            bucket: "a",
            paths: ["one.txt", "two.txt"],
          }),
        }),
      ),
    StorageRequestValidationError,
  );

  assert.equal(MAX_STORAGE_UPLOAD_BYTES, 25 * 1024 * 1024);
});

test("storage authorization enforces workspace scope, RBAC roles, confirmation challenges, and rate limits", async () => {
  const scopeResolver = new MemoryProjectScope({ ws_a: ["proj_1"], ws_b: ["proj_2"] });
  const audit = new MemoryAuditLog();
  const limiter = new FixedWindowRateLimiter(3, 60_000);

  const viewer = { userId: "u_viewer", workspaceId: "ws_a", role: "viewer" as const };
  const developer = { userId: "u_dev", workspaceId: "ws_a", role: "developer" as const };
  const admin = { userId: "u_admin", workspaceId: "ws_a", role: "admin" as const };

  // Viewer can read storage.
  const readRes = await executeAuthorizedProjectAction(
    {
      principal: viewer,
      workspaceId: "ws_a",
      projectId: "proj_1",
      permission: "storage.read",
      action: "storage.overview.read",
      resourceType: "storage",
      requestId: "req-storage-1",
      execute: async () => "ok",
    },
    scopeResolver,
    audit,
  );
  assert.equal(readRes, "ok");

  // Viewer cannot upload objects or generate external signed URLs (`storage.write`).
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: viewer,
          workspaceId: "ws_a",
          projectId: "proj_1",
          permission: "storage.write",
          action: "storage.upload",
          resourceType: "storage_object",
          requestId: "req-storage-2",
          execute: async () => "should-not-run",
        },
        scopeResolver,
        audit,
      ),
    AuthorizationError,
  );

  // Developer cannot delete a bucket (`destructive.execute`).
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: developer,
          workspaceId: "ws_a",
          projectId: "proj_1",
          permission: "destructive.execute",
          action: "bucket.delete",
          resourceType: "storage_bucket",
          requestId: "req-storage-3",
          execute: async () => "should-not-run",
        },
        scopeResolver,
        audit,
      ),
    AuthorizationError,
  );

  // Admin deleting a bucket without matching confirmation challenge fails cleanly.
  const challenge = createConfirmationChallenge("bucket.delete");
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: admin,
          workspaceId: "ws_a",
          projectId: "proj_1",
          permission: "destructive.execute",
          action: "bucket.delete",
          expectedConfirmation: challenge,
          providedConfirmation: { action: "bucket.delete", token: "wrong-token" },
          resourceType: "storage_bucket",
          requestId: "req-storage-4",
          execute: async () => "should-not-run",
        },
        scopeResolver,
        audit,
      ),
    InvalidConfirmationError,
  );

  // Valid confirmation challenge succeeds on bulk delete (`storage.delete`).
  const bulkChallenge = createConfirmationChallenge("storage.delete");
  const deleted = await executeAuthorizedProjectAction(
    {
      principal: admin,
      workspaceId: "ws_a",
      projectId: "proj_1",
      permission: "destructive.execute",
      action: "storage.delete",
      expectedConfirmation: bulkChallenge,
      providedConfirmation: bulkChallenge,
      resourceType: "storage_object",
      resourceId: "bucket-a",
      requestId: "req-storage-5",
      execute: async () => ({ deletedCount: 2 }),
    },
    scopeResolver,
    audit,
  );
  assert.deepEqual(deleted, { deletedCount: 2 });

  // Cross-workspace project access is denied.
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: admin,
          workspaceId: "ws_a",
          projectId: "proj_2",
          permission: "storage.read",
          action: "storage.overview.read",
          resourceType: "storage",
          requestId: "req-storage-6",
          execute: async () => "should-not-run",
        },
        scopeResolver,
        audit,
      ),
    ProjectScopeError,
  );

  // Rate limiting trips cleanly after quota exceeded.
  for (let count = 0; count < 3; count += 1) {
    await executeAuthorizedProjectAction(
      {
        principal: developer,
        workspaceId: "ws_a",
        projectId: "proj_1",
        permission: "storage.read",
        action: "storage.objects.read",
        resourceType: "storage",
        requestId: `req-rate-${count}`,
        rateLimiter: limiter,
        rateLimitKey: "ws_a:u_dev",
        execute: async () => "ok",
      },
      scopeResolver,
      audit,
    );
  }
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: developer,
          workspaceId: "ws_a",
          projectId: "proj_1",
          permission: "storage.read",
          action: "storage.objects.read",
          resourceType: "storage",
          requestId: "req-rate-4",
          rateLimiter: limiter,
          rateLimitKey: "ws_a:u_dev",
          execute: async () => "should-not-run",
        },
        scopeResolver,
        audit,
      ),
    RateLimitError,
  );
});

test("storage presentation helpers format breadcrumbs, attachment filenames, and exposure posture cleanly", () => {
  assert.deepEqual(splitPrefixSegments("org/2026/invoices/"), [
    { label: "org", prefix: "org/" },
    { label: "2026", prefix: "org/2026/" },
    { label: "invoices", prefix: "org/2026/invoices/" },
  ]);

  assert.equal(
    extractDownloadFilename('attachment; filename="report-q1.pdf"', "reports/q1.pdf"),
    "report-q1.pdf",
  );
  assert.equal(extractDownloadFilename(null, "reports/q1.pdf"), "q1.pdf");

  const criticalExposure: StorageExposureSummary = {
    status: "available",
    publicBucketCount: 1,
    privateBucketCount: 2,
    rlsEnabledOnObjects: false,
    warnings: [
      {
        id: "w1",
        severity: "critical",
        category: "missing_rls",
        title: "RLS disabled",
        detail: "Disabled on storage.objects",
        remediation: "Enable RLS",
      },
    ],
    checkedAt: "2026-11-13T10:00:00.000Z",
  };
  assert.equal(summarizeExposurePosture(criticalExposure).tone, "danger");

  const okExposure: StorageExposureSummary = {
    status: "available",
    publicBucketCount: 0,
    privateBucketCount: 3,
    rlsEnabledOnObjects: true,
    rlsEnabledOnBuckets: true,
    warnings: [],
    checkedAt: "2026-11-13T10:00:00.000Z",
  };
  assert.equal(summarizeExposurePosture(okExposure).tone, "ok");
});
