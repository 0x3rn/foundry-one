import {
  assertSafeWebhookUrl,
  type AlertConditionConfig,
  type AlertConditionKind,
} from "@foundry/analytics";
import { hasPermission } from "@foundry/security";
import type { AlertSeverity, NotificationChannel, WorkspaceRole } from "@foundry/types";

export class AlertsSearchValidationError extends Error {
  readonly code = "INVALID_ALERTS_SEARCH_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "AlertsSearchValidationError";
  }
}

export interface CommandPaletteAction {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly shortcut?: string;
  readonly targetSurface:
    | "wizard"
    | "database"
    | "authentication"
    | "storage"
    | "observability"
    | "security"
    | "alerts"
    | "analytics";
}

const VALID_SEVERITIES = new Set<AlertSeverity>([
  "critical",
  "high",
  "medium",
  "low",
  "informational",
]);
const VALID_KINDS = new Set<AlertConditionKind>([
  "security_critical_finding",
  "security_score_below",
  "database_bytes_above",
  "storage_bytes_above",
  "function_error_rate_above",
  "auth_failures_above",
  "connection_unhealthy",
  "backup_failed",
  "custom_metric_above",
]);
const VALID_CHANNELS = new Set<NotificationChannel>([
  "inbox",
  "email",
  "slack",
  "discord",
  "telegram",
  "webhook",
]);

export type ParsedAlertsPostRequest =
  | {
      readonly operation: "create-rule";
      readonly workspaceId?: string;
      readonly projectId?: string;
      readonly name: string;
      readonly severity: AlertSeverity;
      readonly condition: AlertConditionConfig;
    }
  | {
      readonly operation: "evaluate-rules";
      readonly workspaceId?: string;
    }
  | {
      readonly operation: "acknowledge-notification";
      readonly workspaceId?: string;
      readonly notificationId: string;
    };

export async function parseAlertsPostRequest(request: Request): Promise<ParsedAlertsPostRequest> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new AlertsSearchValidationError("Request body must be valid JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AlertsSearchValidationError("Request body must be a JSON object.");
  }

  const body = raw as Record<string, unknown>;
  const operation = typeof body.operation === "string" ? body.operation.trim() : "";
  const workspaceId =
    typeof body.workspaceId === "string" && body.workspaceId.trim()
      ? body.workspaceId.trim()
      : undefined;

  if (operation === "evaluate-rules") {
    return { operation: "evaluate-rules", ...(workspaceId ? { workspaceId } : {}) };
  }

  if (operation === "acknowledge-notification") {
    const notificationId =
      typeof body.notificationId === "string" ? body.notificationId.trim() : "";
    if (!notificationId) {
      throw new AlertsSearchValidationError("notificationId is required.");
    }
    return {
      operation: "acknowledge-notification",
      ...(workspaceId ? { workspaceId } : {}),
      notificationId,
    };
  }

  if (operation === "create-rule") {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 120) {
      throw new AlertsSearchValidationError("Alert rule name must be 1–120 characters.");
    }
    const severity = typeof body.severity === "string" ? body.severity.trim() : "high";
    if (!VALID_SEVERITIES.has(severity as AlertSeverity)) {
      throw new AlertsSearchValidationError("Invalid alert severity.");
    }

    const condRaw =
      body.condition && typeof body.condition === "object" && !Array.isArray(body.condition)
        ? (body.condition as Record<string, unknown>)
        : {};
    const kind = typeof condRaw.kind === "string" ? condRaw.kind.trim() : "";
    if (!VALID_KINDS.has(kind as AlertConditionKind)) {
      throw new AlertsSearchValidationError("Unsupported alert condition kind.");
    }

    const channelsInput = Array.isArray(condRaw.channels) ? condRaw.channels : ["inbox"];
    const channels: NotificationChannel[] = [];
    for (const ch of channelsInput) {
      if (typeof ch !== "string" || !VALID_CHANNELS.has(ch as NotificationChannel)) {
        throw new AlertsSearchValidationError(`Unsupported notification channel "${String(ch)}".`);
      }
      if (!channels.includes(ch as NotificationChannel)) {
        channels.push(ch as NotificationChannel);
      }
    }

    const webhookUrlRaw =
      typeof condRaw.webhookUrl === "string" && condRaw.webhookUrl.trim()
        ? assertSafeWebhookUrl(condRaw.webhookUrl.trim())
        : undefined;
    const emailRecipient =
      typeof condRaw.emailRecipient === "string" && condRaw.emailRecipient.trim()
        ? condRaw.emailRecipient.trim()
        : undefined;
    const threshold =
      typeof condRaw.threshold === "number" && Number.isFinite(condRaw.threshold)
        ? condRaw.threshold
        : undefined;
    const cooldownMinutes =
      typeof condRaw.cooldownMinutes === "number" &&
      Number.isInteger(condRaw.cooldownMinutes) &&
      condRaw.cooldownMinutes >= 1
        ? condRaw.cooldownMinutes
        : 60;
    const metricName =
      typeof condRaw.metricName === "string" && condRaw.metricName.trim()
        ? condRaw.metricName.trim()
        : undefined;
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : undefined;

    return {
      operation: "create-rule",
      ...(workspaceId ? { workspaceId } : {}),
      ...(projectId ? { projectId } : {}),
      name,
      severity: severity as AlertSeverity,
      condition: {
        kind: kind as AlertConditionKind,
        ...(threshold !== undefined ? { threshold } : {}),
        ...(metricName ? { metricName } : {}),
        channels: channels.length > 0 ? channels : ["inbox"],
        cooldownMinutes,
        ...(webhookUrlRaw ? { webhookUrl: webhookUrlRaw } : {}),
        ...(emailRecipient ? { emailRecipient } : {}),
      },
    };
  }

  throw new AlertsSearchValidationError("Unsupported alerts operation.");
}

