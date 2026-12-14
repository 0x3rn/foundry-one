import type {
  AuthProvider,
  DatabaseExposureEntry,
  NormalizedFinding,
  NormalizedSecurityFindingInput,
  RlsPolicyMutationInput,
  RlsPolicyMutationResult,
  RlsPolicyPreviewResult,
  SecurityCapabilities,
  SecurityDomain,
  SecurityFindingSeverity,
  SecurityProvider,
  SecurityScanReport,
  SecurityTablePolicySummary,
  StorageProvider,
} from "@foundry/providers-core";
import { ProviderError } from "@foundry/providers-core";
import { buildRlsPolicySql, RlsSqlValidationError } from "@foundry/security";
import type { SupabaseCredentials, SupabaseDatabaseClient, SupabaseHttpClient } from "./index";

const SUPABASE_MANAGEMENT_API = "https://api.supabase.com";
const DEFAULT_EXPOSED_SCHEMAS = ["public"];
const EXCLUDED_USER_SCHEMAS = new Set([
  "pg_catalog",
  "information_schema",
  "pg_toast",
  "auth",
  "storage",
  "realtime",
  "supabase_functions",
  "supabase_migrations",
  "extensions",
  "vault",
  "pgbouncer",
  "pgsodium",
  "pgsodium_masks",
  "graphql",
  "graphql_public",
  "net",
  "_realtime",
  "_analytics",
]);

const SENSITIVE_COLUMN_REGEX =
  /(password|pass_hash|password_hash|secret|api_key|private_key|access_token|refresh_token|recovery_code|ssn|tax_id|credit_card|card_number|cvv|pin_hash)/i;

const WRITE_PRIVILEGES = new Set(["INSERT", "UPDATE", "DELETE", "TRUNCATE", "ALL"]);

export interface SupabaseSecurityServiceContext {
  readonly credentials: SupabaseCredentials;
  readonly client: SupabaseHttpClient;
  readonly databaseClient?: SupabaseDatabaseClient;
  readonly storageService: StorageProvider;
  readonly authService: AuthProvider;
  readonly projectReference: string;
}

type RawTableRow = {
  readonly schema_name: string;
  readonly table_name: string;
  readonly rls_enabled: boolean;
  readonly rls_forced: boolean;
};

type RawGrantRow = {
  readonly table_schema: string;
  readonly table_name: string;
  readonly grantee: string;
  readonly privilege_type: string;
};

type RawPolicyRow = {
  readonly schemaname: string;
  readonly tablename: string;
  readonly policyname: string;
  readonly permissive?: string;
  readonly cmd: string;
  readonly roles: unknown;
  readonly qual: string | null;
  readonly with_check: string | null;
};

type RawColumnRow = {
  readonly table_schema: string;
  readonly table_name: string;
  readonly column_name: string;
};

type RawSecurityDefinerFnRow = {
  readonly schema_name: string;
  readonly function_name: string;
  readonly identity_args: string;
  readonly proconfig: readonly string[] | string | null;
  readonly anon_executable?: boolean;
  readonly public_executable?: boolean;
};

