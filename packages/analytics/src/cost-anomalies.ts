import type { EnvironmentName } from "@foundry/types";

export type CostCategory =
  "databaseCompute" | "readsWrites" | "storage" | "bandwidth" | "functions";

export type CostAttributionSource = "provider_billing" | "usage_estimate" | "unavailable";

export interface UsagePricingTable {
  readonly databaseGbMonthUsd: number;
  readonly readsPerMillionUsd: number;
  readonly writesPerMillionUsd: number;
  readonly storageGbMonthUsd: number;
  readonly bandwidthGbUsd: number;
  readonly functionPerMillionUsd: number;
}

export const DEFAULT_USAGE_PRICING: UsagePricingTable = {
  databaseGbMonthUsd: 0.125,
  readsPerMillionUsd: 0.36,
  writesPerMillionUsd: 1.08,
  storageGbMonthUsd: 0.023,
  bandwidthGbUsd: 0.09,
  functionPerMillionUsd: 0.4,
};

export interface ProjectUsageTelemetry {
  readonly databaseBytes?: number | null;
  readonly storageBytes?: number | null;
  readonly bandwidthBytes?: number | null;
  readonly functionInvocations?: number | null;
  readonly documentReads?: number | null;
  readonly documentWrites?: number | null;
  readonly authUsers?: number | null;
}

export interface ProjectCostInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: EnvironmentName | string;
  readonly billingMonthlyUsd?: Partial<Record<CostCategory, number | null>>;
  readonly usage?: ProjectUsageTelemetry;
}

export interface CostCategoryBreakdown {
  readonly category: CostCategory;
  readonly monthlyUsd: number | null;
  readonly source: CostAttributionSource;
  readonly basis: string;
}

export interface ProjectCostSummary {
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: string;
  readonly categories: Record<CostCategory, CostCategoryBreakdown>;
  readonly knownMonthlyUsd: number | null;
  readonly hasProviderBilling: boolean;
  readonly hasEstimates: boolean;
  readonly unavailableCategories: readonly CostCategory[];
}

export interface ProviderCostAggregate {
  readonly provider: string;
  readonly projectCount: number;
  readonly providerBillingUsd: number;
  readonly estimatedUsageUsd: number;
  readonly combinedKnownUsd: number;
  readonly unavailableCategoryCount: number;
}

export interface CostMonitoringSummary {
  readonly calculatedAt: string;
  readonly pricingModelVersion: string;
  readonly projects: readonly ProjectCostSummary[];
  readonly byProvider: readonly ProviderCostAggregate[];
  readonly totals: {
    readonly providerBillingUsd: number;
    readonly estimatedUsageUsd: number;
    readonly combinedKnownUsd: number;
    readonly projectsWithCompleteBilling: number;
    readonly projectsWithUnavailableMetrics: number;
  };
}

export type AnomalyMetricKind =
  "storage_spike" | "auth_spike" | "write_spike" | "function_error_spike" | "firebase_read_spike";

export type AnomalySeverity = "critical" | "high" | "medium" | "low";

export interface MetricSamplePoint {
  readonly capturedAt: string;
  readonly value: number;
}

export interface MetricSeriesInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: EnvironmentName | string;
  readonly metric: AnomalyMetricKind;
  readonly samples: readonly MetricSamplePoint[];
}

export interface AnomalyDetectionOptions {
  readonly minBaselineSamples?: number;
  readonly spikeMultiplier?: number;
  readonly minAbsoluteDelta?: number;
}

export interface DetectedAnomaly {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: string;
  readonly metric: AnomalyMetricKind;
  readonly severity: AnomalySeverity;
  readonly detectedAt: string;
  readonly observedValue: number;
  readonly baselineMean: number;
  readonly baselineStdDev: number;
  readonly baselineSampleCount: number;
  readonly ratio: number;
  readonly delta: number;
  readonly explanation: string;
}

export interface SuppressedSeriesReason {
  readonly projectId: string;
  readonly projectName: string;
  readonly metric: AnomalyMetricKind;
  readonly status: "insufficient_baseline" | "normal";
  readonly sampleCount: number;
  readonly requiredBaselineSamples: number;
}

