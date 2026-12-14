"use client";

import { useEffect, useState } from "react";
import type {
  ErrorGroupEntry,
  FunctionDetailSummary,
  LogQueryResult,
  LogServiceClass,
  LogSeverityLevel,
  NormalizedFunction,
  ObservabilityCapabilities,
  PerformanceSummary,
} from "@foundry/providers-core";
import type { WorkspaceRole } from "@foundry/types";
import { formatBytes, formatCount } from "@/lib/control-center";
import { fetchObservabilityApi, ObservabilityApiError } from "@/lib/observability-api";

interface ObservabilityOverviewPayload {
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
    readonly provider: string;
    readonly actorRole: WorkspaceRole;
  };
  readonly capabilities: ObservabilityCapabilities;
  readonly functionsStatus: "available" | "unavailable";
  readonly functionsReason?: string;
  readonly functions: readonly NormalizedFunction[];
  readonly logs: LogQueryResult;
  readonly errorGroups: readonly ErrorGroupEntry[];
  readonly performance: PerformanceSummary;
}

interface ObservabilityCenterProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly initialTab?: "functions" | "logs" | "errors" | "performance";
}

function formatUtcTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function statusBadgeTone(status: string): string {
  if (status === "active" || status === "available") return "is-ok";
  if (status === "deploying" || status === "partial" || status === "rising") return "is-warn";
  if (status === "failed" || status === "error" || status === "fatal") return "is-danger";
  return "is-muted";
}

