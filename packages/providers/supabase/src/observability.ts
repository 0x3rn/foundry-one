import { URL } from "node:url";
import {
  computeErrorSignature,
  redactLogEntry,
  redactSqlQueryPreview,
} from "@foundry/observability";
import type {
  FunctionDeploymentEntry,
  FunctionDetailSummary,
  FunctionsProvider,
  LogQueryInput,
  LogQueryResult,
  LogServiceClass,
  LogSeverityLevel,
  LogsProvider,
  MetricsProvider,
  NormalizedFunction,
  NormalizedLog,
  NormalizedLogEntry,
  NormalizedMetric,
  ObservabilityCapabilities,
  PerformanceSummary,
  ProviderPage,
  SlowQueryEntry,
  TablePerformanceEntry,
} from "@foundry/providers-core";
import { ProviderError } from "@foundry/providers-core";
import type { SupabaseCredentials, SupabaseDatabaseClient, SupabaseHttpClient } from "./index";

const SUPABASE_MANAGEMENT_API = "https://api.supabase.com";
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 200;

export interface SupabaseObservabilityContext {
  readonly credentials: SupabaseCredentials;
  readonly client: SupabaseHttpClient;
  readonly databaseClient?: SupabaseDatabaseClient;
  readonly projectReference: string;
}

type PgCacheStatRow = {
  readonly blks_hit: string | number | null;
  readonly blks_read: string | number | null;
};

type PgConnectionSummaryRow = {
  readonly active_connections: string | number;
  readonly max_connections: string | number;
  readonly long_running_transactions: string | number;
};

type PgBlockedLocksRow = {
  readonly blocked_locks: string | number;
};

type PgTablePerfRow = {
  readonly schema_name: string;
  readonly table_name: string;
  readonly total_bytes: string | number;
  readonly index_bytes: string | number;
  readonly seq_scan: string | number;
  readonly idx_scan: string | number;
};

type PgSlowQueryRow = {
  readonly queryid?: string | number | null;
  readonly query: string;
  readonly calls: string | number;
  readonly mean_exec_time: string | number;
  readonly max_exec_time: string | number;
  readonly total_exec_time: string | number;
  readonly rows: string | number;
};

function managementHeaders(credentials: SupabaseCredentials): Readonly<Record<string, string>> {
  return credentials.managementApiToken
    ? { Authorization: `Bearer ${credentials.managementApiToken}` }
    : {};
}