export interface AnomalyDetectionReport {
  readonly evaluatedSeriesCount: number;
  readonly anomalies: readonly DetectedAnomaly[];
  readonly suppressed: readonly SuppressedSeriesReason[];
}

export type AttentionQueueCategory = "cost" | "anomaly" | "security" | "health";

export interface AttentionSecurityInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: string;
  readonly securityScore: number | null;
  readonly openFindingsCount: number;
  readonly criticalFindingsCount: number;
  readonly updatedAt?: string;
}

export interface AttentionHealthInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: string;
  readonly status: "healthy" | "degraded" | "unreachable" | "unknown";
  readonly reason?: string;
  readonly checkedAt: string;
}

export interface AttentionQueueItem {
  readonly id: string;
  readonly category: AttentionQueueCategory;
  readonly severity: AnomalySeverity;
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly environment: string;
  readonly title: string;
  readonly summary: string;
  readonly detectedAt: string;
  readonly recommendedAction: string;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const ONE_MILLION = 1_000_000;

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function buildCategoryBreakdown(
  category: CostCategory,
  explicitBilling: number | null | undefined,
  usage: ProjectUsageTelemetry | undefined,
  pricing: UsagePricingTable,
): CostCategoryBreakdown {
  if (isNonNegativeFinite(explicitBilling)) {
    return {
      category,
      monthlyUsd: roundUsd(explicitBilling),
      source: "provider_billing",
      basis: "Reported directly from provider billing telemetry.",
    };
  }

  switch (category) {
    case "databaseCompute": {
      if (isNonNegativeFinite(usage?.databaseBytes)) {
        const gb = usage.databaseBytes / BYTES_PER_GB;
        return {
          category,
          monthlyUsd: roundUsd(gb * pricing.databaseGbMonthUsd),
          source: "usage_estimate",
          basis: `Estimated from ${gb.toFixed(3)} GB active database size at $${pricing.databaseGbMonthUsd}/GB-month.`,
        };
      }
      break;
    }
    case "readsWrites": {
      const hasReads = isNonNegativeFinite(usage?.documentReads);
      const hasWrites = isNonNegativeFinite(usage?.documentWrites);
      if (hasReads || hasWrites) {
        const reads = hasReads ? (usage?.documentReads ?? 0) : 0;
        const writes = hasWrites ? (usage?.documentWrites ?? 0) : 0;
        const estimated =
          (reads / ONE_MILLION) * pricing.readsPerMillionUsd +
          (writes / ONE_MILLION) * pricing.writesPerMillionUsd;
        return {
          category,
          monthlyUsd: roundUsd(estimated),
          source: "usage_estimate",
          basis: `Estimated from ${reads} reads ($${pricing.readsPerMillionUsd}/1M) and ${writes} writes ($${pricing.writesPerMillionUsd}/1M).`,
        };
      }
      break;
    }
    case "storage": {
      if (isNonNegativeFinite(usage?.storageBytes)) {
        const gb = usage.storageBytes / BYTES_PER_GB;
        return {
          category,
          monthlyUsd: roundUsd(gb * pricing.storageGbMonthUsd),
          source: "usage_estimate",
          basis: `Estimated from ${gb.toFixed(3)} GB object storage at $${pricing.storageGbMonthUsd}/GB-month.`,
        };
      }
      break;
    }
    case "bandwidth": {
      if (isNonNegativeFinite(usage?.bandwidthBytes)) {
        const gb = usage.bandwidthBytes / BYTES_PER_GB;
        return {
          category,
          monthlyUsd: roundUsd(gb * pricing.bandwidthGbUsd),
          source: "usage_estimate",
          basis: `Estimated from ${gb.toFixed(3)} GB egress at $${pricing.bandwidthGbUsd}/GB.`,
        };
      }
      break;
    }
    case "functions": {
      if (isNonNegativeFinite(usage?.functionInvocations)) {
        const invocations = usage.functionInvocations;
        return {
          category,
          monthlyUsd: roundUsd((invocations / ONE_MILLION) * pricing.functionPerMillionUsd),
          source: "usage_estimate",
          basis: `Estimated from ${invocations} function invocations at $${pricing.functionPerMillionUsd}/1M.`,
        };
      }
      break;
    }
  }

  return {
    category,
    monthlyUsd: null,
    source: "unavailable",
    basis: "No provider billing or usage telemetry available.",
  };
}

const ALL_COST_CATEGORIES: readonly CostCategory[] = [
  "databaseCompute",
  "readsWrites",
  "storage",
  "bandwidth",
  "functions",
];

export function computeCostMonitoringSummary(
  projects: readonly ProjectCostInput[],
  options: { readonly pricing?: UsagePricingTable; readonly now?: Date } = {},
): CostMonitoringSummary {
  const pricing = options.pricing ?? DEFAULT_USAGE_PRICING;
  const now = options.now ?? new Date();

  let workspaceBillingUsd = 0;
  let workspaceEstimatedUsd = 0;
  let projectsWithCompleteBilling = 0;
  let projectsWithUnavailableMetrics = 0;

  const providerBuckets = new Map<
    string,
    {
      projectCount: number;
      providerBillingUsd: number;
      estimatedUsageUsd: number;
      unavailableCategoryCount: number;
    }
  >();

  const summarizedProjects: ProjectCostSummary[] = projects.map((project) => {
    const entries = ALL_COST_CATEGORIES.map((category) => {
      const explicit = project.billingMonthlyUsd?.[category];
      return [
        category,
        buildCategoryBreakdown(category, explicit, project.usage, pricing),
      ] as const;
    });
    const categories = Object.fromEntries(entries) as Record<CostCategory, CostCategoryBreakdown>;

    let knownTotal = 0;
    let knownCount = 0;
    let projectBillingUsd = 0;
    let projectEstimatedUsd = 0;
    let hasProviderBilling = false;
    let hasEstimates = false;
    const unavailableCategories: CostCategory[] = [];

    for (const category of ALL_COST_CATEGORIES) {
      const item = categories[category];
      if (item.source === "provider_billing" && item.monthlyUsd !== null) {
        hasProviderBilling = true;
        knownCount += 1;
        knownTotal += item.monthlyUsd;
        projectBillingUsd += item.monthlyUsd;
      } else if (item.source === "usage_estimate" && item.monthlyUsd !== null) {
        hasEstimates = true;
        knownCount += 1;
        knownTotal += item.monthlyUsd;
        projectEstimatedUsd += item.monthlyUsd;
      } else {
        unavailableCategories.push(category);
      }
    }

    if (unavailableCategories.length === 0 && hasProviderBilling && !hasEstimates) {
      projectsWithCompleteBilling += 1;
    }
    if (unavailableCategories.length > 0) {
      projectsWithUnavailableMetrics += 1;
    }

    workspaceBillingUsd += projectBillingUsd;
    workspaceEstimatedUsd += projectEstimatedUsd;

    const bucket = providerBuckets.get(project.provider) ?? {
      projectCount: 0,
      providerBillingUsd: 0,
      estimatedUsageUsd: 0,
      unavailableCategoryCount: 0,
    };
    bucket.projectCount += 1;
    bucket.providerBillingUsd += projectBillingUsd;
    bucket.estimatedUsageUsd += projectEstimatedUsd;
    bucket.unavailableCategoryCount += unavailableCategories.length;
    providerBuckets.set(project.provider, bucket);

    return {
      projectId: project.projectId,
      projectName: project.projectName,
      provider: project.provider,
      environment: project.environment,
      categories,
      knownMonthlyUsd: knownCount > 0 ? roundUsd(knownTotal) : null,
      hasProviderBilling,
      hasEstimates,
      unavailableCategories,
    };
  });

  const byProvider: ProviderCostAggregate[] = [...providerBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, bucket]) => ({
      provider,
      projectCount: bucket.projectCount,
      providerBillingUsd: roundUsd(bucket.providerBillingUsd),
      estimatedUsageUsd: roundUsd(bucket.estimatedUsageUsd),
      combinedKnownUsd: roundUsd(bucket.providerBillingUsd + bucket.estimatedUsageUsd),
      unavailableCategoryCount: bucket.unavailableCategoryCount,
    }));

  return {
    calculatedAt: now.toISOString(),
    pricingModelVersion: "foundry-usage-v1",
    projects: summarizedProjects,
    byProvider,
    totals: {
      providerBillingUsd: roundUsd(workspaceBillingUsd),
      estimatedUsageUsd: roundUsd(workspaceEstimatedUsd),
      combinedKnownUsd: roundUsd(workspaceBillingUsd + workspaceEstimatedUsd),
      projectsWithCompleteBilling,
      projectsWithUnavailableMetrics,
    },
  };
}

