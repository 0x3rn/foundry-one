import assert from "node:assert/strict";
import test from "node:test";
import type { AuditLogEntry, AuditLogWriter } from "@foundry/observability";
import { ProviderError } from "@foundry/providers-core";
import {
  createSupabaseProvider,
  type SupabaseDatabaseClient,
  type SupabaseHttpClient,
} from "@foundry/providers-supabase";
import {
  AuthorizationError,
  buildRlsPolicySql,
  computeSecurityScore,
  createConfirmationChallenge,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  InvalidConfirmationError,
  ProjectScopeError,
  RateLimitError,
  reconcileSecurityFindings,
  RlsSqlValidationError,
  type ProjectScopeResolver,
} from "@foundry/security";
import {
  filterSecurityFindings,
  isDestructiveRlsOperation,
  parseSecurityGetRequest,
  parseSecurityPostRequest,
  scrubSecurityAuditMetadata,
  SecurityRequestValidationError,
} from "../apps/web/src/lib/security-center.ts";

class MemoryAuditLog implements AuditLogWriter {
  readonly entries: AuditLogEntry[] = [];

  async write(entry: AuditLogEntry): Promise<void> {
    this.entries.push(entry);
  }
}

class MemoryProjectScope implements ProjectScopeResolver {
  constructor(private readonly scopedProjects: Readonly<Record<string, readonly string[]>>) {}

  async projectBelongsToWorkspace(projectId: string, workspaceId: string): Promise<boolean> {
    return (this.scopedProjects[workspaceId] ?? []).includes(projectId);
  }
}

function createMockSupabaseHttp(options: { readonly publicBuckets?: boolean }): SupabaseHttpClient {
  return {
    async request(url) {
      if (url.endsWith("/auth/v1/health")) {
        return { status: 200, json: async () => ({ version: "2.0.0" }) };
      }
      if (url.endsWith("/storage/v1/bucket")) {
        return {
          status: 200,
          json: async () =>
            options.publicBuckets
              ? [{ id: "avatars", name: "avatars", public: true }]
              : [
                  {
                    id: "private-docs",
                    name: "private-docs",
                    public: false,
                    file_size_limit: 1024,
                  },
                ],
        };
      }
      if (url.includes("/postgrest")) {
        return { status: 200, json: async () => ({ db_schema: "public" }) };
      }
      if (url.includes("/config/auth")) {
        return {
          status: 200,
          json: async () => ({
            site_url: "https://app.example.com",
            external_email_enabled: true,
            mailer_autoconfirm: false,
            disable_signup: false,
            jwt_exp: 3600,
          }),
        };
      }
      return { status: 404, json: async () => ({}) };
    },
  };
}

