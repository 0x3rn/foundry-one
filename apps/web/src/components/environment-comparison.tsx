"use client";

import { useEffect, useState } from "react";
import type {
  EnvironmentComparisonReport,
  EnvironmentProjectSnapshot,
  LogicalApplicationGroup,
  UnifiedTimelineEvent,
  UnifiedTimelineEventKind,
} from "@foundry/analytics";
import type { EnvironmentName, ProviderName } from "@foundry/types";

interface EnvironmentComparisonProps {
  readonly workspaceId?: string;
}

interface CompareApiPayload {
  readonly logicalApplications: readonly LogicalApplicationGroup[];
  readonly environments: readonly EnvironmentProjectSnapshot[];
  readonly baselineId?: string;
  readonly targetId?: string;
  readonly comparison: EnvironmentComparisonReport | null;
  readonly timeline: readonly UnifiedTimelineEvent[];
}

export function EnvironmentComparison({ workspaceId }: EnvironmentComparisonProps) {
  const [payload, setPayload] = useState<CompareApiPayload | null>(null);
  const [baselineId, setBaselineId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderName | "all">("all");
  const [environmentFilter, setEnvironmentFilter] = useState<EnvironmentName | "all">("all");
  const [kindFilter, setKindFilter] = useState<UnifiedTimelineEventKind | "all">("all");
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams();
    if (workspaceId) params.set("workspaceId", workspaceId);
    if (baselineId) params.set("baselineId", baselineId);
    if (targetId) params.set("targetId", targetId);
    params.set("provider", providerFilter);
    params.set("environment", environmentFilter);
    params.set("kind", kindFilter);

    fetch(`/api/environments/compare?${params.toString()}`)
      .then(async (response) => {
        const body = (await response.json()) as {
          data?: CompareApiPayload;
          error?: { message?: string };
        };
        if (!active) return;
        if (!response.ok || !body.data) {
          setError(body.error?.message ?? "Failed to load cross-provider environment comparison.");
          return;
        }
        setError(null);
        setPayload(body.data);
        if (!baselineId && body.data.baselineId) setBaselineId(body.data.baselineId);
        if (!targetId && body.data.targetId) setTargetId(body.data.targetId);
      })
      .catch(() => {
        if (active) setError("Could not reach the control plane.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [workspaceId, baselineId, targetId, providerFilter, environmentFilter, kindFilter]);

  if (isLoading && !payload) {
    return (
      <section className="foundry-panel">
        <p>Loading cross-provider environment estate…</p>
      </section>
    );
  }

  return (
    <div className="foundry-wizard-form">
      {error ? (
        <p className="foundry-form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="foundry-panel" aria-label="Logical application groups">
        <div className="foundry-panel-header">
          <div>
            <p className="foundry-card-eyebrow">Environments / unified estate</p>
            <h2>Logical applications ({payload?.logicalApplications.length ?? 0})</h2>
          </div>
          <span className="foundry-muted-note">
            Raw connections: {payload?.environments.length ?? 0}
          </span>
        </div>
        {!payload || payload.logicalApplications.length === 0 ? (
          <p>Connect production, staging, or development projects to compare environments.</p>
        ) : (
          <div className="foundry-feature-grid">
            {payload.logicalApplications.map((group) => (
              <div className="foundry-panel" key={group.logicalKey}>
                <p className="foundry-card-eyebrow">{group.providers.join(" + ")}</p>
                <h3>{group.applicationName}</h3>
                <div className="foundry-filter-pills">
                  {group.environments.map((env) => (
                    <button
                      key={env.id}
                      type="button"
                      className={env.id === baselineId || env.id === targetId ? "is-selected" : ""}
                      onClick={() => {
                        if (!baselineId || baselineId === env.id) {
                          setBaselineId(env.id);
                        } else {
                          setTargetId(env.id);
                        }
                      }}
                    >
                      {env.environment} · {env.provider}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {payload && payload.environments.length > 0 ? (
        <section className="foundry-panel" aria-label="Environment drift comparison">
          <div className="foundry-panel-header">
            <div>
              <p className="foundry-card-eyebrow">Side-by-side matrix</p>
              <h2>Environment &amp; provider comparison</h2>
            </div>
            <div className="foundry-wizard-grid">
              <label>
                Baseline
                <select
                  value={baselineId || payload.baselineId || ""}
                  onChange={(event) => setBaselineId(event.target.value)}
                >
                  {payload.environments.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name} ({env.environment} · {env.provider})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Target
                <select
                  value={targetId || payload.targetId || ""}
                  onChange={(event) => setTargetId(event.target.value)}
                >
                  {payload.environments.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name} ({env.environment} · {env.provider})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {payload.comparison ? (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Dimension</th>
                    <th>Comparability</th>
                    <th>Baseline</th>
                    <th>Target</th>
                    <th>Assessment</th>
                  </tr>
                </thead>
                <tbody>
                  {payload.comparison.dimensions.map((dimension) => (
                    <tr key={dimension.key}>
                      <td>
                        <strong>{dimension.label}</strong>
                      </td>
                      <td>
                        <span className="foundry-auth-badge">
                          {dimension.comparability.replace("_", " ")}
                        </span>
                      </td>
                      <td>{dimension.baselineDisplay}</td>
                      <td>{dimension.targetDisplay}</td>
                      <td>
                        {dimension.severity !== "none" ? `[${dimension.severity}] ` : ""}
                        {dimension.summary}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="foundry-panel" aria-label="Unified cross-provider timeline">
        <div className="foundry-panel-header">
          <div>
            <p className="foundry-card-eyebrow">Cross-provider history</p>
            <h2>Unified activity &amp; change timeline</h2>
          </div>
          <div className="foundry-filter-pills">
            <select
              aria-label="Timeline provider filter"
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value as ProviderName | "all")}
            >
              <option value="all">All providers</option>
              <option value="supabase">Supabase</option>
              <option value="firebase">Firebase</option>
            </select>
            <select
              aria-label="Timeline environment filter"
              value={environmentFilter}
              onChange={(event) =>
                setEnvironmentFilter(event.target.value as EnvironmentName | "all")
              }
            >
              <option value="all">All environments</option>
              <option value="production">Production</option>
              <option value="staging">Staging</option>
              <option value="development">Development</option>
            </select>
            <select
              aria-label="Timeline kind filter"
              value={kindFilter}
              onChange={(event) =>
                setKindFilter(event.target.value as UnifiedTimelineEventKind | "all")
              }
            >
              <option value="all">All events</option>
              <option value="audit">Audit</option>
              <option value="alert">Alerts</option>
              <option value="finding">Findings</option>
            </select>
          </div>
        </div>
        {!payload || payload.timeline.length === 0 ? (
          <p>No cross-provider events match the selected filters.</p>
        ) : (
          <div className="foundry-activity-list">
            {payload.timeline.slice(0, 30).map((event) => (
              <div className="foundry-activity-item" key={event.id}>
                <span
                  className={`foundry-activity-dot ${event.severity === "critical" ? "is-warning" : "is-success"}`}
                />
                <div>
                  <strong>
                    [{event.kind}] {event.title}
                  </strong>
                  <span>
                    {event.projectName ?? "Workspace"} · {event.environment ?? "global"} ·{" "}
                    {event.provider ?? "foundry"} · {event.detail}
                  </span>
                </div>
                <time>{event.occurredAt.slice(0, 19).replace("T", " ")}</time>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
