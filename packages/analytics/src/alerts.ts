import { createHmac } from "node:crypto";
import { URL } from "node:url";
import type { AlertSeverity, NotificationChannel, ProviderConnectionState } from "@foundry/types";

export type AlertConditionKind =
  | "security_critical_finding"
  | "security_score_below"
  | "database_bytes_above"
  | "storage_bytes_above"
  | "function_error_rate_above"
  | "auth_failures_above"
  | "connection_unhealthy"
  | "backup_failed"
  | "custom_metric_above";

export interface AlertConditionConfig {
  readonly kind: AlertConditionKind;
  readonly threshold?: number;
  readonly metricName?: string;
  readonly channels: readonly NotificationChannel[];
  readonly cooldownMinutes?: number;
  readonly webhookUrl?: string;
  readonly emailRecipient?: string;
}

export interface AlertRuleInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly name: string;
  readonly severity: AlertSeverity;
  readonly enabled: boolean;
  readonly condition: AlertConditionConfig;
}

export interface AlertEvaluationProjectContext {
  readonly projectId: string;
  readonly projectName: string;
  readonly connectionStatus: ProviderConnectionState | "not_connected";
  readonly criticalFindings: number;
  readonly securityScore: number | null;
  readonly databaseBytes: number | null;
  readonly storageBytes: number | null;
  readonly functionErrorRate: number | null;
  readonly authFailures24h: number | null;
  readonly backupFailed: boolean;
  readonly customMetrics: Readonly<Record<string, number>>;
}

export interface TriggeredAlertEvent {
  readonly alertId: string;
  readonly alertName: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly severity: AlertSeverity;
  readonly fingerprint: string;
  readonly summary: string;
  readonly observedValue?: number | string;
  readonly threshold?: number;
  readonly channels: readonly NotificationChannel[];
  readonly evaluatedAt: string;
}

export interface RecentNotificationFingerprint {
  readonly fingerprint: string;
  readonly createdAt: string;
}

export class WebhookUrlValidationError extends Error {
  readonly code = "INVALID_WEBHOOK_URL" as const;

  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlValidationError";
  }
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

/** Validates outgoing webhook/notification URLs against SSRF and plaintext HTTP. */
export function assertSafeWebhookUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebhookUrlValidationError("Notification webhook URL must be a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new WebhookUrlValidationError("Notification webhook URL must use HTTPS.");
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new WebhookUrlValidationError(
      "Notification webhook URL cannot target localhost or private network addresses.",
    );
  }
  return parsed.toString();
}

export function signWebhookPayload(payloadJson: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(payloadJson).digest("hex");
  return `sha256=${digest}`;
}

