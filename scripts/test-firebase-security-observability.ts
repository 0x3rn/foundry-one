import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { groupRecurringErrors } from "@foundry/observability";
import { ProviderError } from "@foundry/providers-core";
import {
  analyzeFirestoreRules,
  analyzeRealtimeDatabaseRules,
  analyzeStorageRules,
  createFirebaseProvider,
  validateSecurityRuleSyntax,
  type FirebaseHttpClient,
  type FirebaseHttpResponse,
} from "@foundry/providers-firebase";
import { computeSecurityScore, reconcileSecurityFindings } from "@foundry/security";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const SAMPLE_PROJECT = "demo-firebase-sec";
const SAMPLE_EMAIL = "worker@demo-firebase-sec.iam.gserviceaccount.com";
const SAMPLE_RTDB = "https://demo-firebase-sec-default-rtdb.firebaseio.com";
const SAMPLE_BUCKET = "demo-firebase-sec.appspot.com";

function jsonResponse(status: number, body: unknown): FirebaseHttpResponse {
  return {
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("Firebase rules analyzers detect known insecure rules and avoid critical false positives on hardened fixtures", () => {
  const insecureFirestore = `
    rules_version = '2';
    service cloud.firestore {
      match /databases/{database}/documents {
        match /{document=**} {
          allow read, write: if true;
        }
      }
    }
  `;
  const firestoreFindings = analyzeFirestoreRules(insecureFirestore);
  assert.ok(
    firestoreFindings.some(
      (f) => f.severity === "critical" && f.ruleCode === "firestore_open_access",
    ),
  );
  assert.ok(firestoreFindings.some((f) => f.ruleCode === "firestore_wildcard_overexposure"));

  const safeFirestore = `
    rules_version = '2';
    service cloud.firestore {
      match /databases/{database}/documents {
        match /users/{userId} {
          allow read, write: if request.auth != null && request.auth.uid == userId;
        }
      }
    }
  `;
  assert.deepEqual(analyzeFirestoreRules(safeFirestore), []);

  const insecureRtdb = JSON.stringify({
    rules: {
      ".read": true,
      users: { ".write": true },
    },
  });
  const rtdbFindings = analyzeRealtimeDatabaseRules(insecureRtdb);
  assert.ok(rtdbFindings.some((f) => f.ruleCode === "rtdb_open_read"));
  assert.ok(
    rtdbFindings.some((f) => f.ruleCode === "rtdb_open_write" && f.severity === "critical"),
  );

  const safeRtdb = JSON.stringify({
    rules: {
      users: {
        $uid: {
          ".read": "auth != null && auth.uid == $uid",
          ".write": "auth != null && auth.uid == $uid",
        },
      },
    },
  });
  assert.deepEqual(analyzeRealtimeDatabaseRules(safeRtdb), []);

  const insecureStorage = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /{allPaths=**} {
          allow write: if true;
        }
      }
    }
  `;
  const storageFindings = analyzeStorageRules(insecureStorage);
  assert.ok(
    storageFindings.some((f) => f.severity === "critical" && f.ruleCode === "storage_open_access"),
  );
  assert.ok(storageFindings.some((f) => f.ruleCode === "storage_missing_size_guard"));

  const safeStorage = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /users/{userId}/{fileName} {
          allow read: if request.auth != null;
          allow write: if request.auth != null && request.auth.uid == userId && request.resource.size < 5 * 1024 * 1024;
        }
      }
    }
  `;
  assert.deepEqual(analyzeStorageRules(safeStorage), []);

  const badSyntax = validateSecurityRuleSyntax("realtime_database", "{not-json");
  assert.equal(badSyntax[0]?.severity, "error");
});

