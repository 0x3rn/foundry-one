import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { ProviderError, type DocumentValue } from "@foundry/providers-core";
import {
  createFirebaseProvider,
  decodeFirestoreFields,
  encodeFirestoreFields,
  normalizeFirestorePath,
  normalizeRtdbPath,
  sanitizeStorageObjectPath,
  type FirebaseHttpClient,
  type FirebaseHttpResponse,
} from "@foundry/providers-firebase";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const SAMPLE_PROJECT = "demo-firebase-mgmt";
const SAMPLE_EMAIL = "worker@demo-firebase-mgmt.iam.gserviceaccount.com";
const SAMPLE_RTDB = "https://demo-firebase-mgmt-default-rtdb.firebaseio.com";
const SAMPLE_BUCKET = "demo-firebase-mgmt.appspot.com";

function jsonResponse(status: number, body: unknown): FirebaseHttpResponse {
  return {
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("Firestore codec round-trips complex nested values and rejects invalid paths", () => {
  const input: Record<string, DocumentValue> = {
    title: "Launch checklist",
    count: 42,
    ratio: 0.75,
    published: true,
    archivedAt: null,
    scheduledFor: { __type: "timestamp", value: "2026-12-14T00:00:00Z" },
    location: { __type: "geopoint", latitude: 37.7749, longitude: -122.4194 },
    ownerRef: {
      __type: "reference",
      path: "projects/demo-firebase-mgmt/databases/(default)/documents/users/u_1",
    },
    checksum: { __type: "bytes", base64: Buffer.from("foundry").toString("base64") },
    tags: ["multi-provider", 2, false],
    nested: {
      flags: { strict: true, retries: 3 },
      reviewers: [{ name: "Ada", approved: true }],
    },
  };

  const encoded = encodeFirestoreFields(input);
  const decoded = decodeFirestoreFields(encoded);
  assert.deepEqual(decoded, input);

  assert.equal(normalizeFirestorePath("/users/u_1/orders/", "collection"), "users/u_1/orders");
  assert.equal(normalizeFirestorePath("users/u_1", "document"), "users/u_1");
  assert.throws(() => normalizeFirestorePath("users/u_1", "collection"), ProviderError);
  assert.throws(() => normalizeFirestorePath("users", "document"), ProviderError);
  assert.throws(() => normalizeFirestorePath("users/../secrets/doc", "document"), ProviderError);
});

test("FirebaseFirestoreService supports collections, subcollections, CRUD, duplicate, query, and indexes", async () => {
  const requests: { method: string; url: string; body?: string }[] = [];
  const client: FirebaseHttpClient = {
    async request(url, init) {
      requests.push({
        method: init.method,
        url,
        ...(typeof init.body === "string" ? { body: init.body } : {}),
      });
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-mgmt", expires_in: 3600 });
      }
      if (url.endsWith(":listCollectionIds")) {
        return jsonResponse(200, {
          collectionIds: url.includes("/documents/users/u1") ? ["orders"] : ["users", "audit"],
        });
      }
      if (url.endsWith(":runQuery")) {
        return jsonResponse(200, [
          {
            document: {
              name: `projects/${SAMPLE_PROJECT}/databases/(default)/documents/users/u1`,
              fields: encodeFirestoreFields({ email: "ada@example.com", role: "owner" }),
            },
          },
        ]);
      }
      if (url.includes("/collectionGroups/-/indexes")) {
        return jsonResponse(200, {
          indexes: [
            {
              name: `projects/${SAMPLE_PROJECT}/databases/(default)/collectionGroups/users/indexes/idx1`,
              queryScope: "COLLECTION",
              state: "READY",
              fields: [{ fieldPath: "role", order: "ASCENDING" }],
            },
          ],
        });
      }
      if (init.method === "GET" && url.endsWith("/documents/users/u1")) {
        return jsonResponse(200, {
          name: `projects/${SAMPLE_PROJECT}/databases/(default)/documents/users/u1`,
          fields: encodeFirestoreFields({ name: "Ada", nested: { tier: "pro" } }),
        });
      }
      if (init.method === "GET" && url.includes("/documents/users?")) {
        return jsonResponse(200, {
          documents: [
            {
              name: `projects/${SAMPLE_PROJECT}/databases/(default)/documents/users/u1`,
              fields: encodeFirestoreFields({ name: "Ada" }),
            },
          ],
          nextPageToken: "page-2",
        });
      }
      if (init.method === "POST" && url.includes("/documents/users")) {
        return jsonResponse(200, {
          name: `projects/${SAMPLE_PROJECT}/databases/(default)/documents/users/u_copy`,
          fields: encodeFirestoreFields({ name: "Ada", nested: { tier: "pro" } }),
        });
      }
      if (init.method === "PATCH") {
        return jsonResponse(200, {
          name: `projects/${SAMPLE_PROJECT}/databases/(default)/documents/users/u1`,
          fields: encodeFirestoreFields({ name: "Ada Lovelace" }),
        });
      }
      if (init.method === "DELETE") {
        return jsonResponse(200, {});
      }
      return jsonResponse(200, {});
    },
  };

  const provider = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client },
  );
  assert.equal(provider.services.database, undefined);
  const fs = provider.services.documentDatabase;
  assert.ok(fs);

  assert.deepEqual(await fs.listCollections(), ["users", "audit"]);
  const listed = await fs.listDocuments({ collectionPath: "users", pageSize: 10 });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.nextPageToken, "page-2");

  const queried = await fs.listDocuments({
    collectionPath: "users",
    filterField: "role",
    filterOp: "EQUAL",
    filterValue: "owner",
    orderByField: "email",
  });
  assert.equal(queried.items[0]?.fields.role, "owner");

  const doc = await fs.getDocument("users/u1");
  assert.deepEqual(doc.subcollections, ["orders"]);

  const duplicated = await fs.duplicateDocument({
    sourceDocumentPath: "users/u1",
    targetDocumentId: "u_copy",
  });
  assert.equal(duplicated.id, "u_copy");

  const updated = await fs.updateDocument({
    documentPath: "users/u1",
    fields: { name: "Ada Lovelace" },
    merge: true,
  });
  assert.equal(updated.fields.name, "Ada Lovelace");
  assert.ok(requests.some((req) => req.url.includes("updateMask.fieldPaths=name")));

  const deleted = await fs.deleteDocument("users/u1");
  assert.deepEqual(deleted, { deleted: true, path: "users/u1" });

  const indexes = await fs.listIndexes?.();
  assert.equal(indexes?.[0]?.collectionGroup, "users");
});