function asRecords(value: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
    );
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.result)) {
      return asRecords(obj.result);
    }
    if (Array.isArray(obj.data)) {
      return asRecords(obj.data);
    }
  }
  return [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Supabase analytics timestamps may be epoch milliseconds or microseconds
    const ms = value > 1e14 ? Math.floor(value / 1000) : value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function mapFunctionStatus(raw: unknown): NormalizedFunction["status"] {
  const normalized = String(raw ?? "active").toUpperCase();
  if (normalized === "ACTIVE" || normalized === "DEPLOYED") return "active";
  if (normalized === "DEPLOYING" || normalized === "PENDING") return "deploying";
  if (normalized === "FAILED" || normalized === "ERROR") return "failed";
  if (normalized === "REMOVED" || normalized === "INACTIVE" || normalized === "DISABLED") {
    return "disabled";
  }
  return "active";
}

function normalizeFunctionRecord(raw: Record<string, unknown>): NormalizedFunction {
  const id = asString(raw.id) ?? asString(raw.slug) ?? asString(raw.name) ?? "unknown-function";
  const slug = asString(raw.slug) ?? asString(raw.name);
  const name = asString(raw.name) ?? slug ?? id;
  const updatedAt = asIsoTimestamp(raw.updated_at);
  const createdAt = asIsoTimestamp(raw.created_at);
  const version = asNumber(raw.version);

  return {
    id,
    name,
    ...(slug ? { slug } : {}),
    status: mapFunctionStatus(raw.status),
    runtime: asString(raw.runtime) ?? "deno",
    ...(asString(raw.region) ? { region: asString(raw.region) } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(typeof raw.verify_jwt === "boolean" ? { verifyJwt: raw.verify_jwt } : {}),
    ...(asString(raw.entrypoint_path) ? { entrypointPath: asString(raw.entrypoint_path) } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function mapServiceFromRawLog(raw: Record<string, unknown>): LogServiceClass {
  const metadata =
    raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? (raw.metadata as Record<string, unknown>)
      : undefined;
  const sourceText = [
    asString(raw.service),
    asString(raw.source),
    asString(metadata?.service),
    asString(raw.event_message),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (sourceText.includes("function") || sourceText.includes("edge")) return "functions";
  if (
    sourceText.includes("postgres") ||
    sourceText.includes("db") ||
    sourceText.includes("database")
  ) {
    return "database";
  }
  if (sourceText.includes("auth") || sourceText.includes("gotrue")) return "auth";
  if (sourceText.includes("storage")) return "storage";
  if (sourceText.includes("system") || sourceText.includes("cron")) return "system";
  return "api";
}

function mapSeverityFromRawLog(
  raw: Record<string, unknown>,
  statusCode?: number,
): LogSeverityLevel {
  const rawLevel = String(raw.severity ?? raw.level ?? "").toLowerCase();
  if (rawLevel === "fatal" || rawLevel === "critical" || rawLevel === "emerg") return "fatal";
  if (
    rawLevel === "error" ||
    rawLevel === "err" ||
    (statusCode !== undefined && statusCode >= 500)
  ) {
    return "error";
  }
  if (
    rawLevel === "warn" ||
    rawLevel === "warning" ||
    (statusCode !== undefined && statusCode >= 400)
  ) {
    return "warn";
  }
  if (rawLevel === "debug" || rawLevel === "trace") return "debug";
  return "info";
}

function toLegacyLevel(severity: LogSeverityLevel): NormalizedLog["level"] {
  if (severity === "fatal") return "error";
  return severity;
}

function normalizeRawLogRecord(
  raw: Record<string, unknown>,
  index: number,
  forcedService?: LogServiceClass,
): { readonly entry: NormalizedLogEntry; readonly redactedCount: number } {
  const metadata =
    raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? (raw.metadata as Record<string, unknown>)
      : undefined;

  const statusCode = asNumber(raw.status_code) ?? asNumber(metadata?.status_code);
  const durationMs =
    asNumber(raw.execution_time_ms) ??
    asNumber(raw.duration_ms) ??
    asNumber(metadata?.execution_time_ms);
  const service = forcedService ?? mapServiceFromRawLog(raw);
  const severity = mapSeverityFromRawLog(raw, statusCode);
  const timestamp = asIsoTimestamp(raw.timestamp) ?? new Date().toISOString();
  const message =
    asString(raw.event_message) ??
    asString(raw.message) ??
    asString(raw.msg) ??
    "Provider log event";
  const requestId = asString(raw.request_id) ?? asString(metadata?.request_id);
  const userId = asString(raw.user_id) ?? asString(metadata?.user_id);
  const resource =
    asString(raw.function_id) ??
    asString(raw.path) ??
    asString(metadata?.function_id) ??
    asString(metadata?.path);

  const prelim: NormalizedLogEntry = {
    id: asString(raw.id) ?? `${service}:${timestamp}:${index}`,
    timestamp,
    level: toLegacyLevel(severity),
    severity,
    service,
    message,
    source: asString(raw.source) ?? `supabase.${service}`,
    ...(requestId ? { requestId } : {}),
    ...(userId ? { userId } : {}),
    ...(resource ? { resource } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(metadata ? { metadata } : {}),
  };

  const scrubbed = redactLogEntry(prelim);
  if (severity === "error" || severity === "fatal") {
    return {
      entry: {
        ...scrubbed.entry,
        errorSignature: computeErrorSignature({
          service: scrubbed.entry.service,
          message: scrubbed.entry.message,
          statusCode: scrubbed.entry.statusCode,
        }),
      },
      redactedCount: scrubbed.redactedCount,
    };
  }

  return scrubbed;
}

function buildAnalyticsTableForServices(services?: readonly LogServiceClass[]): string {
  if (!services || services.length === 0 || services.length > 1) {
    return "edge_logs";
  }
  const single = services[0];
  if (single === "functions") return "function_edge_logs";
  if (single === "database") return "postgres_logs";
  if (single === "auth") return "auth_logs";
  if (single === "storage") return "storage_logs";
  return "edge_logs";
}

export class SupabaseFunctionsService implements FunctionsProvider {
  constructor(private readonly context: SupabaseObservabilityContext) {}

  async getObservabilityCapabilities(): Promise<ObservabilityCapabilities> {
    const hasManagement = Boolean(this.context.credentials.managementApiToken);
    const hasDb = Boolean(this.context.databaseClient);
    return {
      functionsList: hasManagement,
      functionDetails: hasManagement,
      functionLogs: hasManagement,
      apiLogs: hasManagement,
      databaseLogs: hasManagement,
      authLogs: hasManagement,
      storageLogs: hasManagement,
      systemLogs: hasManagement,
      errorGrouping: hasManagement,
      slowQueries: hasDb,
      databasePerformance: hasDb,
      apiLatency: hasManagement,
    };
  }

  async listFunctions(): Promise<readonly NormalizedFunction[]> {
    if (!this.context.credentials.managementApiToken) {
      throw new ProviderError(
        "capability_unsupported",
        "A Supabase Management API token is required to list Edge Functions.",
        { provider: "supabase", operation: "list Edge Functions" },
      );
    }

    const response = await this.context.client.request(
      `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/functions`,
      {
        method: "GET",
        headers: managementHeaders(this.context.credentials),
      },
    );

    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(
        "permission_missing",
        "Supabase Management API token does not allow reading Edge Functions.",
        { provider: "supabase", operation: "list Edge Functions" },
      );
    }
    if (response.status >= 400) {
      throw new ProviderError(
        "provider_unavailable",
        "Supabase Edge Functions endpoint is temporarily unavailable.",
        { provider: "supabase", operation: "list Edge Functions", retryable: true },
      );
    }

    const body = await response.json();
    return asRecords(body).map(normalizeFunctionRecord);
  }

  async getFunctionDetail(functionId: string): Promise<FunctionDetailSummary> {
    if (!this.context.credentials.managementApiToken) {
      throw new ProviderError(
        "capability_unsupported",
        "A Supabase Management API token is required to inspect Edge Function details.",
        { provider: "supabase", operation: "inspect Edge Function" },
      );
    }

    const list = await this.listFunctions();
    const match = list.find(
      (fn) => fn.id === functionId || fn.slug === functionId || fn.name === functionId,
    );
    if (!match) {
      throw new ProviderError(
        "invalid_configuration",
        `Edge Function "${functionId}" was not found on this project.`,
        { provider: "supabase", operation: "inspect Edge Function" },
      );
    }

    const deploymentHistory: FunctionDeploymentEntry[] =
      match.version !== undefined
        ? [
            {
              id: `${match.id}-v${match.version}`,
              version: match.version,
              status: match.status,
              ...(match.updatedAt ? { deployedAt: match.updatedAt } : {}),
              ...(match.entrypointPath ? { entrypointPath: match.entrypointPath } : {}),
            },
          ]
        : [];

    const logsService = new SupabaseLogsService(this.context);
    const logsResult = await logsService.queryLogs({
      services: ["functions"],
      resource: match.slug ?? match.name,
      limit: 25,
    });

    const recentLogs = logsResult.items;
    if (logsResult.status === "unavailable" || recentLogs.length === 0) {
      return {
        ...match,
        metricsStatus: logsResult.status === "unavailable" ? "unavailable" : "partial",
        metricsReason:
          logsResult.reason ??
          "No function invocation logs returned in the current analytics window.",
        invocations24h: null,
        errorCount24h: null,
        errorRate: null,
        avgLatencyMs: null,
        p95LatencyMs: null,
        deploymentHistory,
        recentLogs,
      };
    }

    const invocations24h = recentLogs.length;
    const errorCount24h = recentLogs.filter(
      (entry) => entry.severity === "error" || entry.severity === "fatal",
    ).length;
    const durations = recentLogs
      .map((entry) => entry.durationMs)
      .filter((value): value is number => typeof value === "number")
      .sort((a, b) => a - b);

    const avgLatencyMs =
      durations.length > 0
        ? Math.round((durations.reduce((sum, v) => sum + v, 0) / durations.length) * 100) / 100
        : null;
    const p95LatencyMs =
      durations.length > 0
        ? (durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] ?? null)
        : null;

    return {
      ...match,
      metricsStatus: durations.length > 0 ? "available" : "partial",
      invocations24h,
      errorCount24h,
      errorRate:
        invocations24h > 0 ? Math.round((errorCount24h / invocations24h) * 10000) / 100 : 0,
      avgLatencyMs,
      p95LatencyMs,
      deploymentHistory,
      recentLogs,
    };
  }
}

export class SupabaseLogsService implements LogsProvider {
  constructor(private readonly context: SupabaseObservabilityContext) {}

  async listLogs(input?: {
    readonly cursor?: string;
    readonly since?: string;
  }): Promise<ProviderPage<NormalizedLog>> {
    const result = await this.queryLogs({
      ...(input?.cursor ? { cursor: input.cursor } : {}),
      ...(input?.since ? { since: input.since } : {}),
      limit: DEFAULT_LOG_LIMIT,
    });
    return {
      items: result.items.map((item) => ({
        id: item.id,
        timestamp: item.timestamp,
        level: item.level,
        message: item.message,
        ...(item.source ? { source: item.source } : {}),
      })),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async queryLogs(query?: LogQueryInput): Promise<LogQueryResult> {
    if (!this.context.credentials.managementApiToken) {
      return {
        status: "unavailable",
        reason:
          "Connect a Supabase Management API token to inspect project API, Edge Function, Auth, Storage, and Postgres logs.",
        items: [],
        truncated: false,
        redactedCount: 0,
      };
    }

    const limit = Math.max(
      1,
      Math.min(MAX_LOG_LIMIT, Math.trunc(query?.limit ?? DEFAULT_LOG_LIMIT)),
    );
    const offset = query?.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
    const now = new Date();
    const untilIso = query?.until ?? now.toISOString();
    const sinceIso = query?.since ?? new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const tableName = buildAnalyticsTableForServices(query?.services);
    const forcedService =
      query?.services && query.services.length === 1 ? query.services[0] : undefined;

    const sql = `select id, timestamp, event_message, metadata from ${tableName} order by timestamp desc limit ${limit + 1} offset ${offset}`;
    const url = new URL(
      `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/analytics/endpoints/logs.all`,
    );
    url.searchParams.set("sql", sql);
    url.searchParams.set("iso_timestamp_start", sinceIso);
    url.searchParams.set("iso_timestamp_end", untilIso);

    let response;
    try {
      response = await this.context.client.request(url.toString(), {
        method: "GET",
        headers: managementHeaders(this.context.credentials),
      });
    } catch {
      return {
        status: "unavailable",
        reason: "Supabase Management Analytics logs endpoint is unreachable.",
        items: [],
        truncated: false,
        redactedCount: 0,
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        status: "unavailable",
        reason: "Management API token lacks analytics log read permissions.",
        items: [],
        truncated: false,
        redactedCount: 0,
      };
    }

    if (response.status >= 400) {
      return {
        status: "unavailable",
        reason: `Supabase logs query returned HTTP ${response.status}.`,
        items: [],
        truncated: false,
        redactedCount: 0,
      };
    }

    const rawRecords = asRecords(await response.json());
    const hasMore = rawRecords.length > limit;
    const sliced = hasMore ? rawRecords.slice(0, limit) : rawRecords;

    let redactedCount = 0;
    let items: NormalizedLogEntry[] = sliced.map((row, idx) => {
      const normalized = normalizeRawLogRecord(row, offset + idx, forcedService);
      redactedCount += normalized.redactedCount;
      return normalized.entry;
    });

    if (query?.services && query.services.length > 0) {
      const allowedServices = new Set(query.services);
      items = items.filter((entry) => allowedServices.has(entry.service));
    }
    if (query?.severities && query.severities.length > 0) {
      const allowedSeverities = new Set(query.severities);
      items = items.filter((entry) => allowedSeverities.has(entry.severity));
    }
    if (query?.requestId) {
      const reqFilter = query.requestId.trim().toLowerCase();
      items = items.filter((entry) => entry.requestId?.toLowerCase().includes(reqFilter));
    }
    if (query?.userId) {
      const userFilter = query.userId.trim().toLowerCase();
      items = items.filter((entry) => entry.userId?.toLowerCase().includes(userFilter));
    }
    if (query?.resource) {
      const resFilter = query.resource.trim().toLowerCase();
      items = items.filter(
        (entry) =>
          entry.resource?.toLowerCase().includes(resFilter) ||
          entry.message.toLowerCase().includes(resFilter),
      );
    }
    if (query?.search) {
      const searchLower = query.search.trim().toLowerCase();
      items = items.filter(
        (entry) =>
          entry.message.toLowerCase().includes(searchLower) ||
          (entry.resource?.toLowerCase().includes(searchLower) ?? false) ||
          (entry.requestId?.toLowerCase().includes(searchLower) ?? false),
      );
    }

    return {
      status: "available",
      items,
      ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
      truncated: hasMore,
      redactedCount,
    };
  }
}

export class SupabaseMetricsService implements MetricsProvider {
  constructor(private readonly context: SupabaseObservabilityContext) {}

  async listMetrics(): Promise<readonly NormalizedMetric[]> {
    const perf = await this.getPerformanceSummary();
    const metrics: NormalizedMetric[] = [];
    if (perf.cacheHitRatio !== null) {
      metrics.push({
        name: "performance.cache_hit_ratio",
        value: perf.cacheHitRatio,
        unit: "ratio",
        timestamp: perf.capturedAt,
      });
    }
    if (perf.activeConnections !== null) {
      metrics.push({
        name: "performance.active_connections",
        value: perf.activeConnections,
        unit: "connections",
        timestamp: perf.capturedAt,
      });
    }
    if (perf.longRunningTransactions !== null) {
      metrics.push({
        name: "performance.long_transactions",
        value: perf.longRunningTransactions,
        unit: "transactions",
        timestamp: perf.capturedAt,
      });
    }
    if (perf.blockedLocks !== null) {
      metrics.push({
        name: "performance.blocked_locks",
        value: perf.blockedLocks,
        unit: "locks",
        timestamp: perf.capturedAt,
      });
    }
    return metrics;
  }

  async getPerformanceSummary(): Promise<PerformanceSummary> {
    const capturedAt = new Date().toISOString();
    const unavailableMetrics: string[] = [];

    let cacheHitRatio: number | null = null;
    let activeConnections: number | null = null;
    let maxConnections: number | null = null;
    let longRunningTransactions: number | null = null;
    let blockedLocks: number | null = null;
    let slowQueries: SlowQueryEntry[] = [];
    let tableSizes: TablePerformanceEntry[] = [];

    const db = this.context.databaseClient;
    if (!db) {
      unavailableMetrics.push(
        "cache_hit_ratio",
        "active_connections",
        "max_connections",
        "long_running_transactions",
        "blocked_locks",
        "slow_queries",
        "table_sizes",
      );
    } else {
      // Execute Postgres telemetry queries sequentially on single-connection pool.
      try {
        const cacheRows = await db.query<PgCacheStatRow>(
          `SELECT COALESCE(SUM(blks_hit), 0)::bigint AS blks_hit,
                  COALESCE(SUM(blks_read), 0)::bigint AS blks_read
           FROM pg_stat_database
           WHERE datname = current_database()`,
        );
        const hit = asNumber(cacheRows[0]?.blks_hit) ?? 0;
        const read = asNumber(cacheRows[0]?.blks_read) ?? 0;
        if (hit + read > 0) {
          cacheHitRatio = Math.round((hit / (hit + read)) * 10000) / 100;
        } else {
          unavailableMetrics.push("cache_hit_ratio");
        }
      } catch {
        unavailableMetrics.push("cache_hit_ratio");
      }

      try {
        const connRows = await db.query<PgConnectionSummaryRow>(
          `SELECT (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS active_connections,
                  current_setting('max_connections')::int AS max_connections,
                  (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND xact_start < NOW() - INTERVAL '5 seconds') AS long_running_transactions`,
        );
        activeConnections = asNumber(connRows[0]?.active_connections) ?? null;
        maxConnections = asNumber(connRows[0]?.max_connections) ?? null;
        longRunningTransactions = asNumber(connRows[0]?.long_running_transactions) ?? null;
      } catch {
        unavailableMetrics.push(
          "active_connections",
          "max_connections",
          "long_running_transactions",
        );
      }

      try {
        const lockRows = await db.query<PgBlockedLocksRow>(
          `SELECT COUNT(*)::int AS blocked_locks FROM pg_locks WHERE NOT granted`,
        );
        blockedLocks = asNumber(lockRows[0]?.blocked_locks) ?? 0;
      } catch {
        unavailableMetrics.push("blocked_locks");
      }

      try {
        const tableRows = await db.query<PgTablePerfRow>(
          `SELECT schemaname AS schema_name,
                  relname AS table_name,
                  pg_total_relation_size(relid)::bigint AS total_bytes,
                  pg_indexes_size(relid)::bigint AS index_bytes,
                  COALESCE(seq_scan, 0)::bigint AS seq_scan,
                  COALESCE(idx_scan, 0)::bigint AS idx_scan
           FROM pg_stat_user_tables
           ORDER BY pg_total_relation_size(relid) DESC
           LIMIT 15`,
        );
        tableSizes = tableRows.map((row) => {
          const seqScan = asNumber(row.seq_scan) ?? 0;
          const idxScan = asNumber(row.idx_scan) ?? 0;
          const totalScans = seqScan + idxScan;
          return {
            schema: row.schema_name,
            table: row.table_name,
            totalBytes: asNumber(row.total_bytes) ?? 0,
            indexBytes: asNumber(row.index_bytes) ?? 0,
            indexUsageRatio:
              totalScans > 0 ? Math.round((idxScan / totalScans) * 10000) / 100 : null,
            seqScan,
            idxScan,
          };
        });
      } catch {
        unavailableMetrics.push("table_sizes");
      }

      try {
        const slowRows = await db.query<PgSlowQueryRow>(
          `SELECT queryid::text AS queryid,
                  query,
                  calls::bigint AS calls,
                  mean_exec_time,
                  max_exec_time,
                  total_exec_time,
                  rows::bigint AS rows
           FROM pg_stat_statements
           WHERE query NOT ILIKE '%pg_stat_statements%'
           ORDER BY mean_exec_time DESC
           LIMIT 10`,
        );
        slowQueries = slowRows.map((row, idx) => ({
          queryFingerprint: asString(String(row.queryid ?? "")) ?? `stmt_${idx}`,
          queryPreview: redactSqlQueryPreview(row.query),
          calls: asNumber(row.calls) ?? 0,
          meanTimeMs: Math.round((asNumber(row.mean_exec_time) ?? 0) * 100) / 100,
          maxTimeMs: Math.round((asNumber(row.max_exec_time) ?? 0) * 100) / 100,
          totalTimeMs: Math.round((asNumber(row.total_exec_time) ?? 0) * 100) / 100,
          rows: asNumber(row.rows) ?? 0,
        }));
      } catch {
        unavailableMetrics.push("slow_queries");
      }
    }

    let apiAvgLatencyMs: number | null = null;
    let functionAvgLatencyMs: number | null = null;

    if (!this.context.credentials.managementApiToken) {
      unavailableMetrics.push("api_latency", "function_latency");
    } else {
      const logsService = new SupabaseLogsService(this.context);
      const apiLogs = await logsService.queryLogs({ services: ["api"], limit: 50 });
      const apiDurations = apiLogs.items
        .map((item) => item.durationMs)
        .filter((v): v is number => typeof v === "number");
      if (apiDurations.length > 0) {
        apiAvgLatencyMs =
          Math.round((apiDurations.reduce((a, b) => a + b, 0) / apiDurations.length) * 100) / 100;
      } else {
        unavailableMetrics.push("api_latency");
      }

      const fnLogs = await logsService.queryLogs({ services: ["functions"], limit: 50 });
      const fnDurations = fnLogs.items
        .map((item) => item.durationMs)
        .filter((v): v is number => typeof v === "number");
      if (fnDurations.length > 0) {
        functionAvgLatencyMs =
          Math.round((fnDurations.reduce((a, b) => a + b, 0) / fnDurations.length) * 100) / 100;
      } else {
        unavailableMetrics.push("function_latency");
      }
    }

    const allUnavailable =
      cacheHitRatio === null &&
      activeConnections === null &&
      tableSizes.length === 0 &&
      slowQueries.length === 0 &&
      apiAvgLatencyMs === null &&
      functionAvgLatencyMs === null;

    return {
      status: allUnavailable
        ? "unavailable"
        : unavailableMetrics.length > 0
          ? "partial"
          : "available",
      ...(unavailableMetrics.length > 0
        ? {
            reason: `Unavailable telemetry: ${unavailableMetrics.join(", ")}.`,
          }
        : {}),
      capturedAt,
      cacheHitRatio,
      activeConnections,
      maxConnections,
      longRunningTransactions,
      blockedLocks,
      apiAvgLatencyMs,
      functionAvgLatencyMs,
      slowQueries,
      tableSizes,
      unavailableMetrics,
    };
  }
}
