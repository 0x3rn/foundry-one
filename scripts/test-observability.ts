import assert from "node:assert/strict";
import test from "node:test";
import {
  computeErrorSignature,
  groupRecurringErrors,
  redactLogEntry,
  redactLogMessage,
  redactSqlQueryPreview,
} from "@foundry/observability";
import { ProviderError } from "@foundry/providers-core";
import {
  createSupabaseProvider,
  type SupabaseDatabaseClient,
  type SupabaseHttpClient,
} from "@foundry/providers-supabase";
import {
  ObservabilityRequestValidationError,
  parseObservabilityGetRequest,
  scrubObservabilityAuditMetadata,
} from "../apps/web/src/lib/observability-management.ts";

function createObservabilityMockHttp(): SupabaseHttpClient {
  return {
    async request(url) {
      if (url.endsWith("/auth/v1/health")) {
        return { status: 200, json: async () => ({ version: "2.0.0" }) };
      }
      if (url.endsWith("/storage/v1/bucket")) {
        return { status: 200, json: async () => [] };
      }
      if (url.endsWith("/v1/projects/obsproj")) {
        return { status: 200, json: async () => ({ name: "Obs Project", region: "us-east-1" }) };
      }
      if (url.endsWith("/v1/projects/obsproj/functions")) {
        return {
          status: 200,
          json: async () => [
            {
              id: "fn-1",
              slug: "webhook-handler",
              name: "webhook-handler",
              status: "ACTIVE",
              version: 4,
              verify_jwt: true,
              runtime: "deno",
              updated_at: "2026-12-14T01:00:00.000Z",
            },
          ],
        };
      }
      if (url.includes("/analytics/endpoints/logs.all")) {
        return {
          status: 200,
          json: async () => ({
            result: [
              {
                id: "log-1",
                timestamp: "2026-12-14T02:00:00.000Z",
                event_message:
                  "Authorization Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig failed for user 550e8400-e29b-41d4-a716-446655440000",
                status_code: 500,
                execution_time_ms: 142,
                metadata: {
                  service: "edge-function",
                  function_id: "webhook-handler",
                  request_id: "req-100",
                  apiKey: "sbp_1234567890abcdef",
                },
              },
              {
                id: "log-2",
                timestamp: "2026-12-14T02:05:00.000Z",
                event_message:
                  "Authorization Bearer eyJhbGciOiJIUzI1NiJ9.otherpayload.sig failed for user 11111111-2222-3333-4444-555555555555",
                status_code: 500,
                execution_time_ms: 88,
                metadata: {
                  service: "edge-function",
                  function_id: "webhook-handler",
                  request_id: "req-101",
                },
              },
              {
                id: "log-3",
                timestamp: "2026-12-14T02:10:00.000Z",
                event_message:
                  "Connection timeout to postgres://postgres:supersecret@db.host:5432/app",
                status_code: 503,
                metadata: { service: "postgres" },
              },
            ],
          }),
        };
      }
      return { status: 404, json: async () => ({}) };
    },
  };
}

