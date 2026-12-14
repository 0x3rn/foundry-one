import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGlobalAttentionQueue,
  computeCostMonitoringSummary,
  detectMetricAnomalies,
} from "../packages/analytics/src/index";
import {
  DEFAULT_OPERATIONAL_SCALING_POLICY,
  evaluateScalingPlan,
  ScalingPolicyValidationError,
  validateOperationalScalingPolicy,
} from "../packages/jobs/src/index";
import {
  ProviderError,
  ProviderRegistry,
  requireCapability,
  type BackendProvider,
  type BackendProviderFactory,
} from "../packages/providers/core/src/index";

test("cost monitoring preserves explicit source attribution and returns null for unavailable metrics", () => {
  const summary = computeCostMonitoringSummary(
    [
      {
        projectId: "proj_supa",
        projectName: "Storefront Prod",
        provider: "supabase",
        environment: "production",
        billingMonthlyUsd: {
          databaseCompute: 25,
        },
        usage: {
          storageBytes: 10 * 1024 * 1024 * 1024,
          bandwidthBytes: 20 * 1024 * 1024 * 1024,
        },
      },
      {
        projectId: "proj_fb",
        projectName: "Mobile App",
        provider: "firebase",
        environment: "staging",
        usage: {
          documentReads: 5_000_000,
          documentWrites: 1_000_000,
          functionInvocations: 2_000_000,
        },
      },
      {
        projectId: "proj_empty",
        projectName: "Uninstrumented Sandbox",
        provider: "supabase",
        environment: "development",
      },
    ],
    { now: new Date("2026-12-14T00:00:00.000Z") },
  );

  const supa = summary.projects.find((p) => p.projectId === "proj_supa")!;
  assert.equal(supa.categories.databaseCompute.source, "provider_billing");
  assert.equal(supa.categories.databaseCompute.monthlyUsd, 25);
  assert.equal(supa.categories.storage.source, "usage_estimate");
  assert.equal(supa.categories.storage.monthlyUsd, 0.23);
  assert.equal(supa.categories.bandwidth.source, "usage_estimate");
  assert.equal(supa.categories.bandwidth.monthlyUsd, 1.8);
  assert.equal(supa.categories.readsWrites.source, "unavailable");
  assert.equal(supa.categories.readsWrites.monthlyUsd, null);
  assert.equal(supa.categories.functions.source, "unavailable");
  assert.equal(supa.categories.functions.monthlyUsd, null);

  const fb = summary.projects.find((p) => p.projectId === "proj_fb")!;
  assert.equal(fb.categories.readsWrites.source, "usage_estimate");
  assert.equal(fb.categories.readsWrites.monthlyUsd, 2.88);
  assert.equal(fb.categories.functions.source, "usage_estimate");
  assert.equal(fb.categories.functions.monthlyUsd, 0.8);

  const empty = summary.projects.find((p) => p.projectId === "proj_empty")!;
  assert.equal(empty.knownMonthlyUsd, null);
  assert.equal(empty.unavailableCategories.length, 5);

  assert.equal(summary.totals.providerBillingUsd, 25);
  assert.equal(summary.totals.estimatedUsageUsd, 5.71);
  assert.equal(summary.totals.combinedKnownUsd, 30.71);
  assert.equal(summary.byProvider.length, 2);
});