test("FirebaseSecurityService scans, computes scores, reconciles fixes, and deploys validated rules", async () => {
  let activeFirestoreRules = `
    rules_version = '2';
    service cloud.firestore {
      match /databases/{database}/documents {
        match /{document=**} {
          allow read, write: if true;
        }
      }
    }
  `;
  let releasePatches = 0;

  const client: FirebaseHttpClient = {
    async request(url, init) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-sec", expires_in: 3600 });
      }
      if (url.endsWith(`/releases/cloud.firestore`) && init.method === "GET") {
        return jsonResponse(200, {
          rulesetName: `projects/${SAMPLE_PROJECT}/rulesets/rs_1`,
          updateTime: "2026-12-14T00:00:00Z",
        });
      }
      if (url.endsWith(`/rulesets/rs_1`) && init.method === "GET") {
        return jsonResponse(200, {
          source: { files: [{ name: "firestore.rules", content: activeFirestoreRules }] },
        });
      }
      if (url.endsWith(`.settings/rules.json`) && init.method === "GET") {
        return jsonResponse(200, {
          rules: { ".read": "auth != null", ".write": "auth != null" },
        });
      }
      if (url.endsWith(`/rulesets`) && init.method === "POST") {
        return jsonResponse(200, { name: `projects/${SAMPLE_PROJECT}/rulesets/rs_2` });
      }
      if (url.endsWith(`/releases/cloud.firestore`) && init.method === "PATCH") {
        releasePatches += 1;
        return jsonResponse(200, {
          name: url,
          rulesetName: `projects/${SAMPLE_PROJECT}/rulesets/rs_2`,
        });
      }
      return jsonResponse(404, {});
    },
  };

  const provider = createFirebaseProvider(
    {
      projectId: SAMPLE_PROJECT,
      clientEmail: SAMPLE_EMAIL,
      privateKey,
      databaseUrl: SAMPLE_RTDB,
      storageBucket: SAMPLE_BUCKET,
    },
    { client },
  );
  const security = provider.services.security;
  assert.ok(security);

  const initialScan = await security.runSecurityScan?.();
  assert.ok(initialScan && initialScan.findings.length >= 2);

  const now = new Date("2026-12-14T01:00:00Z");
  const firstSync = reconcileSecurityFindings([], initialScan.findings, [], now);
  const initialScore = computeSecurityScore(
    firstSync.records.map((r) => ({
      severity: r.severity,
      state: r.state,
      domain:
        (r.evidence.domain as
          "database" | "authentication" | "storage" | "functions" | "general") ?? "database",
    })),
  );
  assert.ok(initialScore.overallScore < 100);
  assert.ok(initialScore.bySeverity.critical >= 1);

  const hardenedRules = `
    rules_version = '2';
    service cloud.firestore {
      match /databases/{database}/documents {
        match /users/{userId} {
          allow read, write: if request.auth != null && request.auth.uid == userId;
        }
      }
    }
  `;

  await assert.rejects(
    () =>
      security.deploySecurityRules?.({ target: "firestore", source: "broken { syntax" }) ??
      Promise.resolve(),
    ProviderError,
  );

  const preview = await security.previewRulesDeployment?.({
    target: "firestore",
    source: hardenedRules,
  });
  assert.equal(preview?.valid, true);
  assert.equal(preview?.findings.length, 0);

  activeFirestoreRules = hardenedRules;
  const deployed = await security.deploySecurityRules?.({
    target: "firestore",
    source: hardenedRules,
  });
  assert.equal(deployed?.applied, true);
  assert.equal(releasePatches, 1);

  const rescan = await security.runSecurityScan?.();
  const secondSync = reconcileSecurityFindings(
    firstSync.records.map((r) => ({
      fingerprint: r.fingerprint,
      severity: r.severity,
      state: r.state,
      title: r.title,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      remediation: r.remediation,
      evidence: r.evidence,
      firstSeenAt: r.firstSeenAt,
      lastSeenAt: r.lastSeenAt,
      resolvedAt: r.resolvedAt,
    })),
    rescan?.findings ?? [],
    [],
    new Date("2026-12-14T01:05:00Z"),
  );
  assert.ok(secondSync.resolvedCount >= 2);
});

test("FirebaseFunctionsService, FirebaseLogsService, and FirebaseMetricsService sanitize secrets and group errors", async () => {
  const client: FirebaseHttpClient = {
    async request(url) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-obs", expires_in: 3600 });
      }
      if (url.includes("cloudfunctions.googleapis.com/v2/projects/")) {
        return jsonResponse(200, {
          functions: [
            {
              name: `projects/${SAMPLE_PROJECT}/locations/us-central1/functions/processOrder`,
              state: "ACTIVE",
              updateTime: "2026-12-14T00:00:00Z",
              buildConfig: { runtime: "nodejs20", entryPoint: "processOrder" },
            },
          ],
        });
      }
      if (url.includes("logging.googleapis.com/v2/entries:list")) {
        return jsonResponse(200, {
          entries: [
            {
              insertId: "l1",
              timestamp: "2026-12-14T01:00:00Z",
              severity: "ERROR",
              resource: { type: "cloud_function", labels: { function_name: "processOrder" } },
              textPayload:
                "Auth failed Bearer secret-bearer-token-123456 with AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz",
            },
            {
              insertId: "l2",
              timestamp: "2026-12-14T01:01:00Z",
              severity: "ERROR",
              resource: { type: "cloud_function", labels: { function_name: "processOrder" } },
              textPayload:
                "Auth failed Bearer another-token-999999 with AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz",
            },
          ],
        });
      }
      if (url.includes("monitoring.googleapis.com")) {
        return jsonResponse(200, {
          metricDescriptors: [{ type: "cloudfunctions.googleapis.com/execution_count" }],
        });
      }
      return jsonResponse(200, {});
    },
  };

  const provider = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client },
  );
  const functionsSvc = provider.services.functions;
  const logsSvc = provider.services.logs;
  const metricsSvc = provider.services.metrics;
  assert.ok(functionsSvc && logsSvc && metricsSvc);

  const fnList = await functionsSvc.listFunctions();
  assert.equal(fnList[0]?.name, "processOrder");
  assert.equal(fnList[0]?.runtime, "nodejs20");

  const logs = await logsSvc.queryLogs?.({ services: ["functions"] });
  assert.ok(logs && logs.items.length === 2);
  assert.ok(logs.redactedCount >= 2);
  assert.equal(logs.items[0]?.message.includes("secret-bearer-token"), false);
  assert.equal(logs.items[0]?.message.includes("AIzaSy"), false);

  const groups = groupRecurringErrors(logs.items);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.occurrences, 2);

  const perf = await metricsSvc.getPerformanceSummary?.();
  assert.equal(perf?.slowQueries.length, 0);
  assert.ok(perf?.unavailableMetrics.includes("pg_stat_statements"));
});
