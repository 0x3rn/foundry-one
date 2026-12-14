import type {
  EnvironmentName,
  ProviderCapabilities,
  ProviderConnectionState,
  ProviderName,
} from "@foundry/types";
import { logicalApplicationKey } from "./index";

export interface EnvironmentProjectSnapshot {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly environment: EnvironmentName;
  readonly provider: ProviderName | "unassigned";
  readonly connectionStatus: ProviderConnectionState | "not_connected";
  readonly capabilities?: Partial<ProviderCapabilities>;
  readonly securityScore: number | null;
  readonly openFindingsCount: number;
  readonly criticalFindingsCount: number;
  readonly schemaTableNames?: readonly string[];
  readonly metrics: {
    readonly users: number | null;
    readonly databaseBytes: number | null;
    readonly storageBytes: number | null;
    readonly functionsCount: number | null;
    readonly errorGroups: number | null;
  };
  readonly lastCheckedAt?: string;
  readonly createdAt: string;
}

export interface LogicalApplicationGroup {
  readonly logicalKey: string;
  readonly applicationName: string;
  readonly canonicalProjectId: string;
  readonly providers: readonly (ProviderName | "unassigned")[];
  readonly environments: readonly EnvironmentProjectSnapshot[];
}

export type DimensionComparability = "comparable" | "non_comparable" | "unavailable";
export type DriftSeverity = "none" | "info" | "warning" | "critical";

export interface EnvironmentComparisonDimension {
  readonly key: string;
  readonly label: string;
  readonly comparability: DimensionComparability;
  readonly severity: DriftSeverity;
  readonly baselineDisplay: string;
  readonly targetDisplay: string;
  readonly summary: string;
}

export interface EnvironmentComparisonReport {
  readonly baseline: EnvironmentProjectSnapshot;
  readonly target: EnvironmentProjectSnapshot;
  readonly comparableCount: number;
  readonly nonComparableCount: number;
  readonly unavailableCount: number;
  readonly driftCount: number;
  readonly dimensions: readonly EnvironmentComparisonDimension[];
}

export type UnifiedTimelineEventKind = "audit" | "alert" | "finding" | "snapshot";

export interface UnifiedTimelineEvent {
  readonly id: string;
  readonly kind: UnifiedTimelineEventKind;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly environment?: EnvironmentName;
  readonly provider?: ProviderName | "unassigned";
  readonly severity: "info" | "warning" | "critical";
  readonly title: string;
  readonly detail: string;
  readonly occurredAt: string;
}

const ENV_RANK: Readonly<Record<EnvironmentName, number>> = {
  production: 3,
  staging: 2,
  development: 1,
};

export function groupLogicalApplications(
  projects: readonly EnvironmentProjectSnapshot[],
): readonly LogicalApplicationGroup[] {
  const buckets = new Map<string, EnvironmentProjectSnapshot[]>();
  for (const project of projects) {
    const key = logicalApplicationKey(project.name);
    const list = buckets.get(key) ?? [];
    list.push(project);
    buckets.set(key, list);
  }

  return [...buckets.entries()]
    .map(([key, items]) => {
      const sorted = [...items].sort((a, b) => {
        const diff = ENV_RANK[b.environment] - ENV_RANK[a.environment];
        if (diff !== 0) return diff;
        return a.createdAt.localeCompare(b.createdAt);
      });
      const canonical = sorted[0]!;
      const providers = [...new Set(sorted.map((item) => item.provider))];
      const displayName = canonical.name
        .replace(/\s+(production|prod|staging|stage|development|dev)$/i, "")
        .trim();
      return {
        logicalKey: key,
        applicationName: displayName || canonical.name,
        canonicalProjectId: canonical.id,
        providers,
        environments: sorted,
      };
    })
    .sort((a, b) => a.applicationName.localeCompare(b.applicationName));
}

function compareNumericDimension(options: {
  readonly key: string;
  readonly label: string;
  readonly baselineValue: number | null;
  readonly targetValue: number | null;
  readonly unit?: string;
  readonly warnDeltaPercent?: number;
}): EnvironmentComparisonDimension {
  const suffix = options.unit ? ` ${options.unit}` : "";
  if (options.baselineValue === null || options.targetValue === null) {
    return {
      key: options.key,
      label: options.label,
      comparability: "unavailable",
      severity: "none",
      baselineDisplay:
        options.baselineValue === null ? "unavailable" : `${options.baselineValue}${suffix}`,
      targetDisplay:
        options.targetValue === null ? "unavailable" : `${options.targetValue}${suffix}`,
      summary: "Snapshot metric unavailable for one or both environments.",
    };
  }
  const delta = options.targetValue - options.baselineValue;
  const pct =
    options.baselineValue > 0 ? Math.abs(delta) / options.baselineValue : delta === 0 ? 0 : 1;
  const severity: DriftSeverity =
    delta === 0
      ? "none"
      : options.warnDeltaPercent !== undefined && pct >= options.warnDeltaPercent
        ? "warning"
        : "info";

  return {
    key: options.key,
    label: options.label,
    comparability: "comparable",
    severity,
    baselineDisplay: `${options.baselineValue}${suffix}`,
    targetDisplay: `${options.targetValue}${suffix}`,
    summary:
      delta === 0
        ? "In sync between compared environments."
        : `Delta: ${delta > 0 ? "+" : ""}${delta}${suffix}.`,
  };
}

