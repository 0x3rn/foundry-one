import type { EnvironmentName, ProviderConnectionState, ProviderName } from "@foundry/types";

export {
  buildGlobalAttentionQueue,
  computeCostMonitoringSummary,
  DEFAULT_USAGE_PRICING,
  detectMetricAnomalies,
  type AnomalyDetectionOptions,
  type AnomalyDetectionReport,
  type AnomalyMetricKind,
  type AnomalySeverity,
  type AttentionHealthInput,
  type AttentionQueueCategory,
  type AttentionQueueItem,
  type AttentionSecurityInput,
  type CostAttributionSource,
  type CostCategory,
  type CostCategoryBreakdown,
  type CostMonitoringSummary,
  type DetectedAnomaly,
  type MetricSamplePoint,
  type MetricSeriesInput,
  type ProjectCostInput,
  type ProjectCostSummary,
  type ProjectUsageTelemetry,
  type ProviderCostAggregate,
  type SuppressedSeriesReason,
  type UsagePricingTable,
} from "./cost-anomalies";

export {
  AiDiagnosticSafetyError,
  assertPromptScrubbed,
  DEFAULT_WORKERS_AI_MODEL,
  runAiDiagnostic,
  scrubDiagnosticValue,
  type AiDiagnosticCitation,
  type AiDiagnosticContext,
  type AiDiagnosticMode,
  type AiDiagnosticProposal,
  type AiDiagnosticResult,
  type AiLlmFetchLike,
  type WorkersAiBindingLike,
} from "./ai-diagnostics";

export {
  buildUnifiedTimeline,
  compareEnvironments,
  groupLogicalApplications,
  type DimensionComparability,
  type DriftSeverity,
  type EnvironmentComparisonDimension,
  type EnvironmentComparisonReport,
  type EnvironmentProjectSnapshot,
  type LogicalApplicationGroup,
  type UnifiedTimelineEvent,
  type UnifiedTimelineEventKind,
} from "./environment-comparison";

export {
  ALL_WEBHOOK_EVENTS,
  deliverFoundryWebhook,
  type FoundryWebhookDeliveryInput,
  type FoundryWebhookDeliveryResult,
  type FoundryWebhookEventType,
} from "./webhooks";

export {
  assertSafeWebhookUrl,
  deliverAlertNotification,
  evaluateAlertRules,
  signWebhookPayload,
  WebhookUrlValidationError,
  type AlertConditionConfig,
  type AlertConditionKind,
  type AlertEvaluationProjectContext,
  type AlertRuleInput,
  type CloudflareSendEmailBindingLike,
  type CloudflareSendEmailMessage,
  type NotificationDeliveryResult,
  type NotificationFetchLike,
  type RecentNotificationFingerprint,
  type TriggeredAlertEvent,
} from "./alerts";

export interface MetricSnapshot {
  readonly projectId: string;
  readonly capturedAt: string;
  readonly values: Readonly<Record<string, number>>;
}

export interface AnalyticsSnapshotPoint {
  readonly projectId: string;
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly source?: string;
  readonly capturedAt: string;
}

export interface AnalyticsProjectInput {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly environment: EnvironmentName;
  readonly createdAt: string;
  readonly isFavorite?: boolean;
  readonly connections: readonly {
    readonly id: string;
    readonly name: string;
    readonly provider: ProviderName;
    readonly status: ProviderConnectionState;
    readonly lastCheckedAt?: string;
  }[];
  readonly snapshots: readonly AnalyticsSnapshotPoint[];
  readonly openFindingsCount: number;
  readonly criticalFindingsCount: number;
  readonly latestSecurityScore?: number | null;
}

export interface AnalyticsActivityItem {
  readonly id: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly action: string;
  readonly resourceType: string;
  readonly result: string;
  readonly createdAt: string;
}

export interface CrossProjectTotals {
  readonly logicalApplications: number;
  readonly rawProjects: number;
  readonly connectedProjects: number;
  readonly providerSplit: Readonly<Record<ProviderName, number>>;
  readonly totalUsers: number | null;
  readonly totalDatabaseBytes: number | null;
  readonly totalStorageBytes: number | null;
  readonly openFindings: number;
  readonly criticalFindings: number;
  readonly recentErrors: number;
  readonly averageSecurityScore: number | null;
}