test("FirebaseRealtimeDatabaseService enforces scoped paths and supports tree reads, writes, deletes, and JSON import/export", async () => {
  assert.equal(normalizeRtdbPath("/users/uid_1/"), "users/uid_1");
  assert.throws(() => normalizeRtdbPath("../secret"), ProviderError);
  assert.throws(() => normalizeRtdbPath("users/$bad"), ProviderError);
  assert.throws(() => normalizeRtdbPath("", { allowRoot: false }), ProviderError);

  const client: FirebaseHttpClient = {
    async request(url, init) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-rtdb", expires_in: 3600 });
      }
      if (init.method === "GET" && url.includes("shallow=true")) {
        return jsonResponse(200, { flags: true, users: true });
      }
      if (init.method === "GET") {
        return jsonResponse(200, { darkMode: true });
      }
      if (init.method === "PATCH") {
        return jsonResponse(200, { darkMode: false });
      }
      if (init.method === "PUT") {
        return jsonResponse(200, JSON.parse(String(init.body ?? "null")));
      }
      if (init.method === "DELETE") {
        return jsonResponse(200, null);
      }
      return jsonResponse(200, {});
    },
  };

  const withoutRtdb = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client },
  );
  assert.equal(withoutRtdb.services.realtimeDatabase, undefined);

  const provider = createFirebaseProvider(
    {
      projectId: SAMPLE_PROJECT,
      clientEmail: SAMPLE_EMAIL,
      privateKey,
      databaseUrl: SAMPLE_RTDB,
    },
    { client },
  );
  const rtdb = provider.services.realtimeDatabase;
  assert.ok(rtdb && rtdb.isConfigured());

  const rootShallow = await rtdb.readNode("/", { shallow: true });
  assert.deepEqual(rootShallow.shallowKeys, ["flags", "users"]);

  const merged = await rtdb.writeNode({
    path: "/flags",
    value: { darkMode: false },
    merge: true,
  });
  assert.deepEqual(merged, { path: "/flags", value: { darkMode: false } });

  const exported = await rtdb.exportJson("/flags");
  assert.ok(exported.includes("darkMode"));

  const imported = await rtdb.importJson({ path: "/flags", jsonText: '{"beta":true}' });
  assert.equal(imported.path, "/flags");
  assert.ok(imported.importedBytes > 0);

  await assert.rejects(() => rtdb.importJson({ path: "/flags", jsonText: "{bad" }), ProviderError);
  await assert.rejects(() => rtdb.deleteNode("/"), ProviderError);

  const deleted = await rtdb.deleteNode("/flags/beta");
  assert.deepEqual(deleted, { deleted: true, path: "/flags/beta" });
});