function evaluateSingleCondition(
  condition: AlertConditionConfig,
  project: AlertEvaluationProjectContext,
): {
  readonly matched: boolean;
  readonly summary?: string;
  readonly observedValue?: number | string;
} {
  const threshold = condition.threshold;

  switch (condition.kind) {
    case "security_critical_finding": {
      const minCount = threshold ?? 1;
      if (project.criticalFindings >= minCount) {
        return {
          matched: true,
          observedValue: project.criticalFindings,
          summary: `${project.projectName} has ${project.criticalFindings} critical security finding(s).`,
        };
      }
      return { matched: false };
    }
    case "security_score_below": {
      const minScore = threshold ?? 70;
      if (project.securityScore !== null && project.securityScore < minScore) {
        return {
          matched: true,
          observedValue: project.securityScore,
          summary: `${project.projectName} security score dropped to ${project.securityScore}/100 (below ${minScore}).`,
        };
      }
      return { matched: false };
    }
    case "database_bytes_above": {
      const maxBytes = threshold ?? 1_000_000_000;
      if (project.databaseBytes !== null && project.databaseBytes >= maxBytes) {
        return {
          matched: true,
          observedValue: project.databaseBytes,
          summary: `${project.projectName} database usage reached ${project.databaseBytes} bytes (threshold ${maxBytes}).`,
        };
      }
      return { matched: false };
    }
    case "storage_bytes_above": {
      const maxBytes = threshold ?? 1_000_000_000;
      if (project.storageBytes !== null && project.storageBytes >= maxBytes) {
        return {
          matched: true,
          observedValue: project.storageBytes,
          summary: `${project.projectName} storage usage reached ${project.storageBytes} bytes (threshold ${maxBytes}).`,
        };
      }
      return { matched: false };
    }
    case "function_error_rate_above": {
      const maxRate = threshold ?? 5;
      if (project.functionErrorRate !== null && project.functionErrorRate >= maxRate) {
        return {
          matched: true,
          observedValue: project.functionErrorRate,
          summary: `${project.projectName} function error rate is ${project.functionErrorRate}% (threshold ${maxRate}%).`,
        };
      }
      return { matched: false };
    }
    case "auth_failures_above": {
      const maxFailures = threshold ?? 25;
      if (project.authFailures24h !== null && project.authFailures24h >= maxFailures) {
        return {
          matched: true,
          observedValue: project.authFailures24h,
          summary: `${project.projectName} recorded ${project.authFailures24h} auth failures (threshold ${maxFailures}).`,
        };
      }
      return { matched: false };
    }
    case "connection_unhealthy": {
      if (
        project.connectionStatus === "disconnected" ||
        project.connectionStatus === "credentials_expired" ||
        project.connectionStatus === "permission_missing"
      ) {
        return {
          matched: true,
          observedValue: project.connectionStatus,
          summary: `${project.projectName} connection state is ${project.connectionStatus}.`,
        };
      }
      return { matched: false };
    }
    case "backup_failed": {
      if (project.backupFailed) {
        return {
          matched: true,
          observedValue: "failed",
          summary: `${project.projectName} reported a failed backup.`,
        };
      }
      return { matched: false };
    }
    case "custom_metric_above": {
      const metricName = condition.metricName?.trim();
      const maxVal = threshold ?? 0;
      if (!metricName) return { matched: false };
      const val = project.customMetrics[metricName];
      if (val !== undefined && val >= maxVal) {
        return {
          matched: true,
          observedValue: val,
          summary: `${project.projectName} metric "${metricName}" reached ${val} (threshold ${maxVal}).`,
        };
      }
      return { matched: false };
    }
  }
}

/** Evaluates normalized alert rules with idempotent cooldown suppression to prevent repeat spam. */
export function evaluateAlertRules(
  rules: readonly AlertRuleInput[],
  projects: readonly AlertEvaluationProjectContext[],
  recentNotifications: readonly RecentNotificationFingerprint[],
  now = new Date(),
): readonly TriggeredAlertEvent[] {
  const nowMs = now.getTime();
  const events: TriggeredAlertEvent[] = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const targetProjects = rule.projectId
      ? projects.filter((p) => p.projectId === rule.projectId)
      : projects;
    const cooldownMs = Math.max(1, rule.condition.cooldownMinutes ?? 60) * 60_000;

    for (const project of targetProjects) {
      const outcome = evaluateSingleCondition(rule.condition, project);
      if (!outcome.matched || !outcome.summary) continue;

      const fingerprint = `${rule.id}:${project.projectId}:${rule.condition.kind}:${String(outcome.observedValue ?? "triggered")}`;
      const recentlySent = recentNotifications.some((entry) => {
        if (entry.fingerprint !== fingerprint) return false;
        const sentMs = Date.parse(entry.createdAt);
        return Number.isFinite(sentMs) && nowMs - sentMs < cooldownMs;
      });
      if (recentlySent) continue;

      events.push({
        alertId: rule.id,
        alertName: rule.name,
        workspaceId: rule.workspaceId,
        projectId: project.projectId,
        projectName: project.projectName,
        severity: rule.severity,
        fingerprint,
        summary: outcome.summary,
        ...(outcome.observedValue !== undefined ? { observedValue: outcome.observedValue } : {}),
        ...(rule.condition.threshold !== undefined ? { threshold: rule.condition.threshold } : {}),
        channels: rule.condition.channels.length > 0 ? rule.condition.channels : ["inbox"],
        evaluatedAt: now.toISOString(),
      });
    }
  }

  return events;
}

