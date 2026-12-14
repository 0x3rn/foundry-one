import assert from "node:assert/strict";
import test from "node:test";
import {
  deliverAlertNotification,
  runAiDiagnostic,
  type CloudflareSendEmailMessage,
} from "@foundry/analytics";
import { DatabaseConfigurationError, resolveDatabaseConnectionString } from "@foundry/database";
import {
  CloudflareKvCache,
  createEnvironmentCache,
  processFoundryQueueBatch,
  resolveCronTasks,
  validateOperationalScalingPolicy,
  DEFAULT_OPERATIONAL_SCALING_POLICY,
  type CloudflareQueueMessageHandle,
  type FoundryQueueMessage,
} from "@foundry/jobs";
import { emitCloudflareWorkerLog } from "@foundry/observability";
import {
  CloudflareBindingRateLimiter,
  executeAuthorizedWorkspaceAction,
  RateLimitError,
} from "@foundry/security";
import { validateRuntimeEnvironment } from "../apps/web/src/lib/env-validation.ts";

test("Hyperdrive binding takes precedence over DATABASE_URL and fails when both are missing", () => {
  const prev = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = "postgresql://fallback:pass@localhost:5432/db";
    assert.equal(
      resolveDatabaseConnectionString({
        hyperdrive: { connectionString: "postgresql://hyper:pass@hyperdrive.internal/db" },
      }),
      "postgresql://hyper:pass@hyperdrive.internal/db",
    );
    assert.equal(resolveDatabaseConnectionString(), "postgresql://fallback:pass@localhost:5432/db");

    delete process.env.DATABASE_URL;
    assert.throws(() => resolveDatabaseConnectionString(), DatabaseConfigurationError);
  } finally {
    if (prev !== undefined) {
      process.env.DATABASE_URL = prev;
    } else {
      delete process.env.DATABASE_URL;
    }
  }
});

test("CloudflareKvCache clamps minimum TTL to 60s, stores values, and invalidates by prefix", async () => {
  const backing = new Map<string, { value: string; expirationTtl?: number }>();
  const kv = {
    async get(key: string) {
      return backing.get(key)?.value ?? null;
    },
    async put(key: string, value: string, options?: { readonly expirationTtl?: number }) {
      backing.set(key, { value, expirationTtl: options?.expirationTtl });
    },
    async delete(key: string) {
      backing.delete(key);
    },
    async list(options?: { readonly prefix?: string }) {
      const prefix = options?.prefix ?? "";
      return {
        keys: [...backing.keys()]
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true,
      };
    },
  };

  const cache = createEnvironmentCache({ kv });
  assert.ok(cache instanceof CloudflareKvCache);

  await cache.set("analytics:ws_1:w30", { total: 42 }, 15);
  assert.equal(backing.get("analytics:ws_1:w30")?.expirationTtl, 60);
  assert.deepEqual(await cache.get<{ total: number }>("analytics:ws_1:w30"), { total: 42 });

  await cache.set("analytics:ws_2:w30", { total: 7 }, 120);
  await cache.invalidatePrefix("analytics:ws_1:");
  assert.equal(await cache.get("analytics:ws_1:w30"), undefined);
  assert.deepEqual(await cache.get<{ total: number }>("analytics:ws_2:w30"), { total: 7 });
});

test("CloudflareBindingRateLimiter enforces edge limits cleanly inside authorization flow", async () => {
  let count = 0;
  const limiter = new CloudflareBindingRateLimiter(
    {
      async limit() {
        count += 1;
        return { success: count === 1 };
      },
    },
    60,
  );

  const auditEntries: unknown[] = [];
  const audit = {
    async write(entry: unknown) {
      auditEntries.push(entry);
    },
  };

  const first = await executeAuthorizedWorkspaceAction(
    {
      principal: {
        userId: "u1",
        organizationId: "org1",
        workspaceId: "ws1",
        role: "owner",
      },
      workspaceId: "ws1",
      permission: "analytics.read",
      action: "analytics.read",
      resourceType: "workspace",
      requestId: "req-1",
      rateLimiter: limiter,
      rateLimitKey: "ws1:u1",
      execute: async () => "ok",
    },
    audit,
  );
  assert.equal(first, "ok");

  await assert.rejects(
    () =>
      executeAuthorizedWorkspaceAction(
        {
          principal: {
            userId: "u1",
            organizationId: "org1",
            workspaceId: "ws1",
            role: "owner",
          },
          workspaceId: "ws1",
          permission: "analytics.read",
          action: "analytics.read",
          resourceType: "workspace",
          requestId: "req-2",
          rateLimiter: limiter,
          rateLimitKey: "ws1:u1",
          execute: async () => "blocked",
        },
        audit,
      ),
    RateLimitError,
  );
  assert.equal(auditEntries.length, 2);
});

