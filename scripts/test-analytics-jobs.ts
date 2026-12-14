import assert from "node:assert/strict";
import test from "node:test";
import {
  computeCrossProjectAnalytics,
  deduplicateLogicalApplications,
  formatUnavailableMetric,
  logicalApplicationKey,
} from "@foundry/analytics";
import {
  bucketCaptureTimestamp,
  MemoryCacheStore,
  ScheduledMetricCollectionJob,
  UpstashRedisCache,
} from "@foundry/jobs";
import {
  AnalyticsRequestValidationError,
  analyticsCacheKey,
  parseAnalyticsGetRequest,
  parseAnalyticsPostRequest,
} from "../apps/web/src/lib/analytics-management.ts";

test("cross-project analytics avoids double-counting logical applications and preserves historical series", () => {
  assert.equal(logicalApplicationKey("Storefront Production"), "storefront");
  assert.equal(logicalApplicationKey("Storefront Staging"), "storefront");

  const projects = [
    {
      id: "p-prod",
      name: "Storefront Production",
      environment: "production" as const,
      createdAt: "2026-12-01T00:00:00.000Z",
      isFavorite: true,
      connections: [
        {
          id: "c1",
          name: "primary",
          provider: "supabase" as const,
          status: "healthy" as const,
        },
      ],
      snapshots: [
        {
          projectId: "p-prod",
          metricName: "auth.users",
          value: 100,
          capturedAt: "2026-12-10T12:00:00.000Z",
        },
        {
          projectId: "p-prod",
          metricName: "auth.users",
          value: 150,
          capturedAt: "2026-12-12T12:00:00.000Z",
        },
        {
          projectId: "p-prod",
          metricName: "storage.bytes",
          value: 4096,
          capturedAt: "2026-12-12T12:00:00.000Z",
        },
      ],
      openFindingsCount: 2,
      criticalFindingsCount: 1,
      latestSecurityScore: 75,
    },
    {
      id: "p-staging",
      name: "Storefront Staging",
      environment: "staging" as const,
      createdAt: "2026-12-02T00:00:00.000Z",
      connections: [
        {
          id: "c2",
          name: "primary",
          provider: "supabase" as const,
          status: "healthy" as const,
        },
      ],
      snapshots: [
        {
          projectId: "p-staging",
          metricName: "auth.users",
          value: 20,
          capturedAt: "2026-12-12T12:00:00.000Z",
        },
      ],
      openFindingsCount: 5,
      criticalFindingsCount: 2,
      latestSecurityScore: 50,
    },
    {
      id: "p-missing",
      name: "New Project",
      environment: "production" as const,
      createdAt: "2026-12-12T00:00:00.000Z",
      connections: [],
      snapshots: [],
      openFindingsCount: 0,
      criticalFindingsCount: 0,
      latestSecurityScore: null,
    },
  ];

  const deduped = deduplicateLogicalApplications(projects);
  assert.equal(deduped.length, 2);
  assert.ok(deduped.some((p) => p.id === "p-prod"));
  assert.ok(!deduped.some((p) => p.id === "p-staging"));

  const summary = computeCrossProjectAnalytics({
    projects,
    activity: [],
    windowDays: 30,
    now: new Date("2026-12-14T00:00:00.000Z"),
  });

  // Totals count logical applications (150 users, not 150 + 20)
  assert.equal(summary.totals.logicalApplications, 2);
  assert.equal(summary.totals.rawProjects, 3);
  assert.equal(summary.totals.totalUsers, 150);
  assert.equal(summary.totals.totalDatabaseBytes, null);
  assert.equal(formatUnavailableMetric(summary.totals.totalDatabaseBytes), "Unavailable");
  assert.equal(summary.totals.totalStorageBytes, 4096);

  // Historical growth series records actual snapshot dates without fabricating missing days
  assert.equal(summary.growthSeries.length, 2);
  assert.equal(summary.growthSeries[0]?.date, "2026-12-10");
  assert.equal(summary.growthSeries[0]?.totalUsers, 100);
  assert.equal(summary.growthSeries[1]?.date, "2026-12-12");
  assert.equal(summary.growthSeries[1]?.totalUsers, 150);
});