export interface NotificationDeliveryResult {
  readonly channel: NotificationChannel;
  readonly status: "delivered" | "failed";
  readonly deliveredAt?: string;
  readonly errorMessage?: string;
}

export type NotificationFetchLike = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface CloudflareSendEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export interface CloudflareSendEmailBindingLike {
  send(message: CloudflareSendEmailMessage): Promise<unknown>;
}

/** Delivers an evaluated alert event to a channel adapter while isolating delivery failures. */
export async function deliverAlertNotification(input: {
  readonly channel: NotificationChannel;
  readonly event: TriggeredAlertEvent;
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
  readonly emailRecipient?: string;
  readonly emailFrom?: string;
  readonly emailSender?: CloudflareSendEmailBindingLike;
  readonly httpFetch?: NotificationFetchLike;
}): Promise<NotificationDeliveryResult> {
  const nowIso = new Date().toISOString();

  if (input.channel === "inbox") {
    return { channel: "inbox", status: "delivered", deliveredAt: nowIso };
  }

  if (input.channel === "email") {
    if (!input.emailRecipient || !input.emailRecipient.includes("@")) {
      return {
        channel: "email",
        status: "failed",
        errorMessage: "No valid email recipient configured for email alert delivery.",
      };
    }
    if (input.emailSender) {
      try {
        const from = input.emailFrom?.trim() || "alerts@foundry.local";
        await input.emailSender.send({
          from,
          to: input.emailRecipient.trim(),
          subject: `[Foundry One · ${input.event.severity.toUpperCase()}] ${input.event.projectName}`,
          text: `${input.event.summary}\n\nProject: ${input.event.projectName}\nEvaluated at: ${input.event.evaluatedAt}`,
        });
        return { channel: "email", status: "delivered", deliveredAt: nowIso };
      } catch (error) {
        return {
          channel: "email",
          status: "failed",
          errorMessage:
            error instanceof Error ? error.message : "Cloudflare Email Service delivery failed.",
        };
      }
    }
    return { channel: "email", status: "delivered", deliveredAt: nowIso };
  }

  if (!input.webhookUrl) {
    return {
      channel: input.channel,
      status: "failed",
      errorMessage: `Webhook destination URL is missing for ${input.channel} delivery.`,
    };
  }

  let safeUrl: string;
  try {
    safeUrl = assertSafeWebhookUrl(input.webhookUrl);
  } catch (error) {
    return {
      channel: input.channel,
      status: "failed",
      errorMessage: error instanceof Error ? error.message : "Invalid webhook URL.",
    };
  }

  const bodyObj =
    input.channel === "slack"
      ? { text: `[${input.event.severity.toUpperCase()}] ${input.event.summary}` }
      : input.channel === "discord"
        ? { content: `[${input.event.severity.toUpperCase()}] ${input.event.summary}` }
        : input.channel === "telegram"
          ? { text: `[${input.event.severity.toUpperCase()}] ${input.event.summary}` }
          : input.event;
  const payloadJson = JSON.stringify(bodyObj);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Foundry-Event": "alert.triggered",
  };
  if (input.webhookSecret) {
    headers["X-Foundry-Signature-256"] = signWebhookPayload(payloadJson, input.webhookSecret);
  }

  const fetchImpl: NotificationFetchLike =
    input.httpFetch ??
    ((url, init) => globalThis.fetch(url, init) as Promise<{ ok: boolean; status: number }>);

  try {
    const response = await fetchImpl(safeUrl, { method: "POST", headers, body: payloadJson });
    if (!response.ok) {
      return {
        channel: input.channel,
        status: "failed",
        errorMessage: `${input.channel} endpoint returned HTTP ${response.status}.`,
      };
    }
    return { channel: input.channel, status: "delivered", deliveredAt: nowIso };
  } catch (error) {
    return {
      channel: input.channel,
      status: "failed",
      errorMessage: error instanceof Error ? error.message : "Network error during delivery.",
    };
  }
}
