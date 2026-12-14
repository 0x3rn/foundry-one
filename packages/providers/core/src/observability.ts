export type LogServiceClass = "api" | "database" | "auth" | "storage" | "functions" | "system";

export type LogSeverityLevel = "debug" | "info" | "warn" | "error" | "fatal";

export interface ObservabilityCapabilities {
  readonly functionsList: boolean;
  readonly functionDetails: boolean;
  readonly functionLogs: boolean;
  readonly apiLogs: boolean;
  readonly databaseLogs: boolean;
  readonly authLogs: boolean;
  readonly storageLogs: boolean;
  readonly systemLogs: boolean;
  readonly errorGrouping: boolean;
  readonly slowQueries: boolean;
  readonly databasePerformance: boolean;
  readonly apiLatency: boolean;
}

export interface FunctionDeploymentEntry {
  readonly id: string;
  readonly version?: number;
  readonly status: "active" | "failed" | "deploying" | "disabled";
  readonly deployedAt?: string;
  readonly entrypointPath?: string;
}

export interface FunctionDetailSummary {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly status: "active" | "failed" | "deploying" | "disabled";
  readonly runtime?: string;
  readonly region?: string;
  readonly version?: number;
  readonly verifyJwt?: boolean;
  readonly entrypointPath?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly metricsStatus: "available" | "partial" | "unavailable";
  readonly metricsReason?: string;
  readonly invocations24h: number | null;
  readonly errorCount24h: number | null;
  readonly errorRate: number | null;
  readonly avgLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly deploymentHistory: readonly FunctionDeploymentEntry[];
  readonly recentLogs: readonly NormalizedLogEntry[];
}

export interface NormalizedLogEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly level: "debug" | "info" | "warn" | "error";
  readonly severity: LogSeverityLevel;
  readonly service: LogServiceClass;
  readonly message: string;
  readonly source?: string;
  readonly requestId?: string;
  readonly userId?: string;
  readonly resource?: string;
  readonly statusCode?: number;
  readonly durationMs?: number;
  readonly errorSignature?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LogQueryInput {
  readonly services?: readonly LogServiceClass[];
  readonly severities?: readonly LogSeverityLevel[];
  readonly search?: string;
  readonly since?: string;
  readonly until?: string;
  readonly requestId?: string;
  readonly userId?: string;
  readonly resource?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface LogQueryResult {
  readonly status: "available" | "partial" | "unavailable";
  readonly reason?: string;
  readonly items: readonly NormalizedLogEntry[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
  readonly redactedCount: number;
}

export interface ErrorGroupEntry {
  readonly signature: string;
  readonly service: LogServiceClass;
  readonly severity: "error" | "fatal";
  readonly sampleMessage: string;
  readonly occurrences: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly trend: "rising" | "steady" | "falling" | "new";
  readonly recentBucketCount: number;
  readonly previousBucketCount: number;
  readonly sampleResource?: string;
}

export interface SlowQueryEntry {
  readonly queryFingerprint: string;
  readonly queryPreview: string;
  readonly calls: number;
  readonly meanTimeMs: number;
  readonly maxTimeMs: number;
  readonly totalTimeMs: number;
  readonly rows: number;
}

export interface TablePerformanceEntry {
  readonly schema: string;
  readonly table: string;
  readonly totalBytes: number;
  readonly indexBytes: number;
  readonly indexUsageRatio: number | null;
  readonly seqScan: number;
  readonly idxScan: number;
}

export interface PerformanceSummary {
  readonly status: "available" | "partial" | "unavailable";
  readonly reason?: string;
  readonly capturedAt: string;
  readonly cacheHitRatio: number | null;
  readonly activeConnections: number | null;
  readonly maxConnections: number | null;
  readonly longRunningTransactions: number | null;
  readonly blockedLocks: number | null;
  readonly apiAvgLatencyMs: number | null;
  readonly functionAvgLatencyMs: number | null;
  readonly slowQueries: readonly SlowQueryEntry[];
  readonly tableSizes: readonly TablePerformanceEntry[];
  readonly unavailableMetrics: readonly string[];
}
