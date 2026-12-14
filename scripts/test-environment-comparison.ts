import assert from "node:assert/strict";
import test from "node:test";
import {
  buildUnifiedTimeline,
  compareEnvironments,
  deduplicateLogicalApplications,
  groupLogicalApplications,
  type EnvironmentProjectSnapshot,
  type UnifiedTimelineEvent,
} from "@foundry/analytics";

function makeEnv(
  overrides: Partial<EnvironmentProjectSnapshot> &
    Pick<EnvironmentProjectSnapshot, "id" | "name" | "environment" | "provider">,
): EnvironmentProjectSnapshot {
  return {
    connectionStatus: "healthy",
    securityScore: 90,
    openFindingsCount: 0,
    criticalFindingsCount: 0,
    metrics: {
      users: 100,
      databaseBytes: 1024,
      storageBytes: 2048,
      functionsCount: 2,
      errorGroups: 0,
    },
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

test("groupLogicalApplications groups Prod/Staging/Dev cleanly without double counting raw connections", () => {
  const envs: EnvironmentProjectSnapshot[] = [
    makeEnv({
      id: "p_dev",
      name: "Checkout Development",
      environment: "development",
      provider: "firebase",
    }),
    makeEnv({
      id: "p_prod",
      name: "Checkout Production",
      environment: "production",
      provider: "supabase",
    }),
    makeEnv({
      id: "p_stg",
      name: "Checkout Staging",
      environment: "staging",
      provider: "supabase",
    }),
    makeEnv({
      id: "p_billing",
      name: "Billing Prod",
      environment: "production",
      provider: "firebase",
    }),
  ];

  const groups = groupLogicalApplications(envs);
  assert.equal(groups.length, 2);

  const checkout = groups.find((g) => g.applicationName === "Checkout");
  assert.ok(checkout);
  assert.equal(checkout.canonicalProjectId, "p_prod");
  assert.deepEqual(
    checkout.environments.map((e) => e.environment),
    ["production", "staging", "development"],
  );
  assert.deepEqual(checkout.providers, ["supabase", "firebase"]);

  const deduped = deduplicateLogicalApplications(
    envs.map((env) => ({
      id: env.id,
      name: env.name,
      environment: env.environment,
      createdAt: env.createdAt,
      connections: [
        {
          id: `conn_${env.id}`,
          name: env.name,
          provider: env.provider as "supabase" | "firebase",
          status: "healthy",
        },
      ],
      snapshots: [],
      openFindingsCount: env.openFindingsCount,
      criticalFindingsCount: env.criticalFindingsCount,
    })),
  );
  assert.equal(deduped.length, 2);
});

test("compareEnvironments handles same-provider schema/security drift and cross-provider non-comparable dimensions", () => {
  const supaProd = makeEnv({
    id: "s_prod",
    name: "Core Production",
    environment: "production",
    provider: "supabase",
    securityScore: 95,
    schemaTableNames: ["public.users", "public.orders"],
    capabilities: {
      relationalDatabase: true,
      sql: true,
      auth: true,
      storage: true,
      functions: true,
      logs: true,
      metrics: true,
      security: true,
    },
  });

  const supaStaging = makeEnv({
    id: "s_stg",
    name: "Core Staging",
    environment: "staging",
    provider: "supabase",
    securityScore: 70,
    openFindingsCount: 2,
    criticalFindingsCount: 1,
    schemaTableNames: ["public.users", "public.orders", "public.draft_feature"],
    capabilities: {
      relationalDatabase: true,
      sql: true,
      auth: true,
      storage: true,
      functions: false,
      logs: true,
      metrics: true,
      security: true,
    },
    metrics: {
      users: 15,
      databaseBytes: 512,
      storageBytes: null,
      functionsCount: 1,
      errorGroups: 3,
    },
  });

  const sameProvider = compareEnvironments(supaProd, supaStaging);
  assert.equal(
    sameProvider.dimensions.find((d) => d.key === "database.schema")?.comparability,
    "comparable",
  );
  assert.equal(
    sameProvider.dimensions.find((d) => d.key === "database.schema")?.severity,
    "warning",
  );
  assert.equal(
    sameProvider.dimensions.find((d) => d.key === "security.score")?.severity,
    "critical",
  );
  assert.equal(
    sameProvider.dimensions.find((d) => d.key === "metrics.storage_bytes")?.comparability,
    "unavailable",
  );

  const firebaseProd = makeEnv({
    id: "f_prod",
    name: "Mobile Production",
    environment: "production",
    provider: "firebase",
    securityScore: 88,
    capabilities: {
      relationalDatabase: false,
      sql: false,
      documentDatabase: true,
      realtimeDatabase: true,
      auth: true,
      storage: true,
      functions: true,
      logs: true,
      metrics: true,
      security: true,
    },
  });

  const crossProvider = compareEnvironments(supaProd, firebaseProd);
  const paradigmRow = crossProvider.dimensions.find((d) => d.key === "database.paradigm");
  assert.equal(paradigmRow?.comparability, "non_comparable");
  assert.equal(
    crossProvider.dimensions.find((d) => d.key === "security.score")?.comparability,
    "comparable",
  );
});

test("buildUnifiedTimeline merges cross-provider events sorted newest first with accurate filtering", () => {
  const events: UnifiedTimelineEvent[] = [
    {
      id: "e1",
      kind: "audit",
      projectId: "p1",
      projectName: "Checkout Production",
      environment: "production",
      provider: "supabase",
      severity: "info",
      title: "database.sql.execute",
      detail: "sql_query · success",
      occurredAt: "2026-12-14T01:00:00Z",
    },
    {
      id: "e2",
      kind: "finding",
      projectId: "p2",
      projectName: "Checkout Development",
      environment: "development",
      provider: "firebase",
      severity: "critical",
      title: "Firestore rules allow unauthenticated public writes",
      detail: "open · firestore_rules:firestore.rules",
      occurredAt: "2026-12-14T02:00:00Z",
    },
    {
      id: "e3",
      kind: "alert",
      projectId: "p2",
      projectName: "Checkout Development",
      environment: "development",
      provider: "firebase",
      severity: "warning",
      title: "Function error spike",
      detail: "open · error rate exceeded",
      occurredAt: "2026-12-14T01:30:00Z",
    },
  ];

  const allSorted = buildUnifiedTimeline(events);
  assert.deepEqual(
    allSorted.map((e) => e.id),
    ["e2", "e3", "e1"],
  );

  const firebaseOnly = buildUnifiedTimeline(events, { provider: "firebase", kind: "finding" });
  assert.deepEqual(
    firebaseOnly.map((e) => e.id),
    ["e2"],
  );
});
