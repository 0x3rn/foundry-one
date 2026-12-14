import { computeErrorSignature, redactLogEntry } from "@foundry/observability";
import {
  ProviderError,
  type FunctionDetailSummary,
  type FunctionsProvider,
  type LogQueryInput,
  type LogQueryResult,
  type LogServiceClass,
  type LogSeverityLevel,
  type LogsProvider,
  type MetricsProvider,
  type NormalizedFunction,
  type NormalizedLog,
  type NormalizedLogEntry,
  type NormalizedMetric,
  type ObservabilityCapabilities,
  type PerformanceSummary,
  type ProviderPage,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

interface CloudFunctionResource {
  readonly name?: string;
  readonly state?: string;
  readonly updateTime?: string;
  readonly buildConfig?: {
    readonly runtime?: string;
    readonly entryPoint?: string;
  };
  readonly serviceConfig?: {
    readonly uri?: string;
  };
}

interface CloudLogEntryResource {
  readonly insertId?: string;
  readonly timestamp?: string;
  readonly severity?: string;
  readonly logName?: string;
  readonly resource?: {
    readonly type?: string;
    readonly labels?: Readonly<Record<string, string>>;
  };
  readonly labels?: Readonly<Record<string, string>>;
  readonly textPayload?: string;
  readonly jsonPayload?: Readonly<Record<string, unknown>>;
  readonly httpRequest?: {
    readonly status?: number;
    readonly latency?: string;
    readonly requestUrl?: string;
  };
  readonly trace?: string;
}

function parseFunctionLocationAndId(fullName: string): {
  readonly id: string;
  readonly shortName: string;
  readonly region?: string;
} {
  const match = /\/locations\/([^/]+)\/functions\/([^/]+)$/.exec(fullName);
  if (match && match[1] && match[2]) {
    return {
      id: fullName,
      region: match[1],
      shortName: match[2],
    };
  }
  const leaf = fullName.split("/").pop() ?? fullName;
  return { id: fullName, shortName: leaf };
}

function mapCloudFunctionStatus(state: string | undefined): NormalizedFunction["status"] {
  switch ((state ?? "").toUpperCase()) {
    case "ACTIVE":
      return "active";
    case "FAILED":
      return "failed";
    case "DEPLOYING":
    case "DELETING":
      return "deploying";
    default:
      return "disabled";
  }
}

function mapCloudSeverity(severity: string | undefined): LogSeverityLevel {
  switch ((severity ?? "").toUpperCase()) {
    case "DEBUG":
      return "debug";
    case "WARNING":
    case "NOTICE":
      return "warn";
    case "ERROR":
      return "error";
    case "CRITICAL":
    case "ALERT":
    case "EMERGENCY":
      return "fatal";
    default:
      return "info";
  }
}

function mapLogService(entry: CloudLogEntryResource): LogServiceClass {
  const type = (entry.resource?.type ?? "").toLowerCase();
  const logName = (entry.logName ?? "").toLowerCase();
  if (
    type.includes("cloud_function") ||
    type.includes("cloud_run") ||
    logName.includes("cloudfunctions")
  ) {
    return "functions";
  }
  if (logName.includes("firestore") || logName.includes("firebase.database")) {
    return "database";
  }
  if (logName.includes("identitytoolkit") || logName.includes("firebaseauth")) {
    return "auth";
  }
  if (type.includes("gcs_bucket") || logName.includes("storage")) {
    return "storage";
  }
  if (entry.httpRequest) {
    return "api";
  }
  return "system";
}

function parseDurationMs(latency: string | undefined): number | undefined {
  if (!latency) return undefined;
  const match = /^([\d.]+)s$/.exec(latency.trim());
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

export class FirebaseFunctionsService implements FunctionsProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private get projectSegment(): string {
    return encodeURIComponent(this.context.credentials.projectId);
  }

  async getObservabilityCapabilities(): Promise<ObservabilityCapabilities> {
    return {
      functionsList: true,
      functionDetails: true,
      functionLogs: true,
      apiLogs: true,
      databaseLogs: true,
      authLogs: true,
      storageLogs: true,
      systemLogs: true,
      errorGrouping: true,
      slowQueries: false,
      databasePerformance: false,
      apiLatency: true,
    };
  }

  async listFunctions(): Promise<readonly NormalizedFunction[]> {
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(
      `https://cloudfunctions.googleapis.com/v2/projects/${this.projectSegment}/locations/-/functions?pageSize=100`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, "list Firebase Cloud Functions", errorText);
    }

    const payload = (await response.json()) as {
      readonly functions?: readonly CloudFunctionResource[];
    };
    return (payload.functions ?? []).map((fn) => {
      const parsed = parseFunctionLocationAndId(fn.name ?? "function");
      return {
        id: parsed.id,
        name: parsed.shortName,
        slug: parsed.shortName,
        status: mapCloudFunctionStatus(fn.state),
        ...(fn.buildConfig?.runtime ? { runtime: fn.buildConfig.runtime } : {}),
        ...(parsed.region ? { region: parsed.region } : {}),
        ...(fn.updateTime ? { updatedAt: fn.updateTime } : {}),
      };
    });
  }

  async getFunctionDetail(functionId: string): Promise<FunctionDetailSummary> {
    const listed = await this.listFunctions();
    const match = listed.find(
      (item) => item.id === functionId || item.name === functionId || item.slug === functionId,
    );
    if (!match) {
      throw new ProviderError(
        "invalid_configuration",
        `Firebase function ${functionId} was not found.`,
        {
          provider: "firebase",
          operation: "read Firebase function detail",
        },
      );
    }

    const logsService = new FirebaseLogsService(this.context);
    const logsResult = await logsService
      .queryLogs({ services: ["functions"], resource: match.name, limit: 20 })
      .catch((): LogQueryResult => ({
        status: "unavailable",
        items: [],
        truncated: false,
        redactedCount: 0,
      }));

    return {
      id: match.id,
      name: match.name,
      ...(match.slug ? { slug: match.slug } : {}),
      status: match.status,
      ...(match.runtime ? { runtime: match.runtime } : {}),
      ...(match.region ? { region: match.region } : {}),
      ...(match.updatedAt ? { updatedAt: match.updatedAt } : {}),
      metricsStatus: "unavailable",
      metricsReason: "Cloud Monitoring time-series aggregation is not attached to this summary.",
      invocations24h: null,
      errorCount24h: null,
      errorRate: null,
      avgLatencyMs: null,
      p95LatencyMs: null,
      deploymentHistory: [
        {
          id: `${match.name}-latest`,
          status: match.status,
          ...(match.updatedAt ? { deployedAt: match.updatedAt } : {}),
        },
      ],
      recentLogs: logsResult.items,
    };
  }
}