function normalizeRoles(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const inner = trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed.slice(1, -1) : trimmed;
    if (!inner) return [];
    return inner
      .split(",")
      .map((item) => item.trim().replace(/^"|"$/g, "").toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function normalizePredicate(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function isAlwaysTruePredicate(value: string | null | undefined): boolean {
  const normalized = normalizePredicate(value);
  return (
    normalized === "true" ||
    normalized === "(true)" ||
    normalized === "1 = 1" ||
    normalized === "(1 = 1)"
  );
}

function highestSeverity(
  current: SecurityFindingSeverity | "safe",
  candidate: SecurityFindingSeverity,
): SecurityFindingSeverity | "safe" {
  const rank: Record<SecurityFindingSeverity | "safe", number> = {
    safe: 0,
    informational: 1,
    low: 2,
    medium: 3,
    high: 4,
    critical: 5,
  };
  return rank[candidate] > rank[current] ? candidate : current;
}

function mapSeverityToLegacyFinding(
  severity: SecurityFindingSeverity,
): NormalizedFinding["severity"] {
  if (severity === "informational") return "low";
  return severity;
}

function hasSearchPathConfig(proconfig: readonly string[] | string | null): boolean {
  if (!proconfig) return false;
  const entries = Array.isArray(proconfig) ? proconfig : [proconfig];
  return entries.some((item) => String(item).toLowerCase().startsWith("search_path="));
}

export class SupabaseSecurityService implements SecurityProvider {
  constructor(private readonly context: SupabaseSecurityServiceContext) {}

  async getSecurityCapabilities(): Promise<SecurityCapabilities> {
    const hasDatabase = Boolean(this.context.databaseClient);
    const storageCaps = this.context.storageService.getStorageCapabilities
      ? await this.context.storageService.getStorageCapabilities()
      : undefined;
    const authCaps = this.context.authService.getAuthCapabilities
      ? await this.context.authService.getAuthCapabilities()
      : undefined;

    return {
      databaseScan: hasDatabase,
      storageScan: Boolean(
        storageCaps?.exposureInspection ?? this.context.storageService.inspectStorageExposure,
      ),
      authScan: Boolean(authCaps?.providerConfig ?? this.context.credentials.managementApiToken),
      functionsScan: false,
      rlsInspect: hasDatabase,
      rlsMutate: hasDatabase,
      exposureMatrix: hasDatabase,
    };
  }

  async listFindings(): Promise<readonly NormalizedFinding[]> {
    const report = await this.runSecurityScan();
    return report.findings.map((finding) => ({
      id: finding.fingerprint,
      title: finding.title,
      severity: mapSeverityToLegacyFinding(finding.severity),
      state: "open",
      description: finding.description,
    }));
  }

  async listTablePolicies(schemaFilter?: string): Promise<readonly DatabaseExposureEntry[]> {
    const { exposureMatrix } = await this.inspectDatabaseSecurity(schemaFilter);
    return exposureMatrix;
  }

  async previewRlsMutation(input: RlsPolicyMutationInput): Promise<RlsPolicyPreviewResult> {
    try {
      return buildRlsPolicySql(input);
    } catch (error) {
      if (error instanceof RlsSqlValidationError) {
        throw new ProviderError("invalid_configuration", error.message, {
          provider: "supabase",
          operation: "preview RLS policy mutation",
          cause: error,
        });
      }
      throw error;
    }
  }

  async applyRlsMutation(input: RlsPolicyMutationInput): Promise<RlsPolicyMutationResult> {
    if (!this.context.databaseClient) {
      throw new ProviderError(
        "capability_unsupported",
        "A PostgreSQL database credential is required to apply RLS policy changes.",
        {
          provider: "supabase",
          operation: "apply RLS policy mutation",
        },
      );
    }

    const preview = await this.previewRlsMutation(input);
    try {
      await this.context.databaseClient.query(preview.sql);
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Supabase PostgreSQL rejected the RLS policy change.";
      const lower = message.toLowerCase();
      if (lower.includes("permission denied") || lower.includes("must be owner")) {
        throw new ProviderError("permission_missing", message, {
          provider: "supabase",
          operation: "apply RLS policy mutation",
          cause: error,
        });
      }
      throw new ProviderError("connection_failed", message, {
        provider: "supabase",
        operation: "apply RLS policy mutation",
        cause: error,
      });
    }

    return {
      applied: true,
      operation: preview.operation,
      schema: preview.schema,
      table: preview.table,
      ...(preview.policyName ? { policyName: preview.policyName } : {}),
      sql: preview.sql,
    };
  }

  async runSecurityScan(): Promise<SecurityScanReport> {
    const scannedAt = new Date().toISOString();
    const capabilities = await this.getSecurityCapabilities();
    const findings: NormalizedSecurityFindingInput[] = [];
    const degradedChecks: string[] = [];
    const degradedDomains = new Set<SecurityDomain>();
    let exposureMatrix: readonly DatabaseExposureEntry[] = [];

    if (this.context.databaseClient) {
      try {
        const dbResult = await this.inspectDatabaseSecurity();
        exposureMatrix = dbResult.exposureMatrix;
        findings.push(...dbResult.findings);
        for (const check of dbResult.degradedChecks) {
          degradedChecks.push(check);
        }
      } catch {
        degradedChecks.push("database_security_scan");
        degradedDomains.add("database");
      }
    } else {
      degradedChecks.push("database_url_missing");
      degradedDomains.add("database");
    }

    if (this.context.storageService.inspectStorageExposure) {
      try {
        const storageExposure = await this.context.storageService.inspectStorageExposure();
        if (storageExposure.status === "unavailable") {
          degradedChecks.push("storage_exposure_unavailable");
          degradedDomains.add("storage");
        } else {
          if (storageExposure.status === "partial") {
            degradedChecks.push("storage_rls_catalog_partial");
          }
          for (const warning of storageExposure.warnings) {
            findings.push({
              fingerprint: `storage.${warning.id}`,
              title: warning.title,
              severity: warning.severity,
              domain: "storage",
              ruleCode: `storage.${warning.category}`,
              resourceType: warning.bucket ? "storage_bucket" : "storage_table",
              resourceId: warning.bucket ?? warning.policyName ?? "storage.objects",
              description: warning.detail,
              remediation: warning.remediation,
              evidence: {
                category: warning.category,
                ...(warning.bucket ? { bucket: warning.bucket } : {}),
                ...(warning.policyName ? { policyName: warning.policyName } : {}),
              },
            });
          }
        }
      } catch {
        degradedChecks.push("storage_exposure_scan");
        degradedDomains.add("storage");
      }
    } else {
      degradedChecks.push("storage_exposure_unsupported");
      degradedDomains.add("storage");
    }

    if (this.context.authService.getAuthConfig) {
      try {
        const authConfig = await this.context.authService.getAuthConfig();
        if (authConfig.status === "unavailable" || authConfig.status === "unsupported") {
          degradedChecks.push("auth_config_unavailable");
          degradedDomains.add("authentication");
        } else {
          for (const issue of authConfig.healthIssues) {
            const severity: SecurityFindingSeverity =
              issue.severity === "critical"
                ? "critical"
                : issue.severity === "warning"
                  ? "medium"
                  : "informational";
            findings.push({
              fingerprint: `auth.${issue.code}`,
              title: issue.title,
              severity,
              domain: "authentication",
              ruleCode: `auth.${issue.code}`,
              resourceType: "auth_config",
              resourceId: this.context.projectReference,
              description: issue.detail,
              remediation:
                "Review Supabase Auth provider and confirmation configuration in project settings.",
              evidence: {
                code: issue.code,
                provider: authConfig.provider,
              },
            });
          }
        }
      } catch {
        degradedChecks.push("auth_config_scan");
        degradedDomains.add("authentication");
      }
    } else {
      degradedDomains.add("authentication");
    }

    const status: SecurityScanReport["status"] =
      degradedDomains.size >= 3
        ? "unavailable"
        : degradedChecks.length > 0
          ? "partial"
          : "available";

    return {
      provider: "supabase",
      status,
      ...(degradedChecks.length > 0
        ? {
            reason: `Some security checks were skipped or partial (${degradedChecks.join(", ")}).`,
          }
        : {}),
      scannedAt,
      capabilities,
      findings,
      exposureMatrix,
      degradedChecks,
      degradedDomains: [...degradedDomains],
    };
  }

  private async resolveExposedSchemas(): Promise<readonly string[]> {
    if (!this.context.credentials.managementApiToken) {
      return DEFAULT_EXPOSED_SCHEMAS;
    }
    try {
      const response = await this.context.client.request(
        `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/postgrest`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${this.context.credentials.managementApiToken}` },
        },
      );
      if (response.status >= 200 && response.status < 300) {
        const body = (await response.json()) as Record<string, unknown>;
        if (typeof body.db_schema === "string" && body.db_schema.trim()) {
          const parsed = body.db_schema
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          if (parsed.length > 0) return parsed;
        }
      }
    } catch {
      // Fall back to default public schema exposure when PostgREST config cannot be read.
    }
    return DEFAULT_EXPOSED_SCHEMAS;
  }

  private async inspectDatabaseSecurity(schemaFilter?: string): Promise<{
    readonly exposureMatrix: readonly DatabaseExposureEntry[];
    readonly findings: readonly NormalizedSecurityFindingInput[];
    readonly degradedChecks: readonly string[];
  }> {
    const db = this.context.databaseClient;
    if (!db) {
      return { exposureMatrix: [], findings: [], degradedChecks: ["database_url_missing"] };
    }

    const exposedSchemas = new Set(await this.resolveExposedSchemas());
    const degradedChecks: string[] = [];

    // Execute all Postgres catalog queries sequentially for single-connection pool safety.
    const tableRows = await db.query<RawTableRow>(
      `SELECT n.nspname AS schema_name,
              c.relname AS table_name,
              c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p')
         AND n.nspname NOT LIKE 'pg_%'
         AND n.nspname <> 'information_schema'
       ORDER BY n.nspname, c.relname`,
    );

    const userTables = tableRows.filter((row) => {
      if (EXCLUDED_USER_SCHEMAS.has(row.schema_name)) return false;
      if (schemaFilter && row.schema_name !== schemaFilter) return false;
      return true;
    });

    let grantRows: readonly RawGrantRow[] = [];
    try {
      grantRows = await db.query<RawGrantRow>(
        `SELECT table_schema, table_name, grantee, privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee IN ('anon', 'authenticated', 'PUBLIC', 'public')
           AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
      );
    } catch {
      degradedChecks.push("table_grants_inspection");
    }

    let policyRows: readonly RawPolicyRow[] = [];
    try {
      policyRows = await db.query<RawPolicyRow>(
        `SELECT schemaname, tablename, policyname, permissive, cmd, roles, qual, with_check
         FROM pg_policies
         WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY schemaname, tablename, policyname`,
      );
    } catch {
      degradedChecks.push("rls_policies_inspection");
    }

    let columnRows: readonly RawColumnRow[] = [];
    try {
      columnRows = await db.query<RawColumnRow>(
        `SELECT table_schema, table_name, column_name
         FROM information_schema.columns
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, table_name, ordinal_position`,
      );
    } catch {
      degradedChecks.push("sensitive_columns_inspection");
    }

    let securityDefinerRows: readonly RawSecurityDefinerFnRow[] = [];
    try {
      securityDefinerRows = await db.query<RawSecurityDefinerFnRow>(
        `SELECT n.nspname AS schema_name,
                p.proname AS function_name,
                pg_get_function_identity_arguments(p.oid) AS identity_args,
                p.proconfig,
                has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_executable,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_executable
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef = true
           AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'extensions', 'vault', 'pgsodium')
         ORDER BY n.nspname, p.proname`,
      );
    } catch {
      degradedChecks.push("security_definer_functions_inspection");
    }

    const grantsByTable = new Map<string, RawGrantRow[]>();
    for (const grant of grantRows) {
      const key = `${grant.table_schema}.${grant.table_name}`;
      const list = grantsByTable.get(key) ?? [];
      list.push(grant);
      grantsByTable.set(key, list);
    }

    const policiesByTable = new Map<string, SecurityTablePolicySummary[]>();
    for (const row of policyRows) {
      const key = `${row.schemaname}.${row.tablename}`;
      const list = policiesByTable.get(key) ?? [];
      list.push({
        name: row.policyname,
        command: row.cmd.toUpperCase(),
        roles: normalizeRoles(row.roles),
        ...(row.qual !== null ? { usingExpression: row.qual } : {}),
        ...(row.with_check !== null ? { checkExpression: row.with_check } : {}),
        permissive: row.permissive ? row.permissive.toUpperCase() !== "RESTRICTIVE" : true,
      });
      policiesByTable.set(key, list);
    }

    const sensitiveColumnsByTable = new Map<string, string[]>();
    for (const col of columnRows) {
      if (!SENSITIVE_COLUMN_REGEX.test(col.column_name)) continue;
      const key = `${col.table_schema}.${col.table_name}`;
      const list = sensitiveColumnsByTable.get(key) ?? [];
      list.push(col.column_name);
      sensitiveColumnsByTable.set(key, list);
    }

    const exposureMatrix: DatabaseExposureEntry[] = [];
    const findings: NormalizedSecurityFindingInput[] = [];

    for (const table of userTables) {
      const tableKey = `${table.schema_name}.${table.table_name}`;
      const apiExposed = exposedSchemas.has(table.schema_name);
      const rlsEnabled = Boolean(table.rls_enabled);
      const rlsForced = Boolean(table.rls_forced);
      const tableGrants = grantsByTable.get(tableKey) ?? [];
      const tablePolicies = policiesByTable.get(tableKey) ?? [];
      const sensitiveColumns = sensitiveColumnsByTable.get(tableKey) ?? [];

      const hasAnonSelectGrant = tableGrants.some(
        (g) =>
          (g.grantee.toLowerCase() === "anon" || g.grantee.toLowerCase() === "public") &&
          (g.privilege_type.toUpperCase() === "SELECT" || g.privilege_type.toUpperCase() === "ALL"),
      );
      const hasAnonWriteGrant = tableGrants.some(
        (g) =>
          (g.grantee.toLowerCase() === "anon" || g.grantee.toLowerCase() === "public") &&
          WRITE_PRIVILEGES.has(g.privilege_type.toUpperCase()),
      );
      const hasAuthSelectGrant = tableGrants.some(
        (g) =>
          (g.grantee.toLowerCase() === "authenticated" || g.grantee.toLowerCase() === "public") &&
          (g.privilege_type.toUpperCase() === "SELECT" || g.privilege_type.toUpperCase() === "ALL"),
      );
      const hasAuthWriteGrant = tableGrants.some(
        (g) =>
          (g.grantee.toLowerCase() === "authenticated" || g.grantee.toLowerCase() === "public") &&
          WRITE_PRIVILEGES.has(g.privilege_type.toUpperCase()),
      );

      // Determine effective exposure combining grants + RLS + policies so safe RLS tables aren't flagged.
      const anonPermissiveSelect = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          (p.roles.includes("anon") || p.roles.includes("public")) &&
          (p.command === "SELECT" || p.command === "ALL"),
      );
      const anonPermissiveWrite = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          (p.roles.includes("anon") || p.roles.includes("public")) &&
          p.command !== "SELECT",
      );
      const authPermissiveSelect = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          (p.roles.includes("authenticated") || p.roles.includes("public")) &&
          (p.command === "SELECT" || p.command === "ALL"),
      );
      const authPermissiveWrite = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          (p.roles.includes("authenticated") || p.roles.includes("public")) &&
          p.command !== "SELECT",
      );

      const anonReadable = rlsEnabled
        ? hasAnonSelectGrant && anonPermissiveSelect
        : hasAnonSelectGrant;
      const anonWritable = rlsEnabled
        ? hasAnonWriteGrant && anonPermissiveWrite
        : hasAnonWriteGrant;
      const authenticatedReadable = rlsEnabled
        ? hasAuthSelectGrant && (authPermissiveSelect || anonPermissiveSelect)
        : hasAuthSelectGrant;
      const authenticatedWritable = rlsEnabled
        ? hasAuthWriteGrant && (authPermissiveWrite || anonPermissiveWrite)
        : hasAuthWriteGrant;

      let riskLevel: DatabaseExposureEntry["riskLevel"] = "safe";

      if (!rlsEnabled) {
        const severity: SecurityFindingSeverity = apiExposed
          ? hasAnonWriteGrant || hasAnonSelectGrant || hasAuthWriteGrant || hasAuthSelectGrant
            ? "critical"
            : "high"
          : hasAnonWriteGrant
            ? "high"
            : "medium";
        riskLevel = highestSeverity(riskLevel, severity);
        findings.push({
          fingerprint: `db.missing_rls:${tableKey}`,
          title: apiExposed
            ? `API-exposed table ${tableKey} has Row-Level Security disabled`
            : `Table ${tableKey} has Row-Level Security disabled`,
          severity,
          domain: "database",
          ruleCode: "db.missing_rls",
          resourceType: "database_table",
          resourceId: tableKey,
          description: apiExposed
            ? `Table ${tableKey} is in an exposed PostgREST schema with RLS disabled, allowing table-level grants to control access without row scoping.`
            : `Table ${tableKey} does not have RLS enabled.`,
          remediation: `Enable Row-Level Security on ${tableKey} and add explicit scoped policies for authenticated users.`,
          evidence: {
            schema: table.schema_name,
            table: table.table_name,
            apiExposed,
            rlsEnabled: false,
            anonReadable,
            anonWritable,
            authenticatedReadable,
            authenticatedWritable,
          },
        });
      } else if (apiExposed && tablePolicies.length === 0) {
        const severity: SecurityFindingSeverity = "informational";
        riskLevel = highestSeverity(riskLevel, severity);
        findings.push({
          fingerprint: `db.rls_no_policies:${tableKey}`,
          title: `API-exposed table ${tableKey} has RLS enabled with no policies`,
          severity,
          domain: "database",
          ruleCode: "db.rls_no_policies",
          resourceType: "database_table",
          resourceId: tableKey,
          description: `RLS is enabled on ${tableKey}, so client roles are denied by default, but no explicit policies exist yet.`,
          remediation: `Add scoped RLS policies on ${tableKey} if client access is intended, or document deny-all intent.`,
          evidence: {
            schema: table.schema_name,
            table: table.table_name,
            apiExposed,
            rlsEnabled: true,
            policyCount: 0,
          },
        });
      }

      if (apiExposed && anonWritable) {
        riskLevel = highestSeverity(riskLevel, "critical");
        findings.push({
          fingerprint: `db.anon_write_exposure:${tableKey}`,
          title: `Anonymous writes permitted on ${tableKey}`,
          severity: "critical",
          domain: "database",
          ruleCode: "db.anon_write_exposure",
          resourceType: "database_table",
          resourceId: tableKey,
          description: `Unauthenticated anon callers can insert, update, or delete rows in ${tableKey}.`,
          remediation: `Revoke anon write grants on ${tableKey} or scope write policies strictly to authenticated owners.`,
          evidence: {
            schema: table.schema_name,
            table: table.table_name,
            rlsEnabled,
            hasAnonWriteGrant,
          },
        });
      }

      for (const policy of tablePolicies) {
        const targetsAnon = policy.roles.includes("anon") || policy.roles.includes("public");
        const isWriteCmd = policy.command !== "SELECT";
        const broadUsing = isAlwaysTruePredicate(policy.usingExpression);
        const broadCheck = isAlwaysTruePredicate(policy.checkExpression);
        const emptyWritePredicate =
          isWriteCmd && !policy.usingExpression && !policy.checkExpression;

        if (policy.permissive !== false && (broadUsing || broadCheck || emptyWritePredicate)) {
          let severity: SecurityFindingSeverity = "low";
          if (targetsAnon && isWriteCmd) {
            severity = "critical";
          } else if (isWriteCmd) {
            severity = "high";
          } else if (targetsAnon) {
            severity = "medium";
          }

          if (severity === "critical" || severity === "high" || severity === "medium") {
            riskLevel = highestSeverity(riskLevel, severity);
            findings.push({
              fingerprint: `db.permissive_policy:${tableKey}.${policy.name}`,
              title: `Overly broad ${policy.command} policy "${policy.name}" on ${tableKey}`,
              severity,
              domain: "database",
              ruleCode: "db.permissive_policy",
              resourceType: "rls_policy",
              resourceId: `${tableKey}.${policy.name}`,
              description: `Policy "${policy.name}" grants ${policy.command} to ${policy.roles.join(", ") || "public"} with an unrestricted true predicate.`,
              remediation: `Restrict "${policy.name}" with an ownership or tenant predicate such as auth.uid() = user_id.`,
              evidence: {
                schema: table.schema_name,
                table: table.table_name,
                policyName: policy.name,
                command: policy.command,
                roles: policy.roles,
                usingExpression: policy.usingExpression ?? null,
                checkExpression: policy.checkExpression ?? null,
              },
            });
          }
        }
      }

      const broadAnonSelectPolicy = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          (p.roles.includes("anon") || p.roles.includes("public")) &&
          (p.command === "SELECT" || p.command === "ALL") &&
          isAlwaysTruePredicate(p.usingExpression),
      );
      const broadAuthSelectPolicy = tablePolicies.some(
        (p) =>
          p.permissive !== false &&
          p.roles.includes("authenticated") &&
          (p.command === "SELECT" || p.command === "ALL") &&
          isAlwaysTruePredicate(p.usingExpression),
      );

      if (
        apiExposed &&
        sensitiveColumns.length > 0 &&
        (!rlsEnabled || broadAnonSelectPolicy || broadAuthSelectPolicy)
      ) {
        const severity: SecurityFindingSeverity =
          !rlsEnabled || broadAnonSelectPolicy ? "critical" : "high";
        riskLevel = highestSeverity(riskLevel, severity);
        findings.push({
          fingerprint: `db.sensitive_exposed_columns:${tableKey}`,
          title: `Sensitive columns exposed on ${tableKey}`,
          severity,
          domain: "database",
          ruleCode: "db.sensitive_exposed_columns",
          resourceType: "database_table",
          resourceId: tableKey,
          description: `API-exposed table ${tableKey} contains sensitive column(s) (${sensitiveColumns.join(", ")}) without restrictive row-level access controls.`,
          remediation: `Enable strict owner-scoped RLS, move secrets out of API-exposed schemas, or use column-level views excluding sensitive fields.`,
          evidence: {
            schema: table.schema_name,
            table: table.table_name,
            sensitiveColumns,
            rlsEnabled,
            broadAnonSelectPolicy,
            broadAuthSelectPolicy,
          },
        });
      }

      exposureMatrix.push({
        schema: table.schema_name,
        table: table.table_name,
        apiExposed,
        rlsEnabled,
        rlsForced,
        policyCount: tablePolicies.length,
        anonReadable,
        anonWritable,
        authenticatedReadable,
        authenticatedWritable,
        sensitiveColumns,
        riskLevel,
        policies: tablePolicies,
      });
    }

    for (const fn of securityDefinerRows) {
      const fnId = `${fn.schema_name}.${fn.function_name}(${fn.identity_args})`;
      const missingSearchPath = !hasSearchPathConfig(fn.proconfig);
      const callableByAnon = Boolean(fn.anon_executable || fn.public_executable);

      if (missingSearchPath || callableByAnon) {
        const severity: SecurityFindingSeverity =
          missingSearchPath && callableByAnon ? "high" : "medium";
        findings.push({
          fingerprint: `db.security_definer:${fn.schema_name}.${fn.function_name}`,
          title: `Risky SECURITY DEFINER function ${fn.schema_name}.${fn.function_name}`,
          severity,
          domain: "database",
          ruleCode: "db.security_definer",
          resourceType: "database_function",
          resourceId: fnId,
          description: [
            missingSearchPath
              ? "Function runs as SECURITY DEFINER without a fixed search_path."
              : null,
            callableByAnon ? "Function is executable by anon or public roles." : null,
          ]
            .filter(Boolean)
            .join(" "),
          remediation: `Set "SET search_path = public, pg_temp" on ${fn.schema_name}.${fn.function_name} and revoke EXECUTE from anon/public unless required.`,
          evidence: {
            schema: fn.schema_name,
            functionName: fn.function_name,
            identityArgs: fn.identity_args,
            missingSearchPath,
            callableByAnon,
          },
        });
      }
    }

    return { exposureMatrix, findings, degradedChecks };
  }
}
