import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { ProviderError, ProviderRegistry } from "@foundry/providers-core";
import {
  createFirebaseProvider,
  createServiceAccountJwtAssertion,
  FirebaseCredentialError,
  FirebaseProviderFactory,
  GoogleOAuthTokenManager,
  parseFirebaseCredentials,
  serializeFirebaseCredentials,
  type FirebaseHttpClient,
  type FirebaseHttpResponse,
} from "@foundry/providers-firebase";
import { SupabaseProviderFactory } from "@foundry/providers-supabase";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const SAMPLE_EMAIL = "foundry-worker@demo-firebase-app.iam.gserviceaccount.com";
const SAMPLE_PROJECT = "demo-firebase-app";

function jsonResponse(status: number, body: unknown): FirebaseHttpResponse {
  return {
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("parseFirebaseCredentials accepts serviceAccountJson and individual fields without leaking secrets", () => {
  const escapedKey = privateKey.replace(/\n/g, "\\n");
  const fromFields = parseFirebaseCredentials({
    projectId: SAMPLE_PROJECT,
    clientEmail: SAMPLE_EMAIL,
    privateKey: escapedKey,
    databaseUrl: "https://demo-firebase-app-default-rtdb.firebaseio.com/",
    storageBucket: "gs://demo-firebase-app.appspot.com/",
  });

  assert.equal(fromFields.projectId, SAMPLE_PROJECT);
  assert.equal(fromFields.clientEmail, SAMPLE_EMAIL);
  assert.ok(fromFields.privateKey.includes("\n"));
  assert.equal(fromFields.databaseUrl, "https://demo-firebase-app-default-rtdb.firebaseio.com");
  assert.equal(fromFields.storageBucket, "demo-firebase-app.appspot.com");
  assert.equal(serializeFirebaseCredentials(fromFields).projectId, SAMPLE_PROJECT);

  const fromJson = parseFirebaseCredentials({
    projectId: "cuid_internal_foundry_project_123",
    serviceAccountJson: JSON.stringify({
      type: "service_account",
      project_id: SAMPLE_PROJECT,
      client_email: SAMPLE_EMAIL,
      private_key: escapedKey,
    }),
  });
  assert.equal(fromJson.projectId, SAMPLE_PROJECT);

  assert.throws(
    () =>
      parseFirebaseCredentials({
        projectId: SAMPLE_PROJECT,
        clientEmail: SAMPLE_EMAIL,
        privateKey: "NOT_A_KEY_SECRET_SHOULD_NOT_ECHO",
      }),
    (error: unknown) => {
      assert.ok(error instanceof FirebaseCredentialError);
      assert.equal(error.message.includes("SECRET_SHOULD_NOT_ECHO"), false);
      return true;
    },
  );

  assert.throws(
    () =>
      parseFirebaseCredentials({
        projectId: "BAD_ID!",
        clientEmail: SAMPLE_EMAIL,
        privateKey,
      }),
    FirebaseCredentialError,
  );
});

test("createServiceAccountJwtAssertion produces verifiable RS256 assertions and token manager caches/refreshes", async () => {
  const assertion = createServiceAccountJwtAssertion({
    clientEmail: SAMPLE_EMAIL,
    privateKey,
    nowSeconds: 1_700_000_000,
    lifetimeSeconds: 3600,
  });
  const [headerB64, payloadB64, signatureB64] = assertion.split(".");
  assert.ok(headerB64 && payloadB64 && signatureB64);

  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as {
    alg: string;
    typ: string;
  };
  assert.equal(header.alg, "RS256");
  assert.equal(header.typ, "JWT");

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(signatureB64, "base64url")), true);

  let clock = 1_700_000_000;
  let tokenCalls = 0;
  const client: FirebaseHttpClient = {
    async request(url) {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      tokenCalls += 1;
      return jsonResponse(200, {
        access_token: `access-token-${tokenCalls}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    },
  };

  const creds = parseFirebaseCredentials({
    projectId: SAMPLE_PROJECT,
    clientEmail: SAMPLE_EMAIL,
    privateKey,
  });
  const manager = new GoogleOAuthTokenManager(creds, client, () => clock);

  const [first, second] = await Promise.all([manager.getAccessToken(), manager.getAccessToken()]);
  assert.equal(first, "access-token-1");
  assert.equal(second, "access-token-1");
  assert.equal(tokenCalls, 1);

  clock += 3550; // inside 60s skew window -> refreshes
  const third = await manager.getAccessToken();
  assert.equal(third, "access-token-2");
  assert.equal(tokenCalls, 2);
});

test("FirebaseProvider probes capabilities, distinguishes degraded/expired/permission states, and enforces relational=false", async () => {
  const healthyClient: FirebaseHttpClient = {
    async request(url) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-healthy", expires_in: 3600 });
      }
      if (url.includes("firebase.googleapis.com/v1beta1/projects/")) {
        return jsonResponse(200, {
          projectId: SAMPLE_PROJECT,
          displayName: "Demo Firebase App",
          resources: { locationId: "us-central" },
        });
      }
      return jsonResponse(200, {});
    },
  };

  const healthyProvider = createFirebaseProvider(
    {
      projectId: SAMPLE_PROJECT,
      clientEmail: SAMPLE_EMAIL,
      privateKey,
      databaseUrl: "https://demo-firebase-app-default-rtdb.firebaseio.com",
      storageBucket: "demo-firebase-app.appspot.com",
    },
    { client: healthyClient },
  );

  const healthyConn = await healthyProvider.connect();
  assert.equal(healthyConn.state, "healthy");
  const capabilities = await healthyProvider.getCapabilities();
  assert.equal(capabilities.relationalDatabase, false);
  assert.equal(capabilities.sql, false);
  assert.equal(capabilities.documentDatabase, true);
  assert.equal(capabilities.realtimeDatabase, true);
  assert.equal(capabilities.auth, true);
  assert.equal(capabilities.storage, true);
  assert.equal(capabilities.functions, true);
  assert.equal(capabilities.logs, true);
  assert.equal(capabilities.metrics, true);
  assert.equal(capabilities.security, true);

  const metadata = await healthyProvider.getProjectMetadata();
  assert.equal(metadata.provider, "firebase");
  assert.equal(metadata.name, "Demo Firebase App");
  assert.equal(metadata.region, "us-central");

  const degradedClient: FirebaseHttpClient = {
    async request(url) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-degraded", expires_in: 3600 });
      }
      if (url.includes("cloudfunctions.googleapis.com") || url.includes("logging.googleapis.com")) {
        return jsonResponse(403, { error: "PERMISSION_DENIED" });
      }
      return jsonResponse(200, {});
    },
  };
  const degradedProvider = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client: degradedClient },
  );
  const degradedConn = await degradedProvider.connect();
  assert.equal(degradedConn.state, "degraded");
  assert.equal(degradedConn.reason, "partial_capabilities");
  const degradedCaps = await degradedProvider.getCapabilities();
  assert.equal(degradedCaps.functions, false);
  assert.equal(degradedCaps.logs, false);
  assert.equal(degradedCaps.documentDatabase, true);

  const expiredClient: FirebaseHttpClient = {
    async request(url) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(400, { error: "invalid_grant", error_description: "Token revoked" });
      }
      return jsonResponse(401, {});
    },
  };
  const expiredProvider = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client: expiredClient },
  );
  const expiredConn = await expiredProvider.connect();
  assert.equal(expiredConn.state, "credentials_expired");

  const permissionMissingClient: FirebaseHttpClient = {
    async request(url) {
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "tok-denied", expires_in: 3600 });
      }
      return jsonResponse(403, { error: "PERMISSION_DENIED" });
    },
  };
  const deniedProvider = createFirebaseProvider(
    { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
    { client: permissionMissingClient },
  );
  const deniedConn = await deniedProvider.connect();
  assert.equal(deniedConn.state, "permission_missing");

  const registry = new ProviderRegistry();
  registry.register(new SupabaseProviderFactory());
  registry.register(new FirebaseProviderFactory({ client: healthyClient }));
  assert.deepEqual(registry.list(), ["supabase", "firebase"]);
  const lifecycle = await registry.create("firebase", {
    connectionId: "conn_1",
    projectId: "proj_1",
    credentials: { projectId: SAMPLE_PROJECT, clientEmail: SAMPLE_EMAIL, privateKey },
  });
  const regConn = await lifecycle.connect();
  assert.equal(regConn.state, "healthy");
  await lifecycle.close();

  await assert.rejects(
    registry.create("unregistered" as never, {
      connectionId: "conn_x",
      projectId: "proj_x",
      credentials: {},
    }),
    ProviderError,
  );
});