export class FirebaseLogsService implements LogsProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  async listLogs(input?: {
    readonly cursor?: string;
    readonly since?: string;
  }): Promise<ProviderPage<NormalizedLog>> {
    const result = await this.queryLogs({
      ...(input?.cursor ? { cursor: input.cursor } : {}),
      ...(input?.since ? { since: input.since } : {}),
      limit: 50,
    });
    return {
      items: result.items.map((entry) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        level: entry.level,
        message: entry.message,
        ...(entry.source ? { source: entry.source } : {}),
      })),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async queryLogs(query: LogQueryInput = {}): Promise<LogQueryResult> {
    const token = await this.context.tokenManager.getAccessToken();
    const filters: string[] = [];
    if (query.since) {
      filters.push(`timestamp >= "${query.since}"`);
    }
    if (query.until) {
      filters.push(`timestamp <= "${query.until}"`);
    }
    if (query.severities && query.severities.length > 0) {
      const mapped = query.severities.map((sev) =>
        sev === "warn" ? "WARNING" : sev === "fatal" ? "CRITICAL" : sev.toUpperCase(),
      );
      filters.push(`severity=(${mapped.join(" OR ")})`);
    }
    if (query.resource) {
      filters.push(`"${query.resource.replace(/"/g, "")}"`);
    }

    const pageSize = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const response = await this.context.client.request(
      "https://logging.googleapis.com/v2/entries:list",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          resourceNames: [`projects/${this.context.credentials.projectId}`],
          pageSize,
          orderBy: "timestamp desc",
          ...(filters.length > 0 ? { filter: filters.join(" AND ") } : {}),
          ...(query.cursor ? { pageToken: query.cursor } : {}),
        }),
      },
    );
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, "query Cloud Logging entries", errorText);
    }

    const payload = (await response.json()) as {
      readonly entries?: readonly CloudLogEntryResource[];
      readonly nextPageToken?: string;
    };

    let redactedCount = 0;
    const rawItems: NormalizedLogEntry[] = [];
    for (const [index, entry] of (payload.entries ?? []).entries()) {
      const severity = mapCloudSeverity(entry.severity);
      const level = severity === "fatal" ? "error" : severity;
      const service = mapLogService(entry);
      const rawMessage =
        entry.textPayload ??
        (typeof entry.jsonPayload?.message === "string"
          ? entry.jsonPayload.message
          : entry.jsonPayload
            ? JSON.stringify(entry.jsonPayload)
            : (entry.logName ?? "Cloud Logging event"));
      const resourceLabel =
        entry.resource?.labels?.function_name ??
        entry.resource?.labels?.service_name ??
        entry.resource?.type;
      const durationMs = parseDurationMs(entry.httpRequest?.latency);

      const candidate: NormalizedLogEntry = {
        id: entry.insertId ?? `gcp-log-${index}`,
        timestamp: entry.timestamp ?? new Date().toISOString(),
        level,
        severity,
        service,
        message: rawMessage,
        ...(entry.logName ? { source: entry.logName } : {}),
        ...(entry.trace ? { requestId: entry.trace.split("/").pop() } : {}),
        ...(resourceLabel ? { resource: resourceLabel } : {}),
        ...(entry.httpRequest?.status ? { statusCode: entry.httpRequest.status } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(entry.jsonPayload ? { metadata: entry.jsonPayload } : {}),
      };

      const sanitized = redactLogEntry(candidate);
      redactedCount += sanitized.redactedCount;
      rawItems.push({
        ...sanitized.entry,
        errorSignature: computeErrorSignature({
          service,
          message: sanitized.entry.message,
          ...(entry.httpRequest?.status ? { statusCode: entry.httpRequest.status } : {}),
        }),
      });
    }

    let items = rawItems;
    if (query.services && query.services.length > 0) {
      items = items.filter((item) => query.services?.includes(item.service));
    }
    if (query.search?.trim()) {
      const needle = query.search.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.message.toLowerCase().includes(needle) ||
          (item.resource ?? "").toLowerCase().includes(needle),
      );
    }

    return {
      status: "available",
      items,
      ...(payload.nextPageToken ? { nextCursor: payload.nextPageToken } : {}),
      truncated: Boolean(payload.nextPageToken),
      redactedCount,
    };
  }
}