function createPerfMockDb(options: {
  readonly includeSlowStatements: boolean;
}): SupabaseDatabaseClient {
  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<readonly T[]> {
      if (sql.includes("SELECT 1 AS ok")) return [{ ok: 1 }] as unknown as readonly T[];
      if (sql.includes("pg_stat_database")) {
        return [{ blks_hit: 950, blks_read: 50 }] as unknown as readonly T[];
      }
      if (sql.includes("pg_stat_activity")) {
        return [
          { active_connections: 14, max_connections: 100, long_running_transactions: 1 },
        ] as unknown as readonly T[];
      }
      if (sql.includes("pg_locks")) {
        return [{ blocked_locks: 2 }] as unknown as readonly T[];
      }
      if (sql.includes("pg_stat_user_tables")) {
        return [
          {
            schema_name: "public",
            table_name: "orders",
            total_bytes: 1048576,
            index_bytes: 262144,
            seq_scan: 10,
            idx_scan: 90,
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("pg_stat_statements")) {
        if (!options.includeSlowStatements) {
          throw new Error('relation "pg_stat_statements" does not exist');
        }
        return [
          {
            queryid: "9001",
            query: "SELECT * FROM public.orders WHERE email = 'alice@example.com' AND total > 42",
            calls: 120,
            mean_exec_time: 85.4,
            max_exec_time: 210.2,
            total_exec_time: 10248,
            rows: 340,
          },
        ] as unknown as readonly T[];
      }
      return [] as unknown as readonly T[];
    },
    async end() {},
  };
}

test("observability redaction scrubs tokens, JWTs, Postgres URIs, and SQL literals", () => {
  const msg = redactLogMessage(
    "Bearer tok_abcdef123456 postgresql://admin:mySecretPass@host:5432/db?token=abc123",
  );
  assert.equal(msg.message.includes("tok_abcdef123456"), false);
  assert.equal(msg.message.includes("mySecretPass"), false);
  assert.equal(msg.message.includes("abc123"), false);
  assert.ok(msg.message.includes("Bearer [REDACTED]"));
  assert.ok(msg.message.includes("postgresql://admin:[REDACTED]@host:5432/db?token=[REDACTED]"));
  assert.ok(msg.redactedCount >= 3);

  const scrubbedEntry = redactLogEntry({
    id: "1",
    timestamp: "2026-12-14T00:00:00.000Z",
    level: "error",
    severity: "error",
    service: "api",
    message: "Failed with sbp_1234567890abcdef",
    metadata: {
      secretHeader: "secret_value",
      nested: { note: "Bearer my_secret_token_999" },
    },
  });
  assert.equal(scrubbedEntry.entry.message.includes("sbp_1234567890abcdef"), false);
  assert.equal(scrubbedEntry.entry.metadata?.secretHeader, "[REDACTED]");
  assert.equal(
    (scrubbedEntry.entry.metadata?.nested as Record<string, unknown>)?.note,
    "Bearer [REDACTED]",
  );

  const sqlPreview = redactSqlQueryPreview(
    "SELECT * FROM users WHERE email = 'secret@example.com' AND age > 25 -- private comment",
  );
  assert.equal(sqlPreview.includes("secret@example.com"), false);
  assert.equal(sqlPreview.includes("25"), false);
  assert.ok(sqlPreview.includes("SELECT * FROM users WHERE email = ? AND age > ?"));
});

test("deterministic error grouping merges identical templates without collapsing unrelated failures", () => {
  const sig1 = computeErrorSignature({
    service: "functions",
    statusCode: 500,
    message: "Failed for user 550e8400-e29b-41d4-a716-446655440000 after 12ms",
  });
  const sig2 = computeErrorSignature({
    service: "functions",
    statusCode: 500,
    message: "Failed for user 11111111-2222-3333-4444-555555555555 after 99ms",
  });
  const sigOther = computeErrorSignature({
    service: "database",
    statusCode: 503,
    message: "Deadlock detected on table orders",
  });

  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sigOther);

  const now = new Date("2026-12-14T03:00:00.000Z");
  const groups = groupRecurringErrors(
    [
      {
        id: "e1",
        timestamp: "2026-12-14T02:30:00.000Z",
        level: "error",
        severity: "error",
        service: "functions",
        message: "Failed for user 550e8400-e29b-41d4-a716-446655440000 after 12ms",
        statusCode: 500,
      },
      {
        id: "e2",
        timestamp: "2026-12-14T02:45:00.000Z",
        level: "error",
        severity: "error",
        service: "functions",
        message: "Failed for user 11111111-2222-3333-4444-555555555555 after 99ms",
        statusCode: 500,
      },
      {
        id: "e3",
        timestamp: "2026-12-14T01:30:00.000Z",
        level: "error",
        severity: "error",
        service: "database",
        message: "Deadlock detected on table orders",
        statusCode: 503,
      },
    ],
    now,
  );

  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.occurrences, 2);
  assert.equal(groups[0]?.trend, "new");
  assert.equal(groups[1]?.occurrences, 1);
});

