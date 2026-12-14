"use client";

import { useEffect, useState } from "react";
import type {
  AnomalyDetectionReport,
  AttentionQueueItem,
  CostAttributionSource,
  CostMonitoringSummary,
} from "@foundry/analytics";
import {
  DEFAULT_OPERATIONAL_SCALING_POLICY,
  type CacheStrategyMode,
  type OperationalScalingPolicy,
  type ScalingPlanEvaluation,
} from "@foundry/jobs";

interface CostAnomaliesResponse {
  readonly workspace: { readonly id: string; readonly name: string };
  readonly windowDays: number;
  readonly costSummary: CostMonitoringSummary;
  readonly anomalyReport: AnomalyDetectionReport;
  readonly attentionQueue: readonly AttentionQueueItem[];
}

interface ScalingResponse {
  readonly projectId: string;
  readonly projectName: string;
  readonly isDefault: boolean;
  readonly updatedAt: string | null;
  readonly policy: OperationalScalingPolicy;
  readonly evaluation: ScalingPlanEvaluation;
}

interface CostScalingPanelProps {
  readonly workspaceId?: string;
  readonly windowDays: number;
  readonly primaryProjectId?: string;
  readonly primaryProjectName?: string;
  readonly onSelectProject?: (projectId: string) => void;
}

const SOURCE_LABELS: Record<CostAttributionSource, string> = {
  provider_billing: "Provider billing",
  usage_estimate: "Usage estimate",
  unavailable: "Unavailable",
};

function formatUsd(value: number | null): string {
  return value === null ? "Unavailable" : `$${value.toFixed(2)}`;
}

