import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildScrubbedSentryEvent,
  reportErrorToSentry,
  resolveCorrelationId,
  withCorrelationHeaders,
} from "@foundry/observability";
import { ProviderError } from "@foundry/providers-core";
import { createSupabaseProvider } from "@foundry/providers-supabase";
import { SECURITY_HEADERS } from "../apps/web/next.config.ts";
import { validateRuntimeEnvironment } from "../apps/web/src/lib/env-validation.ts";

function collectJsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.endsWith(".js")) {
      results.push(full);
    }
  }
  return results;
}

test("runtime environment validator checks required secrets without echoing values", () => {
  const missingReport = validateRuntimeEnvironment({});
  assert.equal(missingReport.valid, false);
  assert.ok(missingReport.missing.includes("DATABASE_URL"));
  assert.ok(missingReport.missing.includes("BETTER_AUTH_SECRET"));
  assert.ok(missingReport.missing.includes("FOUNDRY_ENCRYPTION_KEYS"));

  const weakSecretReport = validateRuntimeEnvironment({
    DATABASE_URL: "postgresql://postgres:supersecret@localhost:5432/db",
    BETTER_AUTH_SECRET: "too-short",
    FOUNDRY_ENCRYPTION_KEYS: '{"activeVersion":1,"keys":{"1":"abc"}}',
  });
  assert.equal(weakSecretReport.valid, false);
  assert.equal(JSON.stringify(weakSecretReport).includes("supersecret"), false);
  assert.equal(JSON.stringify(weakSecretReport).includes("too-short"), false);

  const validReport = validateRuntimeEnvironment({
    DATABASE_URL: "postgresql://postgres:secret@localhost:5432/db",
    BETTER_AUTH_SECRET: "a".repeat(32),
    FOUNDRY_ENCRYPTION_KEYS: '{"activeVersion":1,"keys":{"1":"abc"}}',
    UPSTASH_REDIS_REST_URL: "https://redis.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "token",
    SENTRY_DSN: "https://public@o1.ingest.sentry.io/1",
    TRIGGER_SECRET_KEY: "tr_dev_123",
  });
  assert.equal(validReport.valid, true);
  assert.equal(validReport.warnings.length, 0);
});

test("Sentry reporter and correlation ID helpers scrub secrets before transmission", async () => {
  const cid = resolveCorrelationId({ get: () => "req_abc-123" });
  assert.equal(cid, "req_abc-123");
  const fallbackCid = resolveCorrelationId({ get: () => "bad header with spaces!" });
  assert.notEqual(fallbackCid, "bad header with spaces!");
  assert.equal(withCorrelationHeaders(cid)["X-Request-Id"], "req_abc-123");

  const scrubbed = buildScrubbedSentryEvent({
    error: new Error(
      "Connection failed for postgresql://admin:mySecret@db.host:5432/app with Bearer tok_secret_999 and sbp_1234567890abcdef",
    ),
    requestId: cid,
    route: "/api/projects/p1/security",
    extra: {
      serviceRoleKey: "secret-role-key",
      safeField: "ok",
    },
  });
  assert.equal(scrubbed.message.includes("mySecret"), false);
  assert.equal(scrubbed.message.includes("tok_secret_999"), false);
  assert.equal(scrubbed.message.includes("sbp_1234567890abcdef"), false);
  assert.equal(scrubbed.extra.serviceRoleKey, "[REDACTED]");
  assert.equal(scrubbed.extra.safeField, "ok");

  let postedBody = "";
  const sent = await reportErrorToSentry(
    {
      error: new Error("Failure with sbp_1234567890abcdef"),
      requestId: cid,
    },
    {
      dsn: "https://pubkey@sentry.example.com/42",
      async httpFetch(_url, init) {
        postedBody = init.body;
        return { ok: true };
      },
    },
  );
  assert.equal(sent.sent, true);
  assert.equal(postedBody.includes("sbp_1234567890abcdef"), false);
});

test("Next.js security headers and Supabase connection-loss/permission error paths are enforced", async () => {
  const headerKeys = SECURITY_HEADERS.map((h) => h.key);
  assert.ok(headerKeys.includes("X-Content-Type-Options"));
  assert.ok(headerKeys.includes("X-Frame-Options"));
  assert.ok(headerKeys.includes("Referrer-Policy"));
  assert.ok(headerKeys.includes("Permissions-Policy"));

  const provider = createSupabaseProvider(
    {
      projectUrl: "https://downproj.supabase.co",
      serviceRoleKey: "service-role-secret-value",
    },
    {
      async request() {
        return { status: 403, json: async () => ({ message: "forbidden" }) };
      },
    },
  );
  const conn = await provider.connect();
  assert.equal(conn.state, "disconnected");
  assert.equal(conn.reason, "permission_missing");

  const unavailableProvider = createSupabaseProvider(
    {
      projectUrl: "https://downproj.supabase.co",
      serviceRoleKey: "service-role-secret-value",
    },
    {
      async request() {
        throw new Error("ECONNREFUSED service-role-secret-value");
      },
    },
  );
  const down = await unavailableProvider.connect();
  assert.equal(down.state, "disconnected");
  assert.equal(down.reason, "unavailable");

  await assert.rejects(
    () => provider.services.auth!.listUsers(),
    (err: unknown) =>
      err instanceof ProviderError &&
      err.code === "permission_missing" &&
      !err.message.includes("service-role-secret-value"),
  );
});

test("built browser static chunks contain zero leaked server secret patterns", () => {
  const staticDir = join(process.cwd(), "apps", "web", ".next", "static");
  const jsFiles = collectJsFiles(staticDir);
  if (jsFiles.length === 0) {
    // When run before build, skip static artifact check cleanly; post-build verification runs after npm run build.
    return;
  }

  const forbiddenTokens = ["FOUNDRY_ENCRYPTION_KEYS", "BETTER_AUTH_SECRET", "sbp_", "sb_secret_"];
  for (const file of jsFiles) {
    const content = readFileSync(file, "utf8");
    for (const token of forbiddenTokens) {
      assert.equal(
        content.includes(token),
        false,
        `Client bundle ${file} leaked forbidden token ${token}`,
      );
    }
  }
});