function createUnsafeDatabaseClient(executedSql: string[]): SupabaseDatabaseClient {
  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<readonly T[]> {
      executedSql.push(sql);
      if (sql.includes("SELECT 1 AS ok")) {
        return [{ ok: 1 }] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_class c") && sql.includes("n.nspname NOT LIKE")) {
        return [
          {
            schema_name: "public",
            table_name: "payments",
            rls_enabled: false,
            rls_forced: false,
          },
          {
            schema_name: "public",
            table_name: "notes",
            rls_enabled: true,
            rls_forced: false,
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("role_table_grants")) {
        return [
          {
            table_schema: "public",
            table_name: "payments",
            grantee: "anon",
            privilege_type: "SELECT",
          },
          {
            table_schema: "public",
            table_name: "payments",
            grantee: "anon",
            privilege_type: "INSERT",
          },
          {
            table_schema: "public",
            table_name: "notes",
            grantee: "anon",
            privilege_type: "INSERT",
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_policies") && sql.includes("schemaname NOT IN")) {
        return [
          {
            schemaname: "public",
            tablename: "notes",
            policyname: "anon_open_insert",
            permissive: "PERMISSIVE",
            cmd: "INSERT",
            roles: "{anon}",
            qual: null,
            with_check: "true",
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("information_schema.columns")) {
        return [
          { table_schema: "public", table_name: "payments", column_name: "id" },
          { table_schema: "public", table_name: "payments", column_name: "api_key" },
        ] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_proc p")) {
        return [
          {
            schema_name: "public",
            function_name: "reset_billing",
            identity_args: "target_id uuid",
            proconfig: null,
            anon_executable: true,
            public_executable: false,
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("n.nspname = 'storage'")) {
        return [
          { relname: "objects", relrowsecurity: true },
          { relname: "buckets", relrowsecurity: true },
        ] as unknown as readonly T[];
      }
      if (sql.includes("schemaname = 'storage'")) {
        return [] as unknown as readonly T[];
      }
      return [] as unknown as readonly T[];
    },
    async end() {},
  };
}

function createSafeDatabaseClient(): SupabaseDatabaseClient {
  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<readonly T[]> {
      if (sql.includes("SELECT 1 AS ok")) {
        return [{ ok: 1 }] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_class c") && sql.includes("n.nspname NOT LIKE")) {
        return [
          {
            schema_name: "public",
            table_name: "accounts",
            rls_enabled: true,
            rls_forced: true,
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("role_table_grants")) {
        // Supabase grants anon/authenticated on public tables by default; RLS enforces isolation.
        return [
          {
            table_schema: "public",
            table_name: "accounts",
            grantee: "anon",
            privilege_type: "SELECT",
          },
          {
            table_schema: "public",
            table_name: "accounts",
            grantee: "anon",
            privilege_type: "INSERT",
          },
          {
            table_schema: "public",
            table_name: "accounts",
            grantee: "authenticated",
            privilege_type: "SELECT",
          },
          {
            table_schema: "public",
            table_name: "accounts",
            grantee: "authenticated",
            privilege_type: "INSERT",
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_policies") && sql.includes("schemaname NOT IN")) {
        return [
          {
            schemaname: "public",
            tablename: "accounts",
            policyname: "owner_scoped_all",
            permissive: "PERMISSIVE",
            cmd: "ALL",
            roles: "{authenticated}",
            qual: "(auth.uid() = user_id)",
            with_check: "(auth.uid() = user_id)",
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("information_schema.columns")) {
        return [
          { table_schema: "public", table_name: "accounts", column_name: "user_id" },
          { table_schema: "public", table_name: "accounts", column_name: "recovery_code" },
        ] as unknown as readonly T[];
      }
      if (sql.includes("FROM pg_proc p")) {
        return [
          {
            schema_name: "public",
            function_name: "safe_helper",
            identity_args: "",
            proconfig: ["search_path=public, pg_temp"],
            anon_executable: false,
            public_executable: false,
          },
        ] as unknown as readonly T[];
      }
      if (sql.includes("n.nspname = 'storage'")) {
        return [
          { relname: "objects", relrowsecurity: true },
          { relname: "buckets", relrowsecurity: true },
        ] as unknown as readonly T[];
      }
      if (sql.includes("schemaname = 'storage'")) {
        return [] as unknown as readonly T[];
      }
      return [] as unknown as readonly T[];
    },
    async end() {},
  };
}

test("Supabase security scanner detects real exposures with evidence and avoids critical false positives on safe fixtures", async () => {
  const executedSql: string[] = [];
  const unsafeProvider = createSupabaseProvider(
    {
      projectUrl: "https://unsafeproj.supabase.co",
      serviceRoleKey: "service-role-secret",
      managementApiToken: "sbp_management_token",
      databaseUrl: "postgresql://postgres:secret@db.unsafeproj.supabase.co:5432/postgres",
    },
    createMockSupabaseHttp({ publicBuckets: true }),
    createUnsafeDatabaseClient(executedSql),
  );

  await unsafeProvider.connect();
  const unsafeCaps = await unsafeProvider.getCapabilities();
  assert.equal(unsafeCaps.security, true);

  const report = await unsafeProvider.services.security!.runSecurityScan!();
  assert.equal(report.status, "available");
  assert.ok(
    report.findings.some(
      (f) => f.fingerprint === "db.missing_rls:public.payments" && f.severity === "critical",
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.fingerprint === "db.anon_write_exposure:public.payments" && f.severity === "critical",
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.fingerprint === "db.sensitive_exposed_columns:public.payments" &&
        f.severity === "critical",
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.fingerprint === "db.permissive_policy:public.notes.anon_open_insert" &&
        f.severity === "critical",
    ),
  );
  assert.ok(
    report.findings.some(
      (f) => f.fingerprint === "db.security_definer:public.reset_billing" && f.severity === "high",
    ),
  );
  assert.ok(
    report.findings.some(
      (f) => f.fingerprint === "storage.public-bucket:avatars" && f.severity === "high",
    ),
  );

  const paymentsMatrix = report.exposureMatrix.find((row) => row.table === "payments");
  assert.ok(paymentsMatrix);
  assert.equal(paymentsMatrix.apiExposed, true);
  assert.equal(paymentsMatrix.rlsEnabled, false);
  assert.equal(paymentsMatrix.anonWritable, true);
  assert.deepEqual(paymentsMatrix.sensitiveColumns, ["api_key"]);

  const safeProvider = createSupabaseProvider(
    {
      projectUrl: "https://safeproj.supabase.co",
      serviceRoleKey: "service-role-secret",
      managementApiToken: "sbp_management_token",
      databaseUrl: "postgresql://postgres:secret@db.safeproj.supabase.co:5432/postgres",
    },
    createMockSupabaseHttp({ publicBuckets: false }),
    createSafeDatabaseClient(),
  );
  await safeProvider.connect();
  const safeReport = await safeProvider.services.security!.runSecurityScan!();
  assert.equal(safeReport.status, "available");
  const severeFindings = safeReport.findings.filter(
    (f) => f.severity === "critical" || f.severity === "high" || f.severity === "medium",
  );
  assert.equal(severeFindings.length, 0);

  const safeScore = computeSecurityScore(
    safeReport.findings.map((f) => ({
      severity: f.severity,
      state: "open" as const,
      domain: f.domain,
    })),
  );
  assert.equal(safeScore.overallScore, 100);
  assert.equal(safeScore.grade, "A");
});

test("finding reconciliation tracks new, persisted, resolved, reintroduced, and preserves degraded domains", () => {
  const t1 = new Date("2026-12-14T00:00:00.000Z");
  const t2 = new Date("2026-12-14T01:00:00.000Z");
  const t3 = new Date("2026-12-14T02:00:00.000Z");

  const findingA = {
    fingerprint: "db.missing_rls:public.orders",
    title: "RLS disabled on public.orders",
    severity: "critical" as const,
    domain: "database" as const,
    ruleCode: "db.missing_rls",
    resourceType: "database_table",
    resourceId: "public.orders",
    description: "Exposed without RLS",
    remediation: "Enable RLS",
    evidence: { table: "orders" },
  };
  const findingB = {
    fingerprint: "storage.public-bucket:avatars",
    title: "Public bucket avatars",
    severity: "high" as const,
    domain: "storage" as const,
    ruleCode: "storage.public_bucket",
    resourceType: "storage_bucket",
    resourceId: "avatars",
    description: "Public bucket",
    remediation: "Make private",
    evidence: { bucket: "avatars" },
  };

  // Scan 1: both new
  const scan1 = reconcileSecurityFindings([], [findingA, findingB], [], t1);
  assert.equal(scan1.newCount, 2);
  assert.equal(scan1.resolvedCount, 0);

  // Scan 2: database domain degraded, storage still present -> findingA must NOT be resolved falsely!
  const scan2 = reconcileSecurityFindings(
    scan1.records.map((r) => ({ ...r, resourceId: r.resourceId })),
    [findingB],
    ["database"],
    t2,
  );
  assert.equal(scan2.resolvedCount, 0);
  assert.equal(scan2.persistedCount, 1);
  const unchangedA = scan2.records.find((r) => r.fingerprint === findingA.fingerprint);
  assert.equal(unchangedA?.transition, "unchanged");
  assert.equal(unchangedA?.state, "open");

  // Scan 3: healthy database scan without findingA -> resolved
  const scan3 = reconcileSecurityFindings(
    scan2.records.map((r) => ({ ...r, resourceId: r.resourceId })),
    [findingB],
    [],
    t3,
  );
  assert.equal(scan3.resolvedCount, 1);
  const resolvedA = scan3.records.find((r) => r.fingerprint === findingA.fingerprint);
  assert.equal(resolvedA?.state, "resolved");
  assert.equal(resolvedA?.resolvedAt?.toISOString(), t3.toISOString());

  // Scan 4: findingA returns -> reintroduced!
  const t4 = new Date("2026-12-14T03:00:00.000Z");
  const scan4 = reconcileSecurityFindings(
    scan3.records.map((r) => ({ ...r, resourceId: r.resourceId })),
    [findingA, findingB],
    [],
    t4,
  );
  assert.equal(scan4.reintroducedCount, 1);
  const reintroducedA = scan4.records.find((r) => r.fingerprint === findingA.fingerprint);
  assert.equal(reintroducedA?.state, "open");
  assert.equal(reintroducedA?.resolvedAt, null);
  assert.equal(reintroducedA?.evidence.reintroduced, true);

  const score = computeSecurityScore([
    { severity: "critical", state: "open", domain: "database", reintroduced: true },
    { severity: "high", state: "resolved", domain: "storage" },
    { severity: "medium", state: "ignored", domain: "authentication" },
  ]);
  assert.equal(score.overallScore, 75);
  assert.equal(score.grade, "B");
  assert.equal(score.reintroducedTotal, 1);
  assert.equal(score.resolvedTotal, 1);
  assert.equal(score.ignoredTotal, 1);
});

test("buildRlsPolicySql validates identifiers, blocks injection, and produces deterministic DDL", async () => {
  const preview = buildRlsPolicySql({
    schema: "public",
    table: "orders",
    operation: "create_policy",
    pattern: "owner_only",
    policyName: "orders_owner_all",
    ownerColumn: "user_id",
  });
  assert.ok(preview.sql.includes('CREATE POLICY "orders_owner_all"'));
  assert.ok(preview.sql.includes('ON "public"."orders"'));
  assert.ok(preview.sql.includes('USING (auth.uid() = "user_id")'));
  assert.equal(preview.requiresConfirmation, true);

  const disablePreview = buildRlsPolicySql({
    schema: "public",
    table: "orders",
    operation: "disable_rls",
  });
  assert.equal(disablePreview.destructive, true);
  assert.equal(disablePreview.riskLevel, "critical");

  assert.throws(
    () =>
      buildRlsPolicySql({
        schema: "public",
        table: "orders; DROP TABLE users;--",
        operation: "enable_rls",
      }),
    RlsSqlValidationError,
  );
  assert.throws(
    () =>
      buildRlsPolicySql({
        schema: "public",
        table: "orders",
        operation: "create_policy",
        policyName: "bad_custom",
        pattern: "custom",
        command: "SELECT",
        usingExpression: "true; DROP TABLE auth.users",
      }),
    RlsSqlValidationError,
  );
  assert.throws(
    () =>
      buildRlsPolicySql({
        schema: "public",
        table: "orders",
        operation: "create_policy",
        policyName: "bad_role",
        pattern: "custom",
        command: "SELECT",
        roles: ["superuser"],
        usingExpression: "auth.uid() = user_id",
      }),
    RlsSqlValidationError,
  );

  // Provider applyRlsMutation translates permission errors and missing DB cleanly
  const noDbProvider = createSupabaseProvider(
    { projectUrl: "https://nodb.supabase.co", serviceRoleKey: "service-role" },
    createMockSupabaseHttp({}),
  );
  await assert.rejects(
    () =>
      noDbProvider.services.security!.applyRlsMutation!({
        schema: "public",
        table: "orders",
        operation: "enable_rls",
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "capability_unsupported",
  );
});

test("security API parsers, RBAC, confirmation challenges, rate limits, and audit scrubbing enforce invariants", async () => {
  const parsedGet = parseSecurityGetRequest(
    "https://foundry.local/api/projects/p1/security?resource=findings&state=open&severity=critical&domain=database",
  );
  assert.equal(parsedGet.resource, "findings");
  assert.equal(parsedGet.state, "open");
  assert.equal(parsedGet.severity, "critical");
  assert.equal(parsedGet.domain, "database");

  assert.throws(
    () => parseSecurityGetRequest("https://foundry.local/api/projects/p1/security?resource=bogus"),
    SecurityRequestValidationError,
  );

  const postReq = new Request("https://foundry.local/api/projects/p1/security", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "apply-rls-mutation",
      confirmationToken: "tok-123",
      mutation: { schema: "public", table: "orders", operation: "disable_rls" },
    }),
  });
  const parsedPost = await parseSecurityPostRequest(postReq);
  assert.equal(parsedPost.operation, "apply-rls-mutation");
  if (parsedPost.operation === "apply-rls-mutation") {
    assert.equal(isDestructiveRlsOperation(parsedPost.mutation.operation), true);
  }

  const scrubbed = scrubSecurityAuditMetadata({
    operation: "apply-rls-mutation",
    confirmationToken: "secret-token",
    serviceRoleKey: "sb_secret",
    schema: "public",
  });
  assert.equal("confirmationToken" in scrubbed, false);
  assert.equal("serviceRoleKey" in scrubbed, false);
  assert.equal(scrubbed.schema, "public");

  const filtered = filterSecurityFindings(
    [
      {
        id: "f1",
        projectId: "p1",
        fingerprint: "fp1",
        severity: "critical",
        state: "open",
        domain: "database",
        ruleCode: "db.missing_rls",
        title: "Missing RLS on public.orders",
        resourceType: "database_table",
        resourceId: "public.orders",
        evidence: {},
        firstSeenAt: "2026-12-14T00:00:00.000Z",
        lastSeenAt: "2026-12-14T00:00:00.000Z",
      },
    ],
    { state: "open", severity: "critical", domain: "database", search: "orders" },
  );
  assert.equal(filtered.length, 1);

  const scope = new MemoryProjectScope({ ws1: ["p1"] });
  const audit = new MemoryAuditLog();
  const limiter = new FixedWindowRateLimiter(2, 60_000);
  const expectedChallenge = createConfirmationChallenge("rls.disable");

  // Viewer cannot manage security policies
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "u1", workspaceId: "ws1", role: "viewer" },
          workspaceId: "ws1",
          projectId: "p1",
          permission: "security.manage",
          action: "security.policy.change",
          resourceType: "security",
          requestId: "req-1",
          execute: async () => "denied",
        },
        scope,
        audit,
      ),
    AuthorizationError,
  );

  // Cross-workspace project access is blocked
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "u1", workspaceId: "ws2", role: "owner" },
          workspaceId: "ws1",
          projectId: "p1",
          permission: "security.read",
          action: "security.overview.read",
          resourceType: "security",
          requestId: "req-2",
          execute: async () => "denied",
        },
        scope,
        audit,
      ),
    ProjectScopeError,
  );

  // Destructive RLS disable requires valid confirmation challenge
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "u1", workspaceId: "ws1", role: "owner" },
          workspaceId: "ws1",
          projectId: "p1",
          permission: "destructive.execute",
          action: "rls.disable",
          expectedConfirmation: expectedChallenge,
          providedConfirmation: { action: "rls.disable", token: "wrong" },
          resourceType: "security",
          requestId: "req-3",
          execute: async () => "denied",
        },
        scope,
        audit,
      ),
    InvalidConfirmationError,
  );

  // Valid authorized calls up to rate limit
  await executeAuthorizedProjectAction(
    {
      principal: { userId: "u1", workspaceId: "ws1", role: "owner" },
      workspaceId: "ws1",
      projectId: "p1",
      permission: "destructive.execute",
      action: "rls.disable",
      expectedConfirmation: expectedChallenge,
      providedConfirmation: expectedChallenge,
      resourceType: "security",
      requestId: "req-4",
      rateLimiter: limiter,
      rateLimitKey: "ws1:u1",
      execute: async () => "ok",
    },
    scope,
    audit,
  );
  await executeAuthorizedProjectAction(
    {
      principal: { userId: "u1", workspaceId: "ws1", role: "owner" },
      workspaceId: "ws1",
      projectId: "p1",
      permission: "security.read",
      action: "security.overview.read",
      resourceType: "security",
      requestId: "req-5",
      rateLimiter: limiter,
      rateLimitKey: "ws1:u1",
      execute: async () => "ok",
    },
    scope,
    audit,
  );
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "u1", workspaceId: "ws1", role: "owner" },
          workspaceId: "ws1",
          projectId: "p1",
          permission: "security.read",
          action: "security.overview.read",
          resourceType: "security",
          requestId: "req-6",
          rateLimiter: limiter,
          rateLimitKey: "ws1:u1",
          execute: async () => "rate-limited",
        },
        scope,
        audit,
      ),
    RateLimitError,
  );
});