export function buildPermittedQuickActions(role: WorkspaceRole): readonly CommandPaletteAction[] {
  const actions: CommandPaletteAction[] = [];

  if (hasPermission(role, "project.manage")) {
    actions.push({
      id: "connect-backend",
      label: "Connect a backend project",
      description: "Start a Supabase or Firebase connection wizard",
      targetSurface: "wizard",
    });
  }
  if (hasPermission(role, "sql.execute")) {
    actions.push({
      id: "open-sql",
      label: "Open SQL Studio",
      description: "Run guarded SQL queries in the selected database",
      targetSurface: "database",
    });
  }
  if (hasPermission(role, "auth.manage")) {
    actions.push({
      id: "manage-users",
      label: "Create or manage app users",
      description: "Open Authentication user directory",
      targetSurface: "authentication",
    });
  }
  if (hasPermission(role, "storage.write")) {
    actions.push({
      id: "upload-file",
      label: "Upload storage file",
      description: "Open Storage bucket & object manager",
      targetSurface: "storage",
    });
  }
  if (hasPermission(role, "security.read")) {
    actions.push({
      id: "run-security-scan",
      label: "Open Security Center / scan",
      description: "Inspect findings, RLS matrix, and scores",
      targetSurface: "security",
    });
  }
  if (hasPermission(role, "analytics.read")) {
    actions.push({
      id: "open-logs",
      label: "Open Observability logs",
      description: "Inspect functions, logs, errors, and performance",
      targetSurface: "observability",
    });
    actions.push({
      id: "open-analytics",
      label: "View cross-project analytics",
      description: "Compare projects and historical snapshots",
      targetSurface: "analytics",
    });
  }
  if (hasPermission(role, "project.manage")) {
    actions.push({
      id: "create-alert",
      label: "Create alert rule",
      description: "Open Alerts & notification channels",
      targetSurface: "alerts",
    });
  }

  return actions;
}