export function CostScalingPanel({
  workspaceId,
  windowDays,
  primaryProjectId,
  primaryProjectName,
  onSelectProject,
}: CostScalingPanelProps) {
  const [costData, setCostData] = useState<CostAnomaliesResponse>();
  const [costError, setCostError] = useState<string>();
  const [isLoadingCosts, setIsLoadingCosts] = useState(true);

  const [policy, setPolicy] = useState<OperationalScalingPolicy>(
    DEFAULT_OPERATIONAL_SCALING_POLICY,
  );
  const [evaluation, setEvaluation] = useState<ScalingPlanEvaluation>();
  const [isDefaultPolicy, setIsDefaultPolicy] = useState(true);
  const [scalingStatus, setScalingStatus] = useState<string>();
  const [scalingError, setScalingError] = useState<string>();
  const [isSavingScaling, setIsSavingScaling] = useState(false);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({ windowDays: String(windowDays) });
    if (workspaceId) params.set("workspaceId", workspaceId);

    fetch(`/api/analytics/costs-anomalies?${params.toString()}`)
      .then(async (res) => {
        const json = (await res.json()) as {
          readonly data?: CostAnomaliesResponse;
          readonly error?: { readonly message?: string };
        };
        if (!res.ok || !json.data) {
          throw new Error(json.error?.message ?? "Failed to load cost and anomaly telemetry.");
        }
        if (!active) return;
        setCostData(json.data);
        setCostError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setCostError(err instanceof Error ? err.message : "Failed to load cost analytics.");
      })
      .finally(() => {
        if (active) setIsLoadingCosts(false);
      });

    return () => {
      active = false;
    };
  }, [workspaceId, windowDays]);

  useEffect(() => {
    if (!primaryProjectId) return;
    let active = true;
    fetch(`/api/projects/${primaryProjectId}/scaling`)
      .then(async (res) => {
        const json = (await res.json()) as {
          readonly data?: ScalingResponse;
          readonly error?: { readonly message?: string };
        };
        if (!res.ok || !json.data) {
          throw new Error(json.error?.message ?? "Failed to load scaling policy.");
        }
        if (!active) return;
        setPolicy(json.data.policy);
        setEvaluation(json.data.evaluation);
        setIsDefaultPolicy(json.data.isDefault);
        setScalingError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setScalingError(err instanceof Error ? err.message : "Unable to load scaling policy.");
      });

    return () => {
      active = false;
    };
  }, [primaryProjectId]);

  async function handleSaveScaling() {
    if (!primaryProjectId) return;
    setIsSavingScaling(true);
    setScalingError(undefined);
    setScalingStatus(undefined);

    try {
      const res = await fetch(`/api/projects/${primaryProjectId}/scaling`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(policy),
      });
      const json = (await res.json()) as {
        readonly data?: ScalingResponse;
        readonly error?: { readonly message?: string };
      };
      if (!res.ok || !json.data) {
        throw new Error(json.error?.message ?? "Failed to save scaling policy.");
      }
      setPolicy(json.data.policy);
      setEvaluation(json.data.evaluation);
      setIsDefaultPolicy(json.data.isDefault);
      setScalingStatus(`Saved operational scaling policy for ${json.data.projectName}.`);
    } catch (err) {
      setScalingError(err instanceof Error ? err.message : "Failed to save scaling policy.");
    } finally {
      setIsSavingScaling(false);
    }
  }

  return (
    <>
      <div className="foundry-security-finding-card">
        <p className="foundry-card-eyebrow">Cost monitoring &amp; source attribution</p>
        <h4>Monthly cost intelligence ({costData?.costSummary.pricingModelVersion ?? "v1"})</h4>
        {isLoadingCosts ? (
          <p>Evaluating provider billing and usage metrics...</p>
        ) : costError || !costData ? (
          <p>{costError ?? "Cost attribution data is not available yet."}</p>
        ) : (
          <>
            <p className="foundry-security-subtitle">
              Provider billing: {formatUsd(costData.costSummary.totals.providerBillingUsd)} · Usage
              estimates: {formatUsd(costData.costSummary.totals.estimatedUsageUsd)} · Combined known
              spend: {formatUsd(costData.costSummary.totals.combinedKnownUsd)} (
              {costData.costSummary.totals.projectsWithUnavailableMetrics} project(s) with
              unavailable categories).
            </p>
            {costData.costSummary.projects.length === 0 ? (
              <p>Connect projects and collect snapshots to populate cost estimates.</p>
            ) : (
              <div className="foundry-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Provider</th>
                      <th>DB/Compute</th>
                      <th>Reads/Writes</th>
                      <th>Storage</th>
                      <th>Bandwidth</th>
                      <th>Functions</th>
                      <th>Known Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {costData.costSummary.projects.map((proj) => (
                      <tr key={proj.projectId}>
                        <td>
                          <button
                            type="button"
                            className="foundry-project-row-button"
                            onClick={() => onSelectProject?.(proj.projectId)}
                          >
                            {proj.projectName}
                          </button>
                        </td>
                        <td>{proj.provider}</td>
                        <td>
                          {formatUsd(proj.categories.databaseCompute.monthlyUsd)} (
                          {SOURCE_LABELS[proj.categories.databaseCompute.source]})
                        </td>
                        <td>
                          {formatUsd(proj.categories.readsWrites.monthlyUsd)} (
                          {SOURCE_LABELS[proj.categories.readsWrites.source]})
                        </td>
                        <td>
                          {formatUsd(proj.categories.storage.monthlyUsd)} (
                          {SOURCE_LABELS[proj.categories.storage.source]})
                        </td>
                        <td>
                          {formatUsd(proj.categories.bandwidth.monthlyUsd)} (
                          {SOURCE_LABELS[proj.categories.bandwidth.source]})
                        </td>
                        <td>
                          {formatUsd(proj.categories.functions.monthlyUsd)} (
                          {SOURCE_LABELS[proj.categories.functions.source]})
                        </td>
                        <td>{formatUsd(proj.knownMonthlyUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {costData ? (
        <div className="foundry-security-finding-card">
          <p className="foundry-card-eyebrow">Baseline-gated anomalies &amp; attention queue</p>
          <h4>
            Workspace attention queue ({costData.attentionQueue.length} item(s) ·{" "}
            {costData.anomalyReport.anomalies.length} spike(s) detected)
          </h4>
          <p className="foundry-security-subtitle">
            Evaluated {costData.anomalyReport.evaluatedSeriesCount} historical metric series;
            anomalies require at least 5 baseline snapshots before firing.
          </p>
          {costData.attentionQueue.length === 0 ? (
            <p>No active cost, anomaly, security, or provider health issues need attention.</p>
          ) : (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Severity</th>
                    <th>Category</th>
                    <th>Project</th>
                    <th>Issue</th>
                    <th>Recommended action</th>
                  </tr>
                </thead>
                <tbody>
                  {costData.attentionQueue.map((item) => (
                    <tr key={item.id}>
                      <td>{item.severity}</td>
                      <td>{item.category}</td>
                      <td>
                        <button
                          type="button"
                          className="foundry-project-row-button"
                          onClick={() => onSelectProject?.(item.projectId)}
                        >
                          {item.projectName}
                        </button>
                      </td>
                      <td>
                        <strong>{item.title}</strong> — {item.summary}
                      </td>
                      <td>{item.recommendedAction}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {primaryProjectId ? (
        <div className="foundry-security-finding-card">
          <p className="foundry-card-eyebrow">
            Operational scaling controls · {isDefaultPolicy ? "default policy" : "custom policy"}
          </p>
          <h4>{primaryProjectName ?? primaryProjectId} concurrency, retention &amp; limits</h4>
          {scalingError ? (
            <div className="foundry-database-alert is-error" role="alert">
              <span>{scalingError}</span>
            </div>
          ) : null}
          {scalingStatus ? (
            <div className="foundry-database-alert is-success" role="status">
              <span>{scalingStatus}</span>
            </div>
          ) : null}
          {evaluation?.warnings.length ? (
            <div className="foundry-database-alert is-warning" role="status">
              <span>{evaluation.warnings.join(" ")}</span>
            </div>
          ) : null}
          <div className="foundry-analytics-controls">
            <label>
              Metric job concurrency
              <input
                type="number"
                min={1}
                max={20}
                value={policy.jobConcurrency.metricCollection}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    jobConcurrency: {
                      ...prev.jobConcurrency,
                      metricCollection: Number(e.target.value) || 1,
                    },
                  }))
                }
              />
            </label>
            <label>
              Metric retention (days)
              <input
                type="number"
                min={7}
                max={365}
                value={policy.retentionDays.metricSnapshots}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    retentionDays: {
                      ...prev.retentionDays,
                      metricSnapshots: Number(e.target.value) || 7,
                    },
                  }))
                }
              />
            </label>
            <label>
              Log retention (days)
              <input
                type="number"
                min={1}
                max={90}
                value={policy.retentionDays.logEntries}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    retentionDays: {
                      ...prev.retentionDays,
                      logEntries: Number(e.target.value) || 1,
                    },
                  }))
                }
              />
            </label>
            <label>
              Cache strategy
              <select
                value={policy.cacheStrategy.mode}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    cacheStrategy: {
                      ...prev.cacheStrategy,
                      mode: e.target.value as CacheStrategyMode,
                    },
                  }))
                }
              >
                <option value="hybrid">Hybrid (Memory + Cloudflare KV)</option>
                <option value="cloudflare_kv">Cloudflare KV</option>
                <option value="workers_cache">Workers Cache API</option>
                <option value="memory">Memory only</option>
              </select>
            </label>
            <label>
              Supabase RPM limit
              <input
                type="number"
                min={10}
                max={6000}
                value={policy.providerRateLimits.supabaseRequestsPerMinute}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    providerRateLimits: {
                      ...prev.providerRateLimits,
                      supabaseRequestsPerMinute: Number(e.target.value) || 10,
                    },
                  }))
                }
              />
            </label>
            <label>
              Firebase RPM limit
              <input
                type="number"
                min={10}
                max={6000}
                value={policy.providerRateLimits.firebaseRequestsPerMinute}
                onChange={(e) =>
                  setPolicy((prev) => ({
                    ...prev,
                    providerRateLimits: {
                      ...prev.providerRateLimits,
                      firebaseRequestsPerMinute: Number(e.target.value) || 10,
                    },
                  }))
                }
              />
            </label>
            <button
              type="button"
              className="foundry-button foundry-button-primary"
              disabled={isSavingScaling}
              onClick={() => void handleSaveScaling()}
            >
              {isSavingScaling ? "Saving policy..." : "Save scaling policy"}
            </button>
          </div>
          {evaluation ? (
            <p className="foundry-security-subtitle">
              Peak concurrent provider calls: {evaluation.peakConcurrentProviderCalls} · Storage
              footprint tier: {evaluation.storageFootprintTier}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