test("Workers AI diagnostics scrub secrets first and never auto-execute SQL", async () => {
  let sentPrompt = "";
  let passedGateway = "";

  const result = await runAiDiagnostic(
    {
      mode: "sql",
      question:
        "Query orders using bearer_token=Bearer super-secret-jwt and postgres://u:pw@db/prod",
      projectId: "proj_1",
      projectName: "Storefront",
      provider: "supabase",
      tables: [{ schema: "public", name: "orders", columns: ["id", "status"] }],
    },
    {
      workersAiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      aiGatewayId: "foundry-gw",
      workersAi: {
        async run(_model, inputs, opts) {
          const messages = inputs.messages as readonly { role: string; content: string }[];
          sentPrompt = messages.map((m) => m.content).join("\n");
          passedGateway = opts?.gateway?.id ?? "";
          return {
            response: JSON.stringify({
              summary: "Reviewed orders table safely.",
              keyObservations: ["Use bounded LIMIT 50 query."],
              sqlProposal: 'SELECT "id", "status" FROM "public"."orders" LIMIT 50;',
            }),
          };
        },
      },
    },
  );

  assert.equal(passedGateway, "foundry-gw");
  assert.equal(sentPrompt.includes("super-secret-jwt"), false);
  assert.equal(sentPrompt.includes("u:pw@db"), false);
  assert.equal(result.traceability.provider, "cloudflare-workers-ai");
  assert.equal(result.autoExecuted, false);
  assert.equal(result.proposals[0]?.sqlClassification?.kind, "read_only");
});

test("Cloudflare send_email binding, Queues batch handling, Cron resolution, and Logs work end-to-end", async () => {
  const sentEmails: CloudflareSendEmailMessage[] = [];
  const emailDelivery = await deliverAlertNotification({
    channel: "email",
    emailRecipient: "ops@example.com",
    emailFrom: "alerts@foundry.example",
    emailSender: {
      async send(msg) {
        sentEmails.push(msg);
      },
    },
    event: {
      alertId: "a1",
      alertName: "Storage spike",
      workspaceId: "ws1",
      projectId: "p1",
      projectName: "Prod API",
      severity: "high",
      summary: "Database storage exceeded threshold",
      fingerprint: "fp-1",
      evaluatedAt: "2026-12-14T08:00:00Z",
      channels: ["email"],
    },
  });
  assert.equal(emailDelivery.status, "delivered");
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0]?.to, "ops@example.com");

  assert.deepEqual(resolveCronTasks("*/5 * * * *"), ["health.check", "alerts.evaluate"]);
  assert.deepEqual(resolveCronTasks("*/15 * * * *"), ["metrics.collect"]);
  assert.deepEqual(resolveCronTasks("0 * * * *"), ["security.scan"]);
  assert.deepEqual(resolveCronTasks("* * * * *"), []);

  const events: string[] = [];
  const batchHandles: CloudflareQueueMessageHandle[] = [
    {
      body: {
        kind: "webhook_delivery",
        workspaceId: "ws1",
        url: "https://example.com/hook",
        secret: "sec",
        eventName: "project.connected",
        payload: { ok: true },
      },
      ack: () => events.push("ack-1"),
      retry: () => events.push("retry-1"),
    },
    {
      body: {
        kind: "webhook_delivery",
        workspaceId: "ws1",
        url: "https://example.com/fail",
        secret: "sec",
        eventName: "project.connected",
        payload: { ok: false },
      },
      ack: () => events.push("ack-2"),
      retry: () => events.push("retry-2"),
    },
  ];
  const batchRes = await processFoundryQueueBatch(
    batchHandles,
    async (msg: FoundryQueueMessage) => {
      if (msg.kind === "webhook_delivery" && msg.url.includes("fail")) {
        throw new Error("Transient 502");
      }
    },
  );
  assert.deepEqual(batchRes, { acked: 1, retried: 1 });
  assert.deepEqual(events, ["ack-1", "retry-2"]);

  const scrubbedLog = emitCloudflareWorkerLog("info", {
    event: "test.worker.log",
    requestId: "req-cf-1",
    error: new Error("Failed for postgres://admin:secretpw@host:5432/db"),
    metadata: { apiKey: "secret-key-val", safe: "ok" },
  });
  assert.equal(JSON.stringify(scrubbedLog).includes("secretpw"), false);
  assert.equal((scrubbedLog.metadata as Record<string, unknown>).apiKey, "[REDACTED]");

  const cfEnvReport = validateRuntimeEnvironment(
    {
      BETTER_AUTH_SECRET: "a".repeat(32),
      FOUNDRY_ENCRYPTION_KEYS: '{"activeVersion":1,"keys":{"1":"abc"}}',
    },
    {
      HYPERDRIVE: { connectionString: "postgres://pool.hyperdrive.local/db" },
      FOUNDRY_CACHE: {},
      FOUNDRY_JOBS_WORKFLOW: {},
      AI: {},
      EMAIL: {},
      FOUNDRY_EVENTS_QUEUE: {},
      API_RATE_LIMITER: {},
    },
  );
  assert.equal(cfEnvReport.valid, true);
  assert.equal(cfEnvReport.warnings.length, 0);
  assert.equal(cfEnvReport.cloudflare.hyperdrive, true);
  assert.equal(cfEnvReport.cloudflare.workersAi, true);

  const policy = validateOperationalScalingPolicy({
    ...DEFAULT_OPERATIONAL_SCALING_POLICY,
    cacheStrategy: {
      mode: "cloudflare_kv",
      analyticsTtlSeconds: 120,
      metadataTtlSeconds: 300,
    },
  });
  assert.equal(policy.cacheStrategy.mode, "cloudflare_kv");
});