const METRIC_LABELS: Record<AnomalyMetricKind, string> = {
  storage_spike: "Storage growth spike",
  auth_spike: "Authentication volume spike",
  write_spike: "Database/document write surge",
  function_error_spike: "Function error spike",
  firebase_read_spike: "Firebase read surge",
};

export function detectMetricAnomalies(
  seriesList: readonly MetricSeriesInput[],
  options: AnomalyDetectionOptions = {},
): AnomalyDetectionReport {
  const minBaselineSamples = Math.max(2, options.minBaselineSamples ?? 5);
  const spikeMultiplier = Math.max(1.2, options.spikeMultiplier ?? 2.5);
  const minAbsoluteDelta = Math.max(1, options.minAbsoluteDelta ?? 10);

  const anomalies: DetectedAnomaly[] = [];
  const suppressed: SuppressedSeriesReason[] = [];

  for (const series of seriesList) {
    const validSamples = series.samples
      .filter(
        (s) => Number.isFinite(s.value) && s.value >= 0 && !Number.isNaN(Date.parse(s.capturedAt)),
      )
      .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));

    if (validSamples.length < minBaselineSamples + 1) {
      suppressed.push({
        projectId: series.projectId,
        projectName: series.projectName,
        metric: series.metric,
        status: "insufficient_baseline",
        sampleCount: validSamples.length,
        requiredBaselineSamples: minBaselineSamples + 1,
      });
      continue;
    }

    const latest = validSamples[validSamples.length - 1]!;
    const baseline = validSamples.slice(0, -1);
    const baselineMean = baseline.reduce((acc, s) => acc + s.value, 0) / baseline.length;
    const variance =
      baseline.reduce((acc, s) => acc + (s.value - baselineMean) ** 2, 0) / baseline.length;
    const baselineStdDev = Math.sqrt(variance);

    const delta = latest.value - baselineMean;
    const ratio =
      baselineMean > 0
        ? latest.value / baselineMean
        : latest.value > 0
          ? Number.POSITIVE_INFINITY
          : 1;

    const triggered =
      latest.value > baselineMean &&
      delta >= minAbsoluteDelta &&
      (baselineMean === 0 ? latest.value >= minAbsoluteDelta * 2 : ratio >= spikeMultiplier);

    if (!triggered) {
      suppressed.push({
        projectId: series.projectId,
        projectName: series.projectName,
        metric: series.metric,
        status: "normal",
        sampleCount: validSamples.length,
        requiredBaselineSamples: minBaselineSamples + 1,
      });
      continue;
    }

    let severity: AnomalySeverity = "medium";
    if (
      ratio >= 5 ||
      (series.metric === "function_error_spike" && ratio >= 3) ||
      (baselineMean === 0 && delta >= minAbsoluteDelta * 5)
    ) {
      severity = "critical";
    } else if (ratio >= 3.5) {
      severity = "high";
    }

    const finiteRatio = Number.isFinite(ratio) ? Number(ratio.toFixed(2)) : 99;
    anomalies.push({
      id: `${series.projectId}:${series.metric}:${latest.capturedAt}`,
      projectId: series.projectId,
      projectName: series.projectName,
      provider: series.provider,
      environment: series.environment,
      metric: series.metric,
      severity,
      detectedAt: latest.capturedAt,
      observedValue: latest.value,
      baselineMean: Number(baselineMean.toFixed(2)),
      baselineStdDev: Number(baselineStdDev.toFixed(2)),
      baselineSampleCount: baseline.length,
      ratio: finiteRatio,
      delta: Number(delta.toFixed(2)),
      explanation: `${METRIC_LABELS[series.metric]} detected on ${series.projectName}: latest value ${latest.value} vs baseline mean ${baselineMean.toFixed(1)} (${finiteRatio}x across ${baseline.length} prior samples).`,
    });
  }

  return {
    evaluatedSeriesCount: seriesList.length,
    anomalies: anomalies.sort(
      (a, b) =>
        severityWeight(b.severity) - severityWeight(a.severity) ||
        b.detectedAt.localeCompare(a.detectedAt),
    ),
    suppressed,
  };
}