export function ObservabilityCenter({
  projectId,
  projectName,
  initialTab = "functions",
}: ObservabilityCenterProps) {
  const [activeTab, setActiveTab] = useState<"functions" | "logs" | "errors" | "performance">(
    initialTab,
  );
  const [overview, setOverview] = useState<ObservabilityOverviewPayload>();
  const [selectedFunctionDetail, setSelectedFunctionDetail] = useState<FunctionDetailSummary>();
  const [logsResult, setLogsResult] = useState<LogQueryResult>();
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [isFilteringLogs, setIsFilteringLogs] = useState(false);
  const [error, setError] = useState<string>();
  const [detailError, setDetailError] = useState<string>();

  const [serviceFilter, setServiceFilter] = useState<LogServiceClass | "all">("all");
  const [severityFilter, setSeverityFilter] = useState<LogSeverityLevel | "all">("all");
  const [searchFilter, setSearchFilter] = useState("");
  const [requestIdFilter, setRequestIdFilter] = useState("");

  useEffect(() => {
    let active = true;
    fetchObservabilityApi<ObservabilityOverviewPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/observability?resource=overview`,
    )
      .then((res) => {
        if (!active) return;
        setOverview(res.data);
        setLogsResult(res.data.logs);
        setError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(
          err instanceof ObservabilityApiError ? err.message : "Unable to load observability data.",
        );
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId]);

  async function inspectFunction(functionId: string) {
    setIsLoadingDetail(true);
    setDetailError(undefined);
    try {
      const res = await fetchObservabilityApi<{ readonly functionDetail: FunctionDetailSummary }>(
        `/api/projects/${encodeURIComponent(projectId)}/observability?resource=function-detail&functionId=${encodeURIComponent(functionId)}`,
      );
      setSelectedFunctionDetail(res.data.functionDetail);
    } catch (err) {
      setDetailError(
        err instanceof ObservabilityApiError ? err.message : "Unable to load function telemetry.",
      );
    } finally {
      setIsLoadingDetail(false);
    }
  }

  async function queryLogs(cursor?: string) {
    setIsFilteringLogs(true);
    try {
      const params = new URLSearchParams({ resource: "logs", limit: "50" });
      if (serviceFilter !== "all") params.set("services", serviceFilter);
      if (severityFilter !== "all") params.set("severities", severityFilter);
      if (searchFilter.trim()) params.set("search", searchFilter.trim());
      if (requestIdFilter.trim()) params.set("requestId", requestIdFilter.trim());
      if (cursor) params.set("cursor", cursor);

      const res = await fetchObservabilityApi<{ readonly logs: LogQueryResult }>(
        `/api/projects/${encodeURIComponent(projectId)}/observability?${params.toString()}`,
      );
      setLogsResult(res.data.logs);
    } catch (err) {
      setDetailError(err instanceof ObservabilityApiError ? err.message : "Failed to query logs.");
    } finally {
      setIsFilteringLogs(false);
    }
  }

  if (isLoading) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-empty foundry-database-empty-inset">
          Loading Functions &amp; Observability for {projectName}...
        </div>
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-alert is-error" role="alert">
          <strong>Observability unavailable</strong>
          <span>{error ?? "Unable to load telemetry."}</span>
        </div>
      </div>
    );
  }

  const activeLogs = logsResult ?? overview.logs;

  return (
    <div className="foundry-security-shell">
      <div className="foundry-security-header">
        <div>
          <p className="foundry-card-eyebrow">
            Observability &amp; Runtime · {overview.project.provider}
          </p>
          <h3>{projectName} functions, logs &amp; performance</h3>
          <p className="foundry-security-subtitle">
            Secrets and bearer tokens are scrubbed before display. Unavailable provider telemetry is
            labeled explicitly rather than fabricated.
          </p>
        </div>
      </div>

      {detailError ? (
        <div className="foundry-database-alert is-error" role="alert">
          <span>{detailError}</span>
        </div>
      ) : null}

      <div className="foundry-project-surface-tabs" role="tablist" aria-label="Observability views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "functions"}
          className={activeTab === "functions" ? "is-active" : ""}
          onClick={() => setActiveTab("functions")}
        >
          Functions ({overview.functions.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "logs"}
          className={activeTab === "logs" ? "is-active" : ""}
          onClick={() => setActiveTab("logs")}
        >
          Logs ({activeLogs.items.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "errors"}
          className={activeTab === "errors" ? "is-active" : ""}
          onClick={() => setActiveTab("errors")}
        >
          Recurring Errors ({overview.errorGroups.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "performance"}
          className={activeTab === "performance" ? "is-active" : ""}
          onClick={() => setActiveTab("performance")}
        >
          Performance &amp; Queries
        </button>
      </div>

      {activeTab === "functions" ? (
        <div className="foundry-obs-functions-grid">
          {overview.functionsStatus !== "available" ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              {overview.functionsReason ??
                "Edge Function metadata requires a Supabase Management API token."}
            </div>
          ) : overview.functions.length === 0 ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              No Edge Functions deployed on {projectName}.
            </div>
          ) : (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Function</th>
                    <th>Status</th>
                    <th>Runtime</th>
                    <th>Version</th>
                    <th>JWT Verify</th>
                    <th>Updated</th>
                    <th>Inspect</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.functions.map((fn) => (
                    <tr key={fn.id}>
                      <td>
                        <code>{fn.slug ?? fn.name}</code>
                      </td>
                      <td>
                        <span className={`foundry-auth-badge ${statusBadgeTone(fn.status)}`}>
                          {fn.status}
                        </span>
                      </td>
                      <td>{fn.runtime ?? "—"}</td>
                      <td>{fn.version ?? "—"}</td>
                      <td>{fn.verifyJwt === undefined ? "—" : fn.verifyJwt ? "On" : "Off"}</td>
                      <td>{formatUtcTimestamp(fn.updatedAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="foundry-text-button"
                          disabled={isLoadingDetail}
                          onClick={() => void inspectFunction(fn.slug ?? fn.id)}
                        >
                          Details →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {selectedFunctionDetail ? (
            <div className="foundry-security-finding-card">
              <div className="foundry-security-finding-top">
                <h4>
                  Function:{" "}
                  <code>{selectedFunctionDetail.slug ?? selectedFunctionDetail.name}</code>
                </h4>
                <span
                  className={`foundry-auth-badge ${statusBadgeTone(selectedFunctionDetail.metricsStatus)}`}
                >
                  metrics: {selectedFunctionDetail.metricsStatus}
                </span>
              </div>
              <div className="foundry-storage-kpi-row">
                <div className="foundry-storage-kpi-card">
                  <span>Invocations (window)</span>
                  <strong>{formatCount(selectedFunctionDetail.invocations24h ?? undefined)}</strong>
                </div>
                <div className="foundry-storage-kpi-card">
                  <span>Errors</span>
                  <strong>{formatCount(selectedFunctionDetail.errorCount24h ?? undefined)}</strong>
                </div>
                <div className="foundry-storage-kpi-card">
                  <span>Avg latency</span>
                  <strong>
                    {selectedFunctionDetail.avgLatencyMs !== null
                      ? `${selectedFunctionDetail.avgLatencyMs} ms`
                      : "Unavailable"}
                  </strong>
                </div>
                <div className="foundry-storage-kpi-card">
                  <span>P95 latency</span>
                  <strong>
                    {selectedFunctionDetail.p95LatencyMs !== null
                      ? `${selectedFunctionDetail.p95LatencyMs} ms`
                      : "Unavailable"}
                  </strong>
                </div>
              </div>
              {selectedFunctionDetail.metricsReason ? (
                <p>{selectedFunctionDetail.metricsReason}</p>
              ) : null}
              {selectedFunctionDetail.recentLogs.length > 0 ? (
                <div className="foundry-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Timestamp</th>
                        <th>Severity</th>
                        <th>Status</th>
                        <th>Message</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedFunctionDetail.recentLogs.slice(0, 10).map((log) => (
                        <tr key={log.id}>
                          <td>{formatUtcTimestamp(log.timestamp)}</td>
                          <td>{log.severity}</td>
                          <td>{log.statusCode ?? "—"}</td>
                          <td>{log.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTab === "logs" ? (
        <div className="foundry-security-findings-panel">
          <div className="foundry-security-filters">
            <input
              value={searchFilter}
              onChange={(event) => setSearchFilter(event.target.value)}
              placeholder="Search log message or path..."
              aria-label="Search logs"
            />
            <input
              value={requestIdFilter}
              onChange={(event) => setRequestIdFilter(event.target.value)}
              placeholder="Request ID..."
              aria-label="Filter by request ID"
            />
            <select
              aria-label="Filter by service"
              value={serviceFilter}
              onChange={(event) => setServiceFilter(event.target.value as LogServiceClass | "all")}
            >
              <option value="all">All services</option>
              <option value="api">API</option>
              <option value="database">Database</option>
              <option value="auth">Auth</option>
              <option value="storage">Storage</option>
              <option value="functions">Functions</option>
              <option value="system">System</option>
            </select>
            <select
              aria-label="Filter by severity"
              value={severityFilter}
              onChange={(event) =>
                setSeverityFilter(event.target.value as LogSeverityLevel | "all")
              }
            >
              <option value="all">All severities</option>
              <option value="fatal">Fatal</option>
              <option value="error">Error</option>
              <option value="warn">Warn</option>
              <option value="info">Info</option>
              <option value="debug">Debug</option>
            </select>
            <button
              type="button"
              className="foundry-button foundry-button-secondary"
              disabled={isFilteringLogs}
              onClick={() => void queryLogs()}
            >
              {isFilteringLogs ? "Loading..." : "Apply filters"}
            </button>
          </div>

          {activeLogs.status === "unavailable" ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              {activeLogs.reason ?? "Provider logs are unavailable for this connection."}
            </div>
          ) : activeLogs.items.length === 0 ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              No log entries matched the current window and filters.
            </div>
          ) : (
            <>
              {activeLogs.redactedCount > 0 ? (
                <p className="foundry-security-subtitle">
                  Scrubbed {activeLogs.redactedCount} secret/token pattern(s) before display.
                </p>
              ) : null}
              <div className="foundry-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Service</th>
                      <th>Severity</th>
                      <th>Status</th>
                      <th>Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeLogs.items.map((log) => (
                      <tr key={log.id}>
                        <td>{formatUtcTimestamp(log.timestamp)}</td>
                        <td>{log.service}</td>
                        <td>
                          <span className={`foundry-auth-badge ${statusBadgeTone(log.severity)}`}>
                            {log.severity}
                          </span>
                        </td>
                        <td>{log.statusCode ?? "—"}</td>
                        <td>{log.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {activeLogs.nextCursor ? (
                <div className="foundry-security-builder-actions">
                  <button
                    type="button"
                    className="foundry-button foundry-button-secondary"
                    disabled={isFilteringLogs}
                    onClick={() => void queryLogs(activeLogs.nextCursor)}
                  >
                    Next page →
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {activeTab === "errors" ? (
        <div className="foundry-security-findings-list">
          {overview.errorGroups.length === 0 ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              No recurring error signatures detected in the inspected log window.
            </div>
          ) : (
            overview.errorGroups.map((group) => (
              <article className="foundry-security-finding-card" key={group.signature}>
                <div className="foundry-security-finding-top">
                  <div className="foundry-security-finding-badges">
                    <span className="foundry-auth-badge is-danger">{group.severity}</span>
                    <span className="foundry-auth-badge is-muted">{group.service}</span>
                    <span className={`foundry-auth-badge ${statusBadgeTone(group.trend)}`}>
                      trend: {group.trend}
                    </span>
                  </div>
                  <code>{group.signature}</code>
                </div>
                <h4>{group.sampleMessage}</h4>
                <p className="foundry-security-finding-meta">
                  Occurrences: {group.occurrences} · First seen:{" "}
                  {formatUtcTimestamp(group.firstSeenAt)} · Last seen:{" "}
                  {formatUtcTimestamp(group.lastSeenAt)}
                  {group.sampleResource ? ` · Resource: ${group.sampleResource}` : ""}
                </p>
              </article>
            ))
          )}
        </div>
      ) : null}

      {activeTab === "performance" ? (
        <div className="foundry-obs-performance-panel">
          {overview.performance.reason ? (
            <div className="foundry-database-alert is-warn" role="status">
              <span>{overview.performance.reason}</span>
            </div>
          ) : null}
          <div className="foundry-storage-kpi-row">
            <div className="foundry-storage-kpi-card">
              <span>Cache hit ratio</span>
              <strong>
                {overview.performance.cacheHitRatio !== null
                  ? `${overview.performance.cacheHitRatio}%`
                  : "Unavailable"}
              </strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Connections</span>
              <strong>
                {overview.performance.activeConnections !== null
                  ? `${overview.performance.activeConnections}${
                      overview.performance.maxConnections !== null
                        ? ` / ${overview.performance.maxConnections}`
                        : ""
                    }`
                  : "Unavailable"}
              </strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Long tx (&gt;5s) / Blocked</span>
              <strong>
                {overview.performance.longRunningTransactions !== null
                  ? `${overview.performance.longRunningTransactions} / ${overview.performance.blockedLocks ?? 0}`
                  : "Unavailable"}
              </strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>API / Fn avg latency</span>
              <strong>
                {overview.performance.apiAvgLatencyMs !== null ||
                overview.performance.functionAvgLatencyMs !== null
                  ? `${overview.performance.apiAvgLatencyMs ?? "—"} ms / ${overview.performance.functionAvgLatencyMs ?? "—"} ms`
                  : "Unavailable"}
              </strong>
            </div>
          </div>

          {overview.performance.slowQueries.length > 0 ? (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Query preview (redacted)</th>
                    <th>Calls</th>
                    <th>Mean (ms)</th>
                    <th>Max (ms)</th>
                    <th>Rows</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.performance.slowQueries.map((q) => (
                    <tr key={q.queryFingerprint}>
                      <td>
                        <code>{q.queryPreview}</code>
                      </td>
                      <td>{q.calls}</td>
                      <td>{q.meanTimeMs}</td>
                      <td>{q.maxTimeMs}</td>
                      <td>{q.rows}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {overview.performance.tableSizes.length > 0 ? (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Table</th>
                    <th>Total size</th>
                    <th>Index size</th>
                    <th>Index usage %</th>
                    <th>Idx / Seq scans</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.performance.tableSizes.map((t) => (
                    <tr key={`${t.schema}.${t.table}`}>
                      <td>
                        <code>
                          {t.schema}.{t.table}
                        </code>
                      </td>
                      <td>{formatBytes(t.totalBytes)}</td>
                      <td>{formatBytes(t.indexBytes)}</td>
                      <td>{t.indexUsageRatio !== null ? `${t.indexUsageRatio}%` : "—"}</td>
                      <td>
                        {t.idxScan} / {t.seqScan}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