export class FirebaseMetricsService implements MetricsProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  async listMetrics(): Promise<readonly NormalizedMetric[]> {
    const token = await this.context.tokenManager.getAccessToken();
    const projectId = encodeURIComponent(this.context.credentials.projectId);
    const response = await this.context.client.request(
      `https://monitoring.googleapis.com/v3/projects/${projectId}/metricDescriptors?pageSize=25`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(
        response.status,
        "list Firebase Cloud Monitoring metrics",
        errorText,
      );
    }

    const payload = (await response.json()) as {
      readonly metricDescriptors?: readonly {
        readonly type?: string;
        readonly unit?: string;
      }[];
    };
    const timestamp = new Date().toISOString();
    return [
      {
        name: "monitoring.descriptors_available",
        value: payload.metricDescriptors?.length ?? 0,
        unit: "count",
        timestamp,
      },
    ];
  }

  async getPerformanceSummary(): Promise<PerformanceSummary> {
    return {
      status: "partial",
      reason:
        "Relational SQL and pg_stat metrics are not applicable to Firebase projects; Cloud Functions and Cloud Logging diagnostics remain active.",
      capturedAt: new Date().toISOString(),
      cacheHitRatio: null,
      activeConnections: null,
      maxConnections: null,
      longRunningTransactions: null,
      blockedLocks: null,
      apiAvgLatencyMs: null,
      functionAvgLatencyMs: null,
      slowQueries: [],
      tableSizes: [],
      unavailableMetrics: [
        "pg_stat_statements",
        "cache_hit_ratio",
        "active_connections",
        "blocked_locks",
      ],
    };
  }
}