test("baseline-gated anomaly detection suppresses insufficient baselines, detects spikes, and ranks attention queue", () => {
  const baseTimestamps = [
    "2026-12-01T00:00:00Z",
    "2026-12-02T00:00:00Z",
    "2026-12-03T00:00:00Z",
    "2026-12-04T00:00:00Z",
    "2026-12-05T00:00:00Z",
    "2026-12-06T00:00:00Z",
  ];

  const report = detectMetricAnomalies([
    {
      projectId: "proj_short",
      projectName: "New Project",
      provider: "supabase",
      environment: "development",
      metric: "storage_spike",
      samples: [
        { capturedAt: baseTimestamps[0]!, value: 100 },
        { capturedAt: baseTimestamps[1]!, value: 100 },
        { capturedAt: baseTimestamps[2]!, value: 50000 },
      ],
    },
    {
      projectId: "proj_stable",
      projectName: "Stable API",
      provider: "supabase",
      environment: "production",
      metric: "auth_spike",
      samples: baseTimestamps.map((ts, idx) => ({
        capturedAt: ts,
        value: 100 + idx * 2,
      })),
    },
    {
      projectId: "proj_reads",
      projectName: "Mobile App",
      provider: "firebase",
      environment: "production",
      metric: "firebase_read_spike",
      samples: [
        { capturedAt: baseTimestamps[0]!, value: 1000 },
        { capturedAt: baseTimestamps[1]!, value: 1100 },
        { capturedAt: baseTimestamps[2]!, value: 950 },
        { capturedAt: baseTimestamps[3]!, value: 1050 },
        { capturedAt: baseTimestamps[4]!, value: 900 },
        { capturedAt: baseTimestamps[5]!, value: 6000 },
      ],
    },
    {
      projectId: "proj_errors",
      projectName: "Workers API",
      provider: "supabase",
      environment: "production",
      metric: "function_error_spike",
      samples: [
        { capturedAt: baseTimestamps[0]!, value: 4 },
        { capturedAt: baseTimestamps[1]!, value: 5 },
        { capturedAt: baseTimestamps[2]!, value: 6 },
        { capturedAt: baseTimestamps[3]!, value: 5 },
        { capturedAt: baseTimestamps[4]!, value: 5 },
        { capturedAt: baseTimestamps[5]!, value: 30 },
      ],
    },
  ]);

  assert.equal(report.anomalies.length, 2);
  assert.equal(
    report.suppressed.find((s) => s.projectId === "proj_short")?.status,
    "insufficient_baseline",
  );
  assert.equal(report.suppressed.find((s) => s.projectId === "proj_stable")?.status, "normal");
  assert.ok(report.anomalies.every((a) => a.severity === "critical"));
  assert.ok(report.anomalies.some((a) => a.projectId === "proj_errors"));
  assert.ok(report.anomalies.some((a) => a.projectId === "proj_reads"));

  const costs = computeCostMonitoringSummary([
    {
      projectId: "proj_reads",
      projectName: "Mobile App",
      provider: "firebase",
      environment: "production",
      billingMonthlyUsd: { readsWrites: 145 },
    },
  ]);

  const queue = buildGlobalAttentionQueue({
    costs,
    anomalies: report,
    security: [
      {
        projectId: "proj_sec",
        projectName: "Legacy DB",
        provider: "supabase",
        environment: "production",
        securityScore: 48,
        openFindingsCount: 4,
        criticalFindingsCount: 1,
        updatedAt: "2026-12-06T01:00:00Z",
      },
    ],
    health: [
      {
        projectId: "proj_health",
        projectName: "Staging Edge",
        provider: "firebase",
        environment: "staging",
        status: "unreachable",
        reason: "Upstream timeout",
        checkedAt: "2026-12-06T02:00:00Z",
      },
    ],
  });

  assert.equal(queue[0]?.severity, "critical");
  assert.ok(queue.some((q) => q.category === "cost"));
  assert.ok(queue.some((q) => q.category === "security"));
  assert.ok(queue.some((q) => q.category === "health"));
  assert.ok(queue.some((q) => q.category === "anomaly"));
});