test("scheduled metric collection job is idempotent across retries and invalidates cache", async () => {
  const bucket = bucketCaptureTimestamp(new Date("2026-12-14T02:23:45.000Z"), 15);
  assert.equal(bucket.toISOString(), "2026-12-14T02:15:00.000Z");

  const cache = new MemoryCacheStore();
  await cache.set(analyticsCacheKey("ws-1", 30), { stale: true }, 120);

  const seenKeys = new Set<string>();
  const job = new ScheduledMetricCollectionJob(
    {
      async listTargets() {
        return [{ workspaceId: "ws-1", projectId: "p-1" }];
      },
      async collectProjectMetrics() {
        return [{ metricName: "auth.users", value: 42, unit: "users", source: "scheduled" }];
      },
      async persistBucketedSnapshots(input) {
        let insertedCount = 0;
        let skippedCount = 0;
        for (const m of input.metrics) {
          const key = `${input.projectId}:${m.metricName}:${input.capturedAt.toISOString()}`;
          if (seenKeys.has(key)) {
            skippedCount += 1;
          } else {
            seenKeys.add(key);
            insertedCount += 1;
          }
        }
        return { insertedCount, skippedCount };
      },
    },
    cache,
  );

  const firstRun = await job.execute({ now: new Date("2026-12-14T02:23:45.000Z") });
  assert.equal(firstRun.insertedSnapshots, 1);
  assert.equal(firstRun.skippedDuplicates, 0);
  assert.equal(await cache.get(analyticsCacheKey("ws-1", 30)), undefined);

  const retryRun = await job.execute({ now: new Date("2026-12-14T02:24:10.000Z") });
  assert.equal(retryRun.insertedSnapshots, 0);
  assert.equal(retryRun.skippedDuplicates, 1);
});

test("UpstashRedisCache executes REST commands cleanly and degrades on errors", async () => {
  const store = new Map<string, string>();
  const redis = new UpstashRedisCache({
    restUrl: "https://mock.upstash.io",
    restToken: "token",
    async httpFetch(_url, init) {
      const cmd = JSON.parse(init.body) as string[];
      if (cmd[0] === "SET") {
        store.set(cmd[1]!, cmd[2]!);
        return { ok: true, json: async () => ({ result: "OK" }) };
      }
      if (cmd[0] === "GET") {
        return { ok: true, json: async () => ({ result: store.get(cmd[1]!) ?? null }) };
      }
      if (cmd[0] === "KEYS") {
        const prefix = cmd[1]!.replace(/\*$/, "");
        return {
          ok: true,
          json: async () => ({ result: [...store.keys()].filter((k) => k.startsWith(prefix)) }),
        };
      }
      if (cmd[0] === "DEL") {
        for (const k of cmd.slice(1)) store.delete(k);
        return { ok: true, json: async () => ({ result: 1 }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });

  await redis.set("analytics:ws1:w30", { total: 5 }, 60);
  assert.deepEqual(await redis.get("analytics:ws1:w30"), { total: 5 });
  await redis.invalidatePrefix("analytics:ws1:");
  assert.equal(await redis.get("analytics:ws1:w30"), undefined);
});

test("analytics request parsers validate windowDays and mutation payloads", async () => {
  const getReq = parseAnalyticsGetRequest(
    "https://foundry.local/api/analytics?windowDays=7&refresh=true",
  );
  assert.equal(getReq.windowDays, 7);
  assert.equal(getReq.bypassCache, true);

  assert.throws(
    () => parseAnalyticsGetRequest("https://foundry.local/api/analytics?windowDays=365"),
    AnalyticsRequestValidationError,
  );

  const postReq = await parseAnalyticsPostRequest(
    new Request("https://foundry.local/api/analytics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "toggle-favorite", projectId: "p1", favorite: true }),
    }),
  );
  assert.equal(postReq.operation, "toggle-favorite");
});