function severityWeight(severity: AnomalySeverity): number {
  switch (severity) {
    case "critical":
      return 4;
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
  }
}

export function buildGlobalAttentionQueue(input: {
  readonly costs: CostMonitoringSummary;
  readonly anomalies: AnomalyDetectionReport;
  readonly security: readonly AttentionSecurityInput[];
  readonly health: readonly AttentionHealthInput[];
  readonly monthlyCostAlertThresholdUsd?: number;
}): readonly AttentionQueueItem[] {
  const costThreshold = input.monthlyCostAlertThresholdUsd ?? 100;
  const items: AttentionQueueItem[] = [];

  for (const anomaly of input.anomalies.anomalies) {
    items.push({
      id: `anomaly:${anomaly.id}`,
      category: "anomaly",
      severity: anomaly.severity,
      projectId: anomaly.projectId,
      projectName: anomaly.projectName,
      provider: anomaly.provider,
      environment: anomaly.environment,
      title: METRIC_LABELS[anomaly.metric],
      summary: anomaly.explanation,
      detectedAt: anomaly.detectedAt,
      recommendedAction:
        "Inspect recent logs, slow queries, and rate limits for sudden traffic or loop regressions.",
    });
  }

  for (const project of input.costs.projects) {
    if (project.knownMonthlyUsd !== null && project.knownMonthlyUsd >= costThreshold) {
      const sourceNote =
        project.hasProviderBilling && !project.hasEstimates
          ? "provider billing"
          : project.hasProviderBilling
            ? "mixed provider billing & usage estimates"
            : "usage estimates";
      items.push({
        id: `cost:${project.projectId}`,
        category: "cost",
        severity: project.knownMonthlyUsd >= costThreshold * 3 ? "high" : "medium",
        projectId: project.projectId,
        projectName: project.projectName,
        provider: project.provider,
        environment: project.environment,
        title: `Projected monthly spend $${project.knownMonthlyUsd.toFixed(2)}`,
        summary: `Known monthly spend on ${project.projectName} reached $${project.knownMonthlyUsd.toFixed(2)} (${sourceNote}).`,
        detectedAt: input.costs.calculatedAt,
        recommendedAction:
          "Review category breakdown and verify cache TTLs, retention windows, and query/read quotas.",
      });
    }
  }

  for (const sec of input.security) {
    if (sec.criticalFindingsCount > 0 || (sec.securityScore !== null && sec.securityScore < 75)) {
      items.push({
        id: `security:${sec.projectId}`,
        category: "security",
        severity: sec.criticalFindingsCount > 0 ? "critical" : "high",
        projectId: sec.projectId,
        projectName: sec.projectName,
        provider: sec.provider,
        environment: sec.environment,
        title:
          sec.criticalFindingsCount > 0
            ? `${sec.criticalFindingsCount} critical security finding(s)`
            : `Security score ${sec.securityScore}/100`,
        summary: `${sec.projectName} has ${sec.openFindingsCount} open finding(s) requiring operator remediation.`,
        detectedAt: sec.updatedAt ?? input.costs.calculatedAt,
        recommendedAction:
          "Open Security Center to review exposed tables, rules, or storage bucket posture.",
      });
    }
  }

  for (const h of input.health) {
    if (h.status === "degraded" || h.status === "unreachable") {
      items.push({
        id: `health:${h.projectId}`,
        category: "health",
        severity: h.status === "unreachable" ? "critical" : "high",
        projectId: h.projectId,
        projectName: h.projectName,
        provider: h.provider,
        environment: h.environment,
        title: `Provider connection ${h.status}`,
        summary: h.reason ?? `${h.projectName} (${h.provider}) reported ${h.status} health.`,
        detectedAt: h.checkedAt,
        recommendedAction:
          "Run connection test, check provider credentials, and inspect edge/API error logs.",
      });
    }
  }

  return items.sort(
    (a, b) =>
      severityWeight(b.severity) - severityWeight(a.severity) ||
      b.detectedAt.localeCompare(a.detectedAt) ||
      a.id.localeCompare(b.id),
  );
}