test("Supabase observability services normalize functions, redact logs, and report unavailable telemetry cleanly", async () => {
  const provider = createSupabaseProvider(
    {
      projectUrl: "https://obsproj.supabase.co",
      serviceRoleKey: "service-role",
      managementApiToken: "sbp_valid_token",
      databaseUrl: "postgresql://postgres:secret@db.obsproj.supabase.co:5432/postgres",
    },
    createObservabilityMockHttp(),
    createPerfMockDb({ includeSlowStatements: true }),
  );
  await provider.connect();
  const caps = await provider.getCapabilities();
  assert.equal(caps.functions, true);
  assert.equal(caps.logs, true);
  assert.equal(caps.metrics, true);

  const functions = await provider.services.functions!.listFunctions();
  assert.equal(functions.length, 1);
  assert.equal(functions[0]?.slug, "webhook-handler");

  const detail = await provider.services.functions!.getFunctionDetail!("webhook-handler");
  assert.equal(detail.invocations24h, 2);
  assert.equal(detail.avgLatencyMs, 115);

  const logs = await provider.services.logs!.queryLogs!({ limit: 10 });
  assert.equal(logs.status, "available");
  assert.equal(logs.items.length, 3);
  assert.ok(logs.redactedCount >= 3);
  assert.equal(
    logs.items.some((l) => l.message.includes("supersecret")),
    false,
  );
  assert.equal(logs.items[0]?.metadata?.apiKey, "[REDACTED]");

  const groups = groupRecurringErrors(logs.items, new Date("2026-12-14T03:00:00.000Z"));
  assert.equal(groups.length, 2);

  const perf = await provider.services.metrics!.getPerformanceSummary!();
  assert.equal(perf.cacheHitRatio, 95);
  assert.equal(perf.activeConnections, 14);
  assert.equal(perf.blockedLocks, 2);
  assert.equal(perf.slowQueries.length, 1);
  assert.equal(perf.slowQueries[0]?.queryPreview.includes("alice@example.com"), false);
  assert.equal(perf.tableSizes[0]?.table, "orders");

  // Without Management API token or pg_stat_statements, provider labels unavailable instead of inventing metrics
  const minimalProvider = createSupabaseProvider(
    {
      projectUrl: "https://obsproj.supabase.co",
      serviceRoleKey: "service-role",
      databaseUrl: "postgresql://postgres:secret@db.obsproj.supabase.co:5432/postgres",
    },
    createObservabilityMockHttp(),
    createPerfMockDb({ includeSlowStatements: false }),
  );
  await minimalProvider.connect();
  const unavailableLogs = await minimalProvider.services.logs!.queryLogs!();
  assert.equal(unavailableLogs.status, "unavailable");

  const partialPerf = await minimalProvider.services.metrics!.getPerformanceSummary!();
  assert.equal(partialPerf.status, "partial");
  assert.ok(partialPerf.unavailableMetrics.includes("slow_queries"));
  assert.ok(partialPerf.unavailableMetrics.includes("api_latency"));
  assert.equal(partialPerf.apiAvgLatencyMs, null);

  await assert.rejects(
    () => minimalProvider.services.functions!.listFunctions(),
    (err: unknown) => err instanceof ProviderError && err.code === "capability_unsupported",
  );
});

test("observability request parser validates bounds and scrubs audit metadata", () => {
  const parsed = parseObservabilityGetRequest(
    "https://foundry.local/api/projects/p1/observability?resource=logs&services=api,functions&severities=error,fatal&limit=50&cursor=100",
  );
  assert.equal(parsed.resource, "logs");
  assert.deepEqual(parsed.logQuery.services, ["api", "functions"]);
  assert.deepEqual(parsed.logQuery.severities, ["error", "fatal"]);
  assert.equal(parsed.logQuery.limit, 50);
  assert.equal(parsed.logQuery.cursor, "100");

  assert.throws(
    () =>
      parseObservabilityGetRequest(
        "https://foundry.local/api/projects/p1/observability?resource=logs&limit=999",
      ),
    ObservabilityRequestValidationError,
  );
  assert.throws(
    () =>
      parseObservabilityGetRequest(
        "https://foundry.local/api/projects/p1/observability?resource=function-detail",
      ),
    ObservabilityRequestValidationError,
  );
  assert.throws(
    () =>
      parseObservabilityGetRequest(
        "https://foundry.local/api/projects/p1/observability?resource=logs&services=unknown",
      ),
    ObservabilityRequestValidationError,
  );

  const scrubbed = scrubObservabilityAuditMetadata({
    resource: "logs",
    managementApiToken: "secret",
    authorization: "Bearer xyz",
  });
  assert.equal("managementApiToken" in scrubbed, false);
  assert.equal("authorization" in scrubbed, false);
  assert.equal(scrubbed.resource, "logs");
});