export function compareEnvironments(
  baseline: EnvironmentProjectSnapshot,
  target: EnvironmentProjectSnapshot,
): EnvironmentComparisonReport {
  const dimensions: EnvironmentComparisonDimension[] = [];

  // 1. Security score & findings (universally comparable across Supabase and Firebase)
  if (baseline.securityScore !== null && target.securityScore !== null) {
    const scoreDiff = target.securityScore - baseline.securityScore;
    dimensions.push({
      key: "security.score",
      label: "Security posture score",
      comparability: "comparable",
      severity:
        Math.abs(scoreDiff) >= 15 || baseline.criticalFindingsCount !== target.criticalFindingsCount
          ? "critical"
          : scoreDiff !== 0 || baseline.openFindingsCount !== target.openFindingsCount
            ? "warning"
            : "none",
      baselineDisplay: `${baseline.securityScore}/100 (${baseline.openFindingsCount} open)`,
      targetDisplay: `${target.securityScore}/100 (${target.openFindingsCount} open)`,
      summary:
        scoreDiff === 0 && baseline.openFindingsCount === target.openFindingsCount
          ? "Security score and open findings count match."
          : `Score delta ${scoreDiff >= 0 ? "+" : ""}${scoreDiff}; critical findings ${baseline.criticalFindingsCount} vs ${target.criticalFindingsCount}.`,
    });
  } else {
    dimensions.push({
      key: "security.findings",
      label: "Open & critical security findings",
      comparability: "comparable",
      severity:
        baseline.criticalFindingsCount !== target.criticalFindingsCount
          ? "critical"
          : baseline.openFindingsCount !== target.openFindingsCount
            ? "warning"
            : "none",
      baselineDisplay: `${baseline.openFindingsCount} open (${baseline.criticalFindingsCount} critical)`,
      targetDisplay: `${target.openFindingsCount} open (${target.criticalFindingsCount} critical)`,
      summary:
        baseline.openFindingsCount === target.openFindingsCount
          ? "Open findings match across environments."
          : "Security finding counts differ across environments.",
    });
  }

  // 2. Shared operational capability parity (auth, storage, functions, logs, security)
  const sharedKeys: readonly (keyof ProviderCapabilities)[] = [
    "auth",
    "storage",
    "functions",
    "logs",
    "metrics",
    "security",
  ];
  const capabilityDiffs = sharedKeys.filter(
    (key) => Boolean(baseline.capabilities?.[key]) !== Boolean(target.capabilities?.[key]),
  );
  dimensions.push({
    key: "capabilities.shared",
    label: "Shared control-plane capabilities",
    comparability: baseline.capabilities && target.capabilities ? "comparable" : "unavailable",
    severity: capabilityDiffs.length > 0 ? "warning" : "none",
    baselineDisplay: `${sharedKeys.filter((k) => baseline.capabilities?.[k]).length}/${sharedKeys.length} active`,
    targetDisplay: `${sharedKeys.filter((k) => target.capabilities?.[k]).length}/${sharedKeys.length} active`,
    summary:
      !baseline.capabilities || !target.capabilities
        ? "Capability probes have not completed on one or both environments."
        : capabilityDiffs.length === 0
          ? "Auth, Storage, Functions, Logs, Metrics, and Security parity confirmed."
          : `Capability drift detected on: ${capabilityDiffs.join(", ")}.`,
  });

  // 3. Schema / native database engine comparison
  if (baseline.provider === "supabase" && target.provider === "supabase") {
    if (baseline.schemaTableNames && target.schemaTableNames) {
      const baseSet = new Set(baseline.schemaTableNames);
      const targetSet = new Set(target.schemaTableNames);
      const onlyBaseline = [...baseSet].filter((t) => !targetSet.has(t));
      const onlyTarget = [...targetSet].filter((t) => !baseSet.has(t));
      const hasDrift = onlyBaseline.length > 0 || onlyTarget.length > 0;
      dimensions.push({
        key: "database.schema",
        label: "Relational schema tables",
        comparability: "comparable",
        severity: hasDrift ? "warning" : "none",
        baselineDisplay: `${baseline.schemaTableNames.length} tables`,
        targetDisplay: `${target.schemaTableNames.length} tables`,
        summary: hasDrift
          ? `Schema drift: baseline-only [${onlyBaseline.join(", ") || "none"}], target-only [${onlyTarget.join(", ") || "none"}].`
          : "Relational table inventory matches between environments.",
      });
    } else {
      dimensions.push({
        key: "database.schema",
        label: "Relational schema tables",
        comparability: "unavailable",
        severity: "none",
        baselineDisplay: baseline.schemaTableNames
          ? `${baseline.schemaTableNames.length} tables`
          : "no snapshot",
        targetDisplay: target.schemaTableNames
          ? `${target.schemaTableNames.length} tables`
          : "no snapshot",
        summary:
          "Capture relational schema snapshots on both Supabase environments to compare tables.",
      });
    }
  } else if (baseline.provider !== target.provider) {
    dimensions.push({
      key: "database.paradigm",
      label: "Database schema / SQL engine",
      comparability: "non_comparable",
      severity: "none",
      baselineDisplay: `${baseline.provider} (${baseline.capabilities?.relationalDatabase ? "SQL" : "Document/Tree"})`,
      targetDisplay: `${target.provider} (${target.capabilities?.relationalDatabase ? "SQL" : "Document/Tree"})`,
      summary:
        "Non-comparable dimension: relational SQL tables (Supabase) and document/tree collections (Firebase) use different data models.",
    });
  } else {
    dimensions.push({
      key: "database.document_tree",
      label: "Firestore & Realtime Database capabilities",
      comparability: "comparable",
      severity:
        Boolean(baseline.capabilities?.documentDatabase) !==
          Boolean(target.capabilities?.documentDatabase) ||
        Boolean(baseline.capabilities?.realtimeDatabase) !==
          Boolean(target.capabilities?.realtimeDatabase)
          ? "warning"
          : "none",
      baselineDisplay: `Firestore=${Boolean(baseline.capabilities?.documentDatabase)}, RTDB=${Boolean(baseline.capabilities?.realtimeDatabase)}`,
      targetDisplay: `Firestore=${Boolean(target.capabilities?.documentDatabase)}, RTDB=${Boolean(target.capabilities?.realtimeDatabase)}`,
      summary: "Compares Firestore and Realtime Database enablement across Firebase environments.",
    });
  }

  // 4. Shared usage & reliability snapshots
  dimensions.push(
    compareNumericDimension({
      key: "metrics.users",
      label: "Managed auth users",
      baselineValue: baseline.metrics.users,
      targetValue: target.metrics.users,
      warnDeltaPercent: 0.25,
    }),
    compareNumericDimension({
      key: "metrics.storage_bytes",
      label: "Object storage footprint",
      baselineValue: baseline.metrics.storageBytes,
      targetValue: target.metrics.storageBytes,
      unit: "bytes",
      warnDeltaPercent: 0.5,
    }),
    compareNumericDimension({
      key: "metrics.functions_count",
      label: "Deployed serverless functions",
      baselineValue: baseline.metrics.functionsCount,
      targetValue: target.metrics.functionsCount,
    }),
    compareNumericDimension({
      key: "metrics.error_groups",
      label: "Recurring error groups",
      baselineValue: baseline.metrics.errorGroups,
      targetValue: target.metrics.errorGroups,
      warnDeltaPercent: 0.25,
    }),
  );

  return {
    baseline,
    target,
    comparableCount: dimensions.filter((d) => d.comparability === "comparable").length,
    nonComparableCount: dimensions.filter((d) => d.comparability === "non_comparable").length,
    unavailableCount: dimensions.filter((d) => d.comparability === "unavailable").length,
    driftCount: dimensions.filter((d) => d.severity !== "none").length,
    dimensions,
  };
}

export function buildUnifiedTimeline(
  events: readonly UnifiedTimelineEvent[],
  filters: {
    readonly provider?: ProviderName | "all";
    readonly environment?: EnvironmentName | "all";
    readonly kind?: UnifiedTimelineEventKind | "all";
    readonly projectId?: string;
    readonly limit?: number;
  } = {},
): readonly UnifiedTimelineEvent[] {
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  return events
    .filter((event) => {
      if (filters.provider && filters.provider !== "all" && event.provider !== filters.provider) {
        return false;
      }
      if (
        filters.environment &&
        filters.environment !== "all" &&
        event.environment !== filters.environment
      ) {
        return false;
      }
      if (filters.kind && filters.kind !== "all" && event.kind !== filters.kind) {
        return false;
      }
      if (filters.projectId && event.projectId !== filters.projectId) {
        return false;
      }
      return true;
    })
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
    .slice(0, limit);
}
