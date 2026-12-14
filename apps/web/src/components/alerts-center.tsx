"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { AlertConditionKind } from "@foundry/analytics";
import type { AlertSeverity, NotificationChannel, WorkspaceRole } from "@foundry/types";

interface AlertRuleView {
  readonly id: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly name: string;
  readonly severity: AlertSeverity;
  readonly enabled: boolean;
  readonly condition: {
    readonly kind: AlertConditionKind;
    readonly threshold?: number;
    readonly channels: readonly NotificationChannel[];
    readonly webhookUrl?: string;
  };
}

interface NotificationView {
  readonly id: string;
  readonly channel: NotificationChannel;
  readonly status: "pending" | "delivered" | "failed";
  readonly summary: string;
  readonly errorMessage?: string;
  readonly acknowledged: boolean;
  readonly createdAt: string;
}

interface AlertsPayload {
  readonly workspace: {
    readonly id: string;
    readonly name: string;
    readonly actorRole: WorkspaceRole;
  };
  readonly projects: readonly {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
  }[];
  readonly rules: readonly AlertRuleView[];
  readonly notifications: readonly NotificationView[];
}

interface AlertsCenterProps {
  readonly workspaceId?: string;
}

export function AlertsCenter({ workspaceId }: AlertsCenterProps) {
  const [payload, setPayload] = useState<AlertsPayload>();
  const [isLoading, setIsLoading] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [severity, setSeverity] = useState<AlertSeverity>("high");
  const [kind, setKind] = useState<AlertConditionKind>("security_critical_finding");
  const [threshold, setThreshold] = useState("1");
  const [channel, setChannel] = useState<NotificationChannel>("inbox");
  const [webhookUrl, setWebhookUrl] = useState("");

  useEffect(() => {
    let active = true;
    const params = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    fetch(`/api/alerts${params}`)
      .then(async (res) => {
        const json = (await res.json()) as {
          readonly data?: AlertsPayload;
          readonly error?: { readonly message?: string };
        };
        if (!res.ok || !json.data) {
          throw new Error(json.error?.message ?? "Unable to load alerts.");
        }
        if (!active) return;
        setPayload(json.data);
        setError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Unable to load alerts.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [workspaceId]);

  async function reload() {
    const params = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    const res = await fetch(`/api/alerts${params}`);
    const json = (await res.json()) as { readonly data?: AlertsPayload };
    if (res.ok && json.data) setPayload(json.data);
  }

  async function handleCreateRule(event: FormEvent) {
    event.preventDefault();
    setIsBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const channels: NotificationChannel[] = channel === "inbox" ? ["inbox"] : ["inbox", channel];
      const res = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "create-rule",
          ...(workspaceId ? { workspaceId } : {}),
          ...(projectId ? { projectId } : {}),
          name,
          severity,
          condition: {
            kind,
            threshold: Number(threshold) || 1,
            channels,
            ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
          },
        }),
      });
      const json = (await res.json()) as { readonly error?: { readonly message?: string } };
      if (!res.ok) throw new Error(json.error?.message ?? "Failed to create alert rule.");
      setName("");
      setWebhookUrl("");
      await reload();
      setNotice("Alert rule created.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create alert rule.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleEvaluateNow() {
    setIsBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const res = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "evaluate-rules",
          ...(workspaceId ? { workspaceId } : {}),
        }),
      });
      const json = (await res.json()) as {
        readonly data?: {
          readonly evaluation: {
            readonly evaluatedRules: number;
            readonly triggeredCount: number;
            readonly deliveredCount: number;
            readonly failedDeliveries: number;
          };
        };
        readonly error?: { readonly message?: string };
      };
      if (!res.ok || !json.data) throw new Error(json.error?.message ?? "Evaluation failed.");
      await reload();
      const ev = json.data.evaluation;
      setNotice(
        `Evaluated ${ev.evaluatedRules} rule(s): ${ev.triggeredCount} triggered, ${ev.deliveredCount} delivered, ${ev.failedDeliveries} failed.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to evaluate alert rules.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleAcknowledge(notificationId: string) {
    await fetch("/api/alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "acknowledge-notification",
        ...(workspaceId ? { workspaceId } : {}),
        notificationId,
      }),
    });
    await reload();
  }

  if (isLoading) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-empty foundry-database-empty-inset">
          Loading Alerts &amp; Notification Inbox...
        </div>
      </div>
    );
  }

  return (
    <div className="foundry-security-shell">
      <div className="foundry-security-header">
        <div>
          <p className="foundry-card-eyebrow">Alerts &amp; Notifications</p>
          <h3>{payload?.workspace.name ?? "Workspace"} alert rules &amp; inbox</h3>
          <p className="foundry-security-subtitle">
            Alert evaluation is deduplicated by cooldown; delivery failures are tracked separately
            so alert state is never lost.
          </p>
        </div>
        <button
          type="button"
          className="foundry-button foundry-button-primary"
          disabled={isBusy}
          onClick={() => void handleEvaluateNow()}
        >
          Evaluate rules now
        </button>
      </div>

      {notice ? (
        <div className="foundry-database-alert is-success" role="status">
          <span>{notice}</span>
        </div>
      ) : null}
      {error ? (
        <div className="foundry-database-alert is-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      <form className="foundry-security-builder-form" onSubmit={handleCreateRule}>
        <div className="foundry-security-builder-grid">
          <label>
            Rule name
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Critical RLS finding detected"
              required
            />
          </label>
          <label>
            Scope project
            <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
              <option value="">All workspace projects</option>
              {(payload?.projects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.environment})
                </option>
              ))}
            </select>
          </label>
          <label>
            Condition
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as AlertConditionKind)}
            >
              <option value="security_critical_finding">Critical security findings</option>
              <option value="security_score_below">Security score below</option>
              <option value="database_bytes_above">Database bytes above</option>
              <option value="storage_bytes_above">Storage bytes above</option>
              <option value="function_error_rate_above">Function error rate above %</option>
              <option value="auth_failures_above">Auth failures spike</option>
              <option value="connection_unhealthy">Project disconnection / expired</option>
              <option value="backup_failed">Backup failure</option>
            </select>
          </label>
          <label>
            Threshold
            <input
              value={threshold}
              onChange={(event) => setThreshold(event.target.value)}
              type="number"
            />
          </label>
          <label>
            Severity
            <select
              value={severity}
              onChange={(event) => setSeverity(event.target.value as AlertSeverity)}
            >
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </label>
          <label>
            Delivery channel
            <select
              value={channel}
              onChange={(event) => setChannel(event.target.value as NotificationChannel)}
            >
              <option value="inbox">Internal inbox only</option>
              <option value="slack">Slack webhook</option>
              <option value="discord">Discord webhook</option>
              <option value="telegram">Telegram webhook</option>
              <option value="webhook">Generic HTTPS webhook</option>
              <option value="email">Email</option>
            </select>
          </label>
        </div>
        {channel === "slack" ||
        channel === "discord" ||
        channel === "telegram" ||
        channel === "webhook" ? (
          <label className="foundry-security-inline-field">
            Destination HTTPS URL
            <input
              value={webhookUrl}
              onChange={(event) => setWebhookUrl(event.target.value)}
              placeholder="https://hooks.slack.com/services/..."
              required
            />
          </label>
        ) : null}
        <div className="foundry-security-builder-actions">
          <button
            type="submit"
            className="foundry-button foundry-button-secondary"
            disabled={isBusy || !name.trim()}
          >
            Create alert rule
          </button>
        </div>
      </form>

      <div className="foundry-security-finding-card">
        <h4>Notification inbox ({payload?.notifications.length ?? 0})</h4>
        {!payload || payload.notifications.length === 0 ? (
          <p>No alert notifications triggered yet.</p>
        ) : (
          <div className="foundry-security-findings-list">
            {payload.notifications.map((item) => (
              <div className="foundry-security-finding-card" key={item.id}>
                <div className="foundry-security-finding-top">
                  <div className="foundry-security-finding-badges">
                    <span className="foundry-auth-badge is-muted">{item.channel}</span>
                    <span
                      className={`foundry-auth-badge ${item.status === "delivered" ? "is-ok" : item.status === "failed" ? "is-danger" : "is-warn"}`}
                    >
                      {item.status}
                    </span>
                    {item.acknowledged ? (
                      <span className="foundry-auth-badge is-ok">acknowledged</span>
                    ) : null}
                  </div>
                  {!item.acknowledged ? (
                    <button
                      type="button"
                      className="foundry-text-button"
                      onClick={() => void handleAcknowledge(item.id)}
                    >
                      Acknowledge
                    </button>
                  ) : null}
                </div>
                <p>{item.summary}</p>
                {item.errorMessage ? (
                  <p className="foundry-security-finding-meta">
                    Delivery error: {item.errorMessage}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="foundry-security-finding-card">
        <h4>Configured rules ({payload?.rules.length ?? 0})</h4>
        {!payload || payload.rules.length === 0 ? (
          <p>No alert rules configured yet.</p>
        ) : (
          <div className="foundry-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Condition</th>
                  <th>Severity</th>
                  <th>Channels</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {payload.rules.map((rule) => (
                  <tr key={rule.id}>
                    <td>{rule.name}</td>
                    <td>{rule.condition.kind}</td>
                    <td>{rule.severity}</td>
                    <td>{rule.condition.channels.join(", ")}</td>
                    <td>{rule.enabled ? "Enabled" : "Paused"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