test("FirebaseAuthService and FirebaseStorageService implement Foundry shared contracts safely", async () => {
  const client: FirebaseHttpClient = {
    async request(url, init) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-auth-storage", expires_in: 3600 });
      }
      // Auth endpoints
      if (url.endsWith("accounts:query")) {
        return jsonResponse(200, {
          recordsCount: "1",
          userInfo: [
            {
              localId: "fb_uid_1",
              email: "dev@foundry.dev",
              displayName: "Dev User",
              emailVerified: true,
              disabled: false,
              providerUserInfo: [{ providerId: "password" }],
              customAttributes: JSON.stringify({ role: "developer" }),
            },
          ],
        });
      }
      if (url.endsWith("accounts:lookup")) {
        return jsonResponse(200, {
          users: [
            {
              localId: "fb_uid_1",
              email: "dev@foundry.dev",
              displayName: "Dev User",
              emailVerified: true,
              providerUserInfo: [{ providerId: "password" }],
              customAttributes: JSON.stringify({ role: "developer" }),
            },
          ],
        });
      }
      if (url.endsWith("/accounts") && init.method === "POST") {
        return jsonResponse(200, { localId: "fb_uid_1" });
      }
      if (
        url.endsWith("accounts:update") ||
        url.endsWith("accounts:delete") ||
        url.endsWith("accounts:sendOobCode")
      ) {
        return jsonResponse(200, { localId: "fb_uid_1" });
      }
      if (url.includes("/admin/v2/projects/")) {
        return jsonResponse(200, {
          signIn: {
            email: { enabled: true },
            phoneNumber: { enabled: false },
            anonymous: { enabled: true },
          },
        });
      }
      // Storage endpoints
      if (url.includes(`/storage/v1/b/${SAMPLE_BUCKET}?`)) {
        return jsonResponse(200, { name: SAMPLE_BUCKET, timeCreated: "2026-01-01T00:00:00Z" });
      }
      if (url.includes(`/storage/v1/b/${SAMPLE_BUCKET}/o?`)) {
        return jsonResponse(200, {
          prefixes: ["avatars/"],
          items: [
            {
              name: "config.json",
              bucket: SAMPLE_BUCKET,
              size: "16",
              contentType: "application/json",
            },
          ],
        });
      }
      if (url.includes("alt=media")) {
        return jsonResponse(200, '{"hello":"world"}');
      }
      if (url.includes(`/storage/v1/b/${SAMPLE_BUCKET}/o/config.json`)) {
        if (init.method === "GET") {
          return jsonResponse(200, {
            name: "config.json",
            bucket: SAMPLE_BUCKET,
            size: "17",
            contentType: "application/json",
          });
        }
        return jsonResponse(200, {});
      }
      if (url.includes("/upload/storage/v1/b/")) {
        return jsonResponse(200, {
          name: "uploads/test.txt",
          bucket: SAMPLE_BUCKET,
          size: "5",
          contentType: "text/plain",
        });
      }
      if (url.includes("/copyTo/")) {
        return jsonResponse(200, { done: true });
      }
      return jsonResponse(200, {});
    },
  };

  const provider = createFirebaseProvider(
    {
      projectId: SAMPLE_PROJECT,
      clientEmail: SAMPLE_EMAIL,
      privateKey,
      storageBucket: SAMPLE_BUCKET,
    },
    { client },
  );

  const auth = provider.services.auth;
  const storage = provider.services.storage;
  assert.ok(auth && storage);

  const authCaps = await auth.getAuthCapabilities?.();
  assert.equal(authCaps?.sessionRevoke, true);
  assert.equal(authCaps?.sessionList, false);

  const users = await auth.queryUsers?.({ page: 1, perPage: 25 });
  assert.equal(users?.items[0]?.id, "fb_uid_1");
  assert.equal(users?.items[0]?.role, "developer");

  const revoked = await auth.revokeUserSessions?.("fb_uid_1");
  assert.equal(revoked?.revokedCount, 1);

  const authConfig = await auth.getAuthConfig?.();
  assert.equal(authConfig?.provider, "firebase");
  assert.equal(authConfig?.healthIssues[0]?.code, "firebase_anonymous_enabled");

  const analytics = await auth.getAuthAnalytics?.();
  assert.equal(analytics?.totalUsers, 1);

  const buckets = await storage.listBuckets?.();
  assert.equal(buckets?.[0]?.name, SAMPLE_BUCKET);

  const listing = await storage.listObjects?.({ bucket: SAMPLE_BUCKET });
  assert.equal(listing?.items.length, 2);
  assert.equal(listing?.items[0]?.isFolder, true);

  const preview = await storage.previewObject?.(SAMPLE_BUCKET, "config.json");
  assert.equal(preview?.mode, "json");
  assert.equal(preview?.textContent, '{"hello":"world"}');

  const signed = await storage.createSignedUrl?.(SAMPLE_BUCKET, "config.json", 300);
  assert.ok(signed?.signedUrl.includes("X-Goog-Algorithm=GOOG4-RSA-SHA256"));
  assert.ok(signed?.signedUrl.includes("X-Goog-Signature="));

  const moved = await storage.moveObject?.({
    sourceBucket: SAMPLE_BUCKET,
    sourcePath: "config.json",
    destinationPath: "archive/config.json",
  });
  assert.equal(moved?.moved, true);

  assert.throws(() => sanitizeStorageObjectPath("../etc/passwd"), ProviderError);
});