export interface AnalyticsGrowthPoint {
  readonly date: string;
  readonly totalUsers: number | null;
  readonly databaseBytes: number | null;
  readonly storageBytes: number | null;
  readonly securityScore: number | null;
  readonly snapshotsCount: number;
}

export interface ResourceConsumerEntry {
  readonly projectId: string;
  readonly projectName: string;
  readonly environment: EnvironmentName;
  readonly provider: ProviderName | "unassigned";
  readonly valueBytes: number;
  readonly capturedAt: string;
}

export interface ProjectComparisonRow {
  readonly projectId: string;
  readonly logicalKey: string;
  readonly projectName: string;
  readonly environment: EnvironmentName;
  readonly provider: ProviderName | "unassigned";
  readonly connectionStatus: ProviderConnectionState | "not_connected";
  readonly isFavorite: boolean;
  readonly users: number | null;
  readonly databaseBytes: number | null;
  readonly storageBytes: number | null;
  readonly functionsCount: number | null;
  readonly errorGroups: number | null;
  readonly securityScore: number | null;
  readonly openFindings: number;
  readonly criticalFindings: number;
  readonly lastSnapshotAt: string | null;
}

export interface CrossProjectAnalyticsSummary {
  readonly generatedAt: string;
  readonly windowDays: number;
  readonly totals: CrossProjectTotals;
  readonly growthSeries: readonly AnalyticsGrowthPoint[];
  readonly topDatabaseConsumers: readonly ResourceConsumerEntry[];
  readonly topStorageConsumers: readonly ResourceConsumerEntry[];
  readonly comparisonRows: readonly ProjectComparisonRow[];
  readonly activityFeed: readonly AnalyticsActivityItem[];
}

const CONNECTED_STATUSES = new Set<ProviderConnectionState>([
  "healthy",
  "degraded",
  "permission_missing",
]);

const ENV_RANK: Readonly<Record<EnvironmentName, number>> = {
  production: 3,
  staging: 2,
  development: 1,
};

const USER_METRICS = ["auth.users", "users", "total_users"] as const;
const DB_BYTE_METRICS = ["database.storage_bytes", "database.bytes"] as const;
const STORAGE_BYTE_METRICS = ["storage.bytes", "storage.storage_bytes"] as const;
const FUNCTION_COUNT_METRICS = ["observability.functions.count", "functions.count"] as const;
const ERROR_GROUP_METRICS = ["observability.errors.groups", "errors.recent_count"] as const;
const SECURITY_SCORE_METRICS = ["security.score"] as const;

export function logicalApplicationKey(projectName: string): string {
  return projectName
    .trim()
    .toLowerCase()
    .replace(/\s+(production|prod|staging|stage|development|dev)$/i, "")
    .replace(/\s+/g, " ");
}

/** Selects one canonical environment project per logical application to avoid double counting. */
export function deduplicateLogicalApplications(
  projects: readonly AnalyticsProjectInput[],
): readonly AnalyticsProjectInput[] {
  const byApp = new Map<string, AnalyticsProjectInput>();
  for (const project of projects) {
    const key = logicalApplicationKey(project.name);
    const current = byApp.get(key);
    if (!current) {
      byApp.set(key, project);
      continue;
    }
    const candidateRank = ENV_RANK[project.environment];
    const currentRank = ENV_RANK[current.environment];
    if (
      candidateRank > currentRank ||
      (candidateRank === currentRank && project.createdAt < current.createdAt)
    ) {
      byApp.set(key, project);
    }
  }
  return [...byApp.values()];
}

function latestMetricEntry(
  snapshots: readonly AnalyticsSnapshotPoint[],
  names: readonly string[],
): AnalyticsSnapshotPoint | undefined {
  let best: AnalyticsSnapshotPoint | undefined;
  for (const snap of snapshots) {
    if (!names.includes(snap.metricName)) continue;
    if (!best || snap.capturedAt > best.capturedAt) {
      best = snap;
    }
  }
  return best;
}

function sumDefined(values: readonly (number | null)[]): number | null {
  const present = values.filter((v): v is number => v !== null);
  if (present.length === 0) return null;
  return present.reduce((sum, v) => sum + v, 0);
}