test("operational scaling controls validate strict bounds and surface operational warnings", () => {
  const valid = validateOperationalScalingPolicy({
    ...DEFAULT_OPERATIONAL_SCALING_POLICY,
    jobConcurrency: { metricCollection: 12, healthChecks: 10, securityScans: 8 },
    cacheStrategy: { mode: "memory", analyticsTtlSeconds: 60, metadataTtlSeconds: 180 },
    providerRateLimits: {
      supabaseRequestsPerMinute: 60,
      firebaseRequestsPerMinute: 90,
      burstMultiplier: 2,
    },
  });

  const plan = evaluateScalingPlan(valid, {
    projectCount: 16,
    activeProviders: ["supabase", "firebase"],
  });
  assert.equal(plan.peakConcurrentProviderCalls, 30);
  assert.equal(plan.warnings.length, 2);

  assert.throws(
    () =>
      validateOperationalScalingPolicy({
        ...DEFAULT_OPERATIONAL_SCALING_POLICY,
        jobConcurrency: { metricCollection: 99, healthChecks: 2, securityScans: 2 },
      }),
    ScalingPolicyValidationError,
  );
  assert.throws(
    () =>
      validateOperationalScalingPolicy({
        ...DEFAULT_OPERATIONAL_SCALING_POLICY,
        cacheStrategy: { mode: "memcached", analyticsTtlSeconds: 60, metadataTtlSeconds: 60 },
      }),
    ScalingPolicyValidationError,
  );
});

test("mock third provider integrates through core ProviderRegistry and ProviderLifecycle without core branches", async () => {
  const capabilities = {
    projectMetadata: true,
    relationalDatabase: true,
    documentDatabase: false,
    realtimeDatabase: false,
    sql: true,
    auth: false,
    storage: false,
    functions: false,
    logs: false,
    metrics: true,
    security: false,
  } as const;

  const mockD1Provider: BackendProvider = {
    name: "mock-d1",
    services: {
      database: {
        listTables: async () => [
          { id: "main.events", name: "events", kind: "table", schema: "main" },
        ],
        listRows: async () => ({ items: [{ id: "1", values: { kind: "signup" } }] }),
        executeQuery: async () => ({
          columns: ["count"],
          rows: [{ count: 42 }],
          rowCount: 1,
          truncated: false,
          durationMs: 4,
        }),
      },
      metrics: {
        listMetrics: async () => [
          {
            name: "database_size_bytes",
            value: 5242880,
            unit: "bytes",
            timestamp: "2026-12-14T00:00:00Z",
          },
        ],
      },
    },
    connect: async () => ({ state: "healthy", checkedAt: "2026-12-14T00:00:00Z" }),
    disconnect: async () => undefined,
    testConnection: async () => ({ ok: true }),
    getProjectMetadata: async () => ({
      id: "d1-db-1",
      name: "Edge Events D1",
      provider: "mock-d1",
      region: "wnam",
      environment: "production",
    }),
    getCapabilities: async () => capabilities,
  };

  const factory: BackendProviderFactory = {
    name: "mock-d1",
    create: async () => mockD1Provider,
  };

  const registry = new ProviderRegistry();
  registry.register(factory);
  assert.deepEqual(registry.list(), ["mock-d1"]);

  const lifecycle = await registry.create("mock-d1", {
    connectionId: "conn_d1",
    projectId: "proj_d1",
    credentials: { apiToken: "cf-token-stub" },
  });

  const connResult = await lifecycle.connect();
  assert.equal(connResult.state, "healthy");
  assert.equal(lifecycle.status, "connected");

  const tables = await lifecycle.provider.services.database!.listTables();
  assert.equal(tables[0]?.name, "events");
  const metrics = await lifecycle.provider.services.metrics!.listMetrics();
  assert.equal(metrics[0]?.value, 5242880);

  const caps = await lifecycle.provider.getCapabilities();
  assert.throws(
    () =>
      requireCapability(caps, "auth", {
        provider: lifecycle.provider.name,
        operation: "listAuthUsers",
      }),
    (err: unknown) => err instanceof ProviderError && err.code === "capability_unsupported",
  );

  await lifecycle.close();
  assert.equal(lifecycle.status, "closed");
});
