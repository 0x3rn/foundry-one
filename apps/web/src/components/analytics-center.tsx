"use client";

import { useEffect, useState } from "react";
import type { CrossProjectAnalyticsSummary } from "@foundry/analytics";
import { CostScalingPanel } from "@/components/cost-scaling-panel";
import { formatBytes, formatCount } from "@/lib/control-center";

interface ScheduleEntry {
  readonly id: string;
  readonly cron: string;
  readonly description: string;
}

interface AnalyticsResponseData {
  readonly workspace: { readonly id: string; readonly name: string };
  readonly cacheHit: boolean;
  readonly schedules: readonly ScheduleEntry[];
  readonly summary: CrossProjectAnalyticsSummary;
}

interface AnalyticsCenterProps {
  readonly workspaceId?: string;
  readonly onSelectProject?: (projectId: string) => void;
}

export function AnalyticsCenter({ workspaceId, onSelectProject }: AnalyticsCenterProps) {
  const [windowDays, setWindowDays] = useState<number>(30);
  const [payload, setPayload] = useState<AnalyticsResponseData>();
  const [isLoading, setIsLoading] = useState(true);
  const [isCollecting, setIsCollecting] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({ windowDays: String(windowDays) });
    if (workspaceId) params.set("workspaceId", workspaceId);

    fetch(`/api/analytics?${params.toString()}`)
      .then(async (res) => {
        const json = (await res.json()) as {
          readonly data?: AnalyticsResponseData;
          readonly error?: { readonly message?: string };
        };
        if (!res.ok || !json.data) {
          throw new Error(json.error?.message ?? "Failed to load cross-project analytics.");
        }
        if (!active) return;
        setPayload(json.data);
        setError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load analytics.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [workspaceId, windowDays]);

  async function refreshAnalytics(bypassCache: boolean) {
    const params = new URLSearchParams({
      windowDays: String(windowDays),
      ...(bypassCache ? { refresh: "true" } : {}),
    });
    if (workspaceId) params.set("workspaceId", workspaceId);
    const res = await fetch(`/api/analytics?${params.toString()}`);
    const json = (await res.json()) as {
      readonly data?: AnalyticsResponseData;
      readonly error?: { readonly message?: string };
    };
    if (!res.ok || !json.data) {
      throw new Error(json.error?.message ?? "Failed to refresh analytics.");
    }
    setPayload(json.data);
  }

  async function handleCollectSnapshots() {
    setIsCollecting(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const res = await fetch("/api/analytics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "collect-snapshots",
          ...(workspaceId ? { workspaceId } : {}),
          intervalMinutes: 15,
        }),
      });
      const json = (await res.json()) as {
        readonly data?: {
          readonly collection: {
            readonly processedProjects: number;
            readonly insertedSnapshots: number;
            readonly skippedDuplicates: number;
          };
        };
        readonly error?: { readonly message?: string };
      };
      if (!res.ok || !json.data) {
        throw new Error(json.error?.message ?? "Snapshot collection failed.");
      }
      await refreshAnalytics(true);
      setNotice(
        `Collected snapshots across ${json.data.collection.processedProjects} project(s): ${json.data.collection.insertedSnapshots} inserted, ${json.data.collection.skippedDuplicates} deduplicated.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Snapshot collection failed.");
    } finally {
      setIsCollecting(false);
    }
  }

  async function handleToggleFavorite(projectId: string, favorite: boolean) {
    try {
      const res = await fetch("/api/analytics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "toggle-favorite",
          ...(workspaceId ? { workspaceId } : {}),
          projectId,
          favorite,
        }),
      });
      if (res.ok) {
        await refreshAnalytics(true);
      }
    } catch {
      // Non-fatal UI action failure
    }
  }

  if (isLoading) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-empty foundry-database-empty-inset">
          Loading cross-project analytics...
        </div>
      </div>
    );
  }

  if (error || !payload) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-alert is-error" role="alert">
          <span>{error ?? "Unable to load workspace analytics."}</span>
        </div>
      </div>
    );
  }

  const { summary } = payload;

  return (
    <div className="foundry-security-shell">
      <div className="foundry-security-header">
        <div>
          <p className="foundry-card-eyebrow">
            Cross-project analytics · {payload.cacheHit ? "cached" : "live query"}
          </p>
          <h3>{payload.workspace.name} estate intelligence</h3>
          <p className="foundry-security-subtitle">
            Logical application totals deduplicate multi-environment connections; historical growth
            uses persisted snapshots only.
          </p>
        </div>
        <div className="foundry-security-finding-actions">
          <select
            aria-label="Analytics time window"
            value={windowDays}
            onChange={(event) => setWindowDays(Number(event.target.value))}
          >
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <button
            type="button"
            className="foundry-button foundry-button-primary"
            disabled={isCollecting}
            onClick={() => void handleCollectSnapshots()}
          >
            {isCollecting ? "Collecting..." : "Collect snapshots now"}
          </button>
        </div>
      </div>

      {notice ? (
        <div className="foundry-database-alert is-success" role="status">
          <span>{notice}</span>
        </div>
      ) : null}

      <div className="foundry-storage-kpi-row">
        <div className="foundry-storage-kpi-card">
          <span>Logical apps / raw projects</span>
          <strong>
            {summary.totals.logicalApplications} / {summary.totals.rawProjects}
          </strong>
          <small>
            Supabase {summary.totals.providerSplit.supabase} · Firebase{" "}
            {summary.totals.providerSplit.firebase}
          </small>
        </div>
        <div className="foundry-storage-kpi-card">
          <span>Total managed users</span>
          <strong>{formatCount(summary.totals.totalUsers ?? undefined)}</strong>
          <small>deduplicated across environments</small>
        </div>
        <div className="foundry-storage-kpi-card">
          <span>DB / Storage footprint</span>
          <strong>
            {formatBytes(summary.totals.totalDatabaseBytes ?? undefined)} /{" "}
            {formatBytes(summary.totals.totalStorageBytes ?? undefined)}
          </strong>
          <small>persisted snapshot totals</small>
        </div>
        <div className="foundry-storage-kpi-card">
          <span>Avg security / Open findings</span>
          <strong>
            {summary.totals.averageSecurityScore !== null
              ? `${summary.totals.averageSecurityScore}/100`
              : "—"}{" "}
            · {summary.totals.openFindings}
          </strong>
          <small>{summary.totals.criticalFindings} critical</small>
        </div>
      </div>

      <div className="foundry-security-finding-card">
        <h4>Project comparison</h4>
        {summary.comparisonRows.length === 0 ? (
          <p>No projects in workspace yet.</p>
        ) : (
          <div className="foundry-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fav</th>
                  <th>Project</th>
                  <th>Provider</th>
                  <th>Env</th>
                  <th>Users</th>
                  <th>DB size</th>
                  <th>Storage</th>
                  <th>Security</th>
                  <th>Open findings</th>
                </tr>
              </thead>
              <tbody>
                {summary.comparisonRows.map((row) => (
                  <tr key={row.projectId}>
                    <td>
                      <button
                        type="button"
                        className="foundry-text-button"
                        aria-label={row.isFavorite ? "Unfavorite project" : "Favorite project"}
                        onClick={() => void handleToggleFavorite(row.projectId, !row.isFavorite)}
                      >
                        {row.isFavorite ? "★" : "☆"}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="foundry-project-row-button"
                        onClick={() => onSelectProject?.(row.projectId)}
                      >
                        {row.projectName}
                      </button>
                    </td>
                    <td>{row.provider}</td>
                    <td>{row.environment}</td>
                    <td>{formatCount(row.users ?? undefined)}</td>
                    <td>{formatBytes(row.databaseBytes ?? undefined)}</td>
                    <td>{formatBytes(row.storageBytes ?? undefined)}</td>
                    <td>{row.securityScore !== null ? `${row.securityScore}/100` : "—"}</td>
                    <td>{row.openFindings}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="foundry-security-finding-card">
        <h4>Historical growth snapshots ({summary.growthSeries.length} days recorded)</h4>
        {summary.growthSeries.length === 0 ? (
          <p>No historical metric snapshots captured in this window yet.</p>
        ) : (
          <div className="foundry-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>UTC Date</th>
                  <th>Users</th>
                  <th>Database</th>
                  <th>Storage</th>
                  <th>Avg Security</th>
                  <th>Snapshots</th>
                </tr>
              </thead>
              <tbody>
                {summary.growthSeries.map((point) => (
                  <tr key={point.date}>
                    <td>{point.date}</td>
                    <td>{formatCount(point.totalUsers ?? undefined)}</td>
                    <td>{formatBytes(point.databaseBytes ?? undefined)}</td>
                    <td>{formatBytes(point.storageBytes ?? undefined)}</td>
                    <td>{point.securityScore !== null ? `${point.securityScore}/100` : "—"}</td>
                    <td>{point.snapshotsCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <CostScalingPanel
        workspaceId={workspaceId}
        windowDays={windowDays}
        primaryProjectId={summary.comparisonRows[0]?.projectId}
        primaryProjectName={summary.comparisonRows[0]?.projectName}
        onSelectProject={onSelectProject}
      />
    </div>
  );
}
