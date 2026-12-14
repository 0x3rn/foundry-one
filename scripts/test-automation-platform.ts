import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  deliverFoundryWebhook,
  signWebhookPayload,
  WebhookUrlValidationError,
} from "@foundry/analytics";
import {
  ApiTokenAuthError,
  generateApiToken,
  hashApiToken,
  validateTokenRecord,
  verifyApiTokenHash,
} from "@foundry/database";
import { createFirebaseProvider } from "@foundry/providers-firebase";
import { createSupabaseProvider } from "@foundry/providers-supabase";
import { runFoundryCli } from "./foundry-cli";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test("API tokens enforce hash-only storage, constant-time verification, scope, expiry, revocation, and project locks", () => {
  const generated = generateApiToken();
  assert.ok(generated.rawToken.startsWith(`${generated.tokenPrefix}_`));
  assert.equal(generated.tokenHash, hashApiToken(generated.rawToken));
  assert.equal(verifyApiTokenHash(generated.rawToken, generated.tokenHash), true);
  assert.equal(verifyApiTokenHash(`${generated.rawToken}x`, generated.tokenHash), false);

  const baseRecord = {
    id: "tok_1",
    workspaceId: "ws_1",
    projectId: "proj_allowed",
    userId: "user_1",
    tokenHash: generated.tokenHash,
    scopes: ["projects:read", "security:read"],
    expiresAt: new Date("2027-01-01T00:00:00Z"),
    revokedAt: null,
  };

  const ok = validateTokenRecord(baseRecord, {
    rawToken: generated.rawToken,
    requiredScope: "security:read",
    projectId: "proj_allowed",
    now: new Date("2026-12-14T00:00:00Z"),
  });
  assert.equal(ok.workspaceId, "ws_1");

  assert.throws(
    () =>
      validateTokenRecord(baseRecord, {
        rawToken: generated.rawToken,
        requiredScope: "secrets:write",
        now: new Date("2026-12-14T00:00:00Z"),
      }),
    (err: unknown) => err instanceof ApiTokenAuthError && err.code === "INSUFFICIENT_SCOPE",
  );

  assert.throws(
    () =>
      validateTokenRecord(baseRecord, {
        rawToken: generated.rawToken,
        requiredScope: "security:read",
        projectId: "proj_other",
        now: new Date("2026-12-14T00:00:00Z"),
      }),
    (err: unknown) => err instanceof ApiTokenAuthError && err.statusCode === 403,
  );

  assert.throws(
    () =>
      validateTokenRecord(
        { ...baseRecord, revokedAt: new Date("2026-12-13T00:00:00Z") },
        { rawToken: generated.rawToken, requiredScope: "security:read" },
      ),
    (err: unknown) => err instanceof ApiTokenAuthError && err.code === "API_TOKEN_REVOKED",
  );

  assert.throws(
    () =>
      validateTokenRecord(baseRecord, {
        rawToken: generated.rawToken,
        requiredScope: "security:read",
        now: new Date("2027-02-01T00:00:00Z"),
      }),
    (err: unknown) => err instanceof ApiTokenAuthError && err.code === "API_TOKEN_EXPIRED",
  );
});

test("SecretsProvider never returns plaintext secret values after listing or writing on Supabase and Firebase", async () => {
  const supabase = createSupabaseProvider(
    {
      projectUrl: "https://demo.supabase.co",
      serviceRoleKey: "sb_secret_test",
      managementApiToken: "sbp_mgmt_test",
      databaseUrl: "postgresql://postgres:pw@db.demo.supabase.co:5432/postgres",
    },
    {
      async request(_url, init) {
        if (init.method === "GET") {
          return {
            status: 200,
            json: async () => [{ name: "STRIPE_API_KEY", value: "sk_live_never_expose" }],
          };
        }
        return { status: 201, json: async () => ({}) };
      },
    },
  );
  const supaSecrets = supabase.services.secrets;
  assert.ok(supaSecrets);
  const listed = await supaSecrets.listSecrets();
  assert.equal(listed[0]?.name, "STRIPE_API_KEY");
  assert.equal(listed[0]?.writeOnly, true);
  assert.equal("value" in (listed[0] ?? {}), false);
  assert.equal(JSON.stringify(listed).includes("sk_live_never_expose"), false);

  const written = await supaSecrets.setSecret({ name: "NEW_TOKEN", value: "super-secret-value" });
  assert.equal(written.name, "NEW_TOKEN");
  assert.equal(written.writeOnly, true);
  assert.equal(JSON.stringify(written).includes("super-secret-value"), false);

  const firebase = createFirebaseProvider(
    {
      projectId: "demo-firebase-sec",
      clientEmail: "worker@demo-firebase-sec.iam.gserviceaccount.com",
      privateKey,
    },
    {
      client: {
        async request(url) {
          if (url.includes("oauth2.googleapis.com/token")) {
            return {
              status: 200,
              json: async () => ({ access_token: "tok-secrets", expires_in: 3600 }),
            };
          }
          return {
            status: 200,
            json: async () => ({
              secrets: [{ name: "projects/demo-firebase-sec/secrets/API_SIGNING_KEY" }],
            }),
          };
        },
      },
    },
  );
  const fbSecrets = firebase.services.secrets;
  assert.ok(fbSecrets);
  const fbWritten = await fbSecrets.setSecret({
    name: "API_SIGNING_KEY",
    value: "fb-secret-payload",
  });
  assert.equal(fbWritten.provider, "firebase");
  assert.equal(JSON.stringify(fbWritten).includes("fb-secret-payload"), false);
});

test("Outgoing webhooks block SSRF URLs and attach verifiable HMAC-SHA256 signatures; CLI invokes public API", async () => {
  await assert.rejects(
    deliverFoundryWebhook({
      webhookUrl: "http://127.0.0.1:8080/hook",
      signingSecret: "whsec_test",
      eventType: "project.connected",
      deliveryId: "del_local",
      workspaceId: "ws_1",
      data: {},
    }),
    WebhookUrlValidationError,
  );

  let deliveredHeaders: Record<string, string> = {};
  let deliveredBody = "";
  const delivery = await deliverFoundryWebhook({
    webhookUrl: "https://hooks.example.com/foundry",
    signingSecret: "whsec_verify_me",
    eventType: "security.issue.detected",
    deliveryId: "del_123",
    workspaceId: "ws_1",
    projectId: "proj_1",
    data: { severity: "critical" },
    httpFetch: async (_url, init) => {
      deliveredHeaders = { ...init.headers };
      deliveredBody = init.body;
      return { ok: true, status: 202 };
    },
  });
  assert.equal(delivery.delivered, true);
  assert.equal(
    deliveredHeaders["x-foundry-signature"],
    signWebhookPayload(deliveredBody, "whsec_verify_me"),
  );
  assert.equal(deliveredHeaders["x-foundry-delivery"], "del_123");

  const calls: { url: string; method: string; auth?: string }[] = [];
  const cliResult = await runFoundryCli(["secrets", "set", "proj_1", "APP_KEY", "topsecret"], {
    apiBaseUrl: "https://foundry.example.com",
    apiToken: "fnd_abc_123",
    httpFetch: async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.authorization });
      return {
        ok: true,
        status: 201,
        json: async () => ({ data: { secret: { name: "APP_KEY", writeOnly: true } } }),
      };
    },
  });
  assert.equal(cliResult.exitCode, 0);
  assert.equal(calls[0]?.url, "https://foundry.example.com/api/v1/projects/proj_1/secrets");
  assert.equal(calls[0]?.auth, "Bearer fnd_abc_123");
});