function averageDefined(values: readonly (number | null)[]): number | null {
  const present = values.filter((v): v is number => v !== null);
  if (present.length === 0) return null;
  return Math.round((present.reduce((sum, v) => sum + v, 0) / present.length) * 10) / 10;
}

export function formatUnavailableMetric(value: number | null, suffix = ""): string {
  if (value === null) return "Unavailable";
  return `${value}${suffix}`;
}

export function computeCrossProjectAnalytics(input: {
  readonly projects: readonly AnalyticsProjectInput[];
  readonly activity: readonly AnalyticsActivityItem[];
  readonly windowDays?: number;
  readonly now?: Date;
}): CrossProjectAnalyticsSummary {
  const windowDays = Math.max(1, Math.min(90, Math.trunc(input.windowDays ?? 30)));
  const now = input.now ?? new Date();
  const cutoffIso = new Date(now.getTime() - windowDays * 86_400_000).toISOString();

  const comparisonRows: ProjectComparisonRow[] = input.projects.map((project) => {
    const primaryConn = project.connections[0];
    const users = latestMetricEntry(project.snapshots, USER_METRICS)?.value ?? null;
    const dbSnap = latestMetricEntry(project.snapshots, DB_BYTE_METRICS);
    const storageSnap = latestMetricEntry(project.snapshots, STORAGE_BYTE_METRICS);
    const fnCount = latestMetricEntry(project.snapshots, FUNCTION_COUNT_METRICS)?.value ?? null;
    const errorGroups = latestMetricEntry(project.snapshots, ERROR_GROUP_METRICS)?.value ?? null;
    const securityScore =
      project.latestSecurityScore !== undefined
        ? project.latestSecurityScore
        : (latestMetricEntry(project.snapshots, SECURITY_SCORE_METRICS)?.value ?? null);

    let lastSnapshotAt: string | null = null;
    for (const snap of project.snapshots) {
      if (!lastSnapshotAt || snap.capturedAt > lastSnapshotAt) {
        lastSnapshotAt = snap.capturedAt;
      }
    }

    return {
      projectId: project.id,
      logicalKey: logicalApplicationKey(project.name),
      projectName: project.name,
      environment: project.environment,
      provider: primaryConn?.provider ?? "unassigned",
      connectionStatus: primaryConn?.status ?? "not_connected",
      isFavorite: Boolean(project.isFavorite),
      users,
      databaseBytes: dbSnap?.value ?? null,
      storageBytes: storageSnap?.value ?? null,
      functionsCount: fnCount,
      errorGroups,
      securityScore,
      openFindings: project.openFindingsCount,
      criticalFindings: project.criticalFindingsCount,
      lastSnapshotAt,
    };
  });

  comparisonRows.sort((left, right) => {
    if (left.isFavorite !== right.isFavorite) return left.isFavorite ? -1 : 1;
    return left.projectName.localeCompare(right.projectName);
  });

  // Deduplicate logical applications so multi-environment/multi-connection apps aren't double-counted in totals.
  const logicalApps = deduplicateLogicalApplications(input.projects);
  const logicalIds = new Set(logicalApps.map((p) => p.id));
  const logicalRows = comparisonRows.filter((row) => logicalIds.has(row.projectId));

  const providerSplit: Record<ProviderName, number> = { supabase: 0, firebase: 0 };
  let connectedProjects = 0;
  for (const project of input.projects) {
    const conn = project.connections[0];
    if (conn) {
      if (CONNECTED_STATUSES.has(conn.status)) connectedProjects += 1;
    }
  }
  for (const app of logicalApps) {
    const distinctProviders = new Set(app.connections.map((c) => c.provider));
    for (const provider of distinctProviders) {
      providerSplit[provider] += 1;
    }
  }

  const recentErrors = input.activity.filter(
    (item) =>
      item.createdAt >= cutoffIso &&
      (item.result.toLowerCase() === "failure" || item.result.toLowerCase() === "denied"),
  ).length;

  const totals: CrossProjectTotals = {
    logicalApplications: logicalApps.length,
    rawProjects: input.projects.length,
    connectedProjects,
    providerSplit,
    totalUsers: sumDefined(logicalRows.map((r) => r.users)),
    totalDatabaseBytes: sumDefined(logicalRows.map((r) => r.databaseBytes)),
    totalStorageBytes: sumDefined(logicalRows.map((r) => r.storageBytes)),
    openFindings: logicalRows.reduce((sum, r) => sum + r.openFindings, 0),
    criticalFindings: logicalRows.reduce((sum, r) => sum + r.criticalFindings, 0),
    recentErrors,
    averageSecurityScore: averageDefined(logicalRows.map((r) => r.securityScore)),
  };

  // Build daily historical series strictly from persisted snapshots (never duplicating current values across time).
  const dayBuckets = new Map<
    string,
    {
      usersByApp: Map<string, { value: number; capturedAt: string }>;
      dbByApp: Map<string, { value: number; capturedAt: string }>;
      storageByApp: Map<string, { value: number; capturedAt: string }>;
      scoresByApp: Map<string, { value: number; capturedAt: string }>;
      snapshotsCount: number;
    }
  >();

  for (const project of logicalApps) {
    const appKey = logicalApplicationKey(project.name);
    for (const snap of project.snapshots) {
      if (snap.capturedAt < cutoffIso) continue;
      const day = snap.capturedAt.slice(0, 10);
      const bucket = dayBuckets.get(day) ?? {
        usersByApp: new Map(),
        dbByApp: new Map(),
        storageByApp: new Map(),
        scoresByApp: new Map(),
        snapshotsCount: 0,
      };
      bucket.snapshotsCount += 1;

      const updateLatestInDay = (
        map: Map<string, { value: number; capturedAt: string }>,
        value: number,
        capturedAt: string,
      ) => {
        const existing = map.get(appKey);
        if (!existing || capturedAt > existing.capturedAt) {
          map.set(appKey, { value, capturedAt });
        }
      };

      if ((USER_METRICS as readonly string[]).includes(snap.metricName)) {
        updateLatestInDay(bucket.usersByApp, snap.value, snap.capturedAt);
      } else if ((DB_BYTE_METRICS as readonly string[]).includes(snap.metricName)) {
        updateLatestInDay(bucket.dbByApp, snap.value, snap.capturedAt);
      } else if ((STORAGE_BYTE_METRICS as readonly string[]).includes(snap.metricName)) {
        updateLatestInDay(bucket.storageByApp, snap.value, snap.capturedAt);
      } else if ((SECURITY_SCORE_METRICS as readonly string[]).includes(snap.metricName)) {
        updateLatestInDay(bucket.scoresByApp, snap.value, snap.capturedAt);
      }

      dayBuckets.set(day, bucket);
    }
  }

  const growthSeries: AnalyticsGrowthPoint[] = [...dayBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, bucket]) => ({
      date,
      totalUsers: sumDefined([...bucket.usersByApp.values()].map((v) => v.value)),
      databaseBytes: sumDefined([...bucket.dbByApp.values()].map((v) => v.value)),
      storageBytes: sumDefined([...bucket.storageByApp.values()].map((v) => v.value)),
      securityScore: averageDefined([...bucket.scoresByApp.values()].map((v) => v.value)),
      snapshotsCount: bucket.snapshotsCount,
    }));

  const topDatabaseConsumers: ResourceConsumerEntry[] = comparisonRows
    .filter((row) => row.databaseBytes !== null)
    .map((row) => ({
      projectId: row.projectId,
      projectName: row.projectName,
      environment: row.environment,
      provider: row.provider,
      valueBytes: row.databaseBytes!,
      capturedAt: row.lastSnapshotAt ?? now.toISOString(),
    }))
    .sort((a, b) => b.valueBytes - a.valueBytes)
    .slice(0, 5);

  const topStorageConsumers: ResourceConsumerEntry[] = comparisonRows
    .filter((row) => row.storageBytes !== null)
    .map((row) => ({
      projectId: row.projectId,
      projectName: row.projectName,
      environment: row.environment,
      provider: row.provider,
      valueBytes: row.storageBytes!,
      capturedAt: row.lastSnapshotAt ?? now.toISOString(),
    }))
    .sort((a, b) => b.valueBytes - a.valueBytes)
    .slice(0, 5);

  return {
    generatedAt: now.toISOString(),
    windowDays,
    totals,
    growthSeries,
    topDatabaseConsumers,
    topStorageConsumers,
    comparisonRows,
    activityFeed: input.activity.slice(0, 25),
  };
}
