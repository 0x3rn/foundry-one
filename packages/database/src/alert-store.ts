import { Prisma, type PrismaClient } from "@prisma/client";
import type {
  AlertConditionConfig,
  AlertEvaluationProjectContext,
  AlertRuleInput,
  RecentNotificationFingerprint,
} from "@foundry/analytics";
import { deliverAlertNotification, evaluateAlertRules } from "@foundry/analytics";
import { hasPermission } from "@foundry/security";
import type {
  AlertSeverity,
  NotificationChannel,
  NotificationStatus,
  WorkspaceRole,
} from "@foundry/types";
import { computeSecurityScore } from "@foundry/security";

export interface StoredAlertRule {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly name: string;
  readonly severity: AlertSeverity;
  readonly enabled: boolean;
  readonly condition: AlertConditionConfig;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredNotificationEntry {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly alertId?: string;
  readonly channel: NotificationChannel;
  readonly status: NotificationStatus;
  readonly summary: string;
  readonly fingerprint?: string;
  readonly errorMessage?: string;
  readonly acknowledged: boolean;
  readonly deliveredAt?: string;
  readonly createdAt: string;
}

export interface GlobalSearchResultItem {
  readonly id: string;
  readonly category: "project" | "table" | "saved_query" | "alert" | "finding";
  readonly title: string;
  readonly subtitle: string;
  readonly projectId?: string;
  readonly surface: "overview" | "database" | "security" | "alerts";
}

function asCondition(raw: Prisma.JsonValue): AlertConditionConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "security_critical_finding", channels: ["inbox"] };
  }
  const obj = raw as Record<string, unknown>;
  const channels = Array.isArray(obj.channels)
    ? (obj.channels.filter(
        (c): c is NotificationChannel => typeof c === "string",
      ) as NotificationChannel[])
    : (["inbox"] as NotificationChannel[]);
  return {
    kind: (typeof obj.kind === "string"
      ? obj.kind
      : "security_critical_finding") as AlertConditionConfig["kind"],
    ...(typeof obj.threshold === "number" ? { threshold: obj.threshold } : {}),
    ...(typeof obj.metricName === "string" ? { metricName: obj.metricName } : {}),
    channels: channels.length > 0 ? channels : ["inbox"],
    ...(typeof obj.cooldownMinutes === "number" ? { cooldownMinutes: obj.cooldownMinutes } : {}),
    ...(typeof obj.webhookUrl === "string" ? { webhookUrl: obj.webhookUrl } : {}),
    ...(typeof obj.emailRecipient === "string" ? { emailRecipient: obj.emailRecipient } : {}),
  };
}

export class AlertRuleNotFoundError extends Error {
  readonly code = "ALERT_NOT_FOUND" as const;

  constructor(id: string) {
    super(`Alert or notification ${id} was not found in this workspace.`);
    this.name = "AlertRuleNotFoundError";
  }
}

export class PrismaAlertStore {
  constructor(private readonly database: PrismaClient) {}

  async listRules(workspaceId: string): Promise<readonly StoredAlertRule[]> {
    const rows = await this.database.alert.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      include: { project: { select: { name: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      ...(row.project?.name ? { projectName: row.project.name } : {}),
      name: row.name,
      severity: row.severity,
      enabled: row.enabled,
      condition: asCondition(row.condition),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async createRule(input: {
    readonly workspaceId: string;
    readonly projectId?: string;
    readonly createdById: string;
    readonly name: string;
    readonly severity: AlertSeverity;
    readonly condition: AlertConditionConfig;
  }): Promise<StoredAlertRule> {
    const created = await this.database.alert.create({
      data: {
        workspaceId: input.workspaceId,
        projectId: input.projectId ?? null,
        createdById: input.createdById,
        name: input.name,
        severity: input.severity,
        condition: JSON.parse(JSON.stringify(input.condition)) as Prisma.InputJsonValue,
        enabled: true,
      },
      include: { project: { select: { name: true } } },
    });
    return {
      id: created.id,
      workspaceId: created.workspaceId,
      ...(created.projectId ? { projectId: created.projectId } : {}),
      ...(created.project?.name ? { projectName: created.project.name } : {}),
      name: created.name,
      severity: created.severity,
      enabled: created.enabled,
      condition: asCondition(created.condition),
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  }

  async toggleRule(
    workspaceId: string,
    alertId: string,
    enabled: boolean,
  ): Promise<StoredAlertRule> {
    const existing = await this.database.alert.findFirst({
      where: { id: alertId, workspaceId },
      select: { id: true },
    });
    if (!existing) throw new AlertRuleNotFoundError(alertId);

    const updated = await this.database.alert.update({
      where: { id: existing.id },
      data: { enabled },
      include: { project: { select: { name: true } } },
    });
    return {
      id: updated.id,
      workspaceId: updated.workspaceId,
      ...(updated.projectId ? { projectId: updated.projectId } : {}),
      ...(updated.project?.name ? { projectName: updated.project.name } : {}),
      name: updated.name,
      severity: updated.severity,
      enabled: updated.enabled,
      condition: asCondition(updated.condition),
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async deleteRule(workspaceId: string, alertId: string): Promise<void> {
    const deleted = await this.database.alert.deleteMany({
      where: { id: alertId, workspaceId },
    });
    if (deleted.count === 0) throw new AlertRuleNotFoundError(alertId);
  }

  async listNotifications(
    workspaceId: string,
    limit = 50,
  ): Promise<readonly StoredNotificationEntry[]> {
    const rows = await this.database.notification.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    return rows.map((row) => {
      const payload =
        row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {};
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        ...(row.projectId ? { projectId: row.projectId } : {}),
        ...(row.alertId ? { alertId: row.alertId } : {}),
        channel: row.channel,
        status: row.status,
        summary: typeof payload.summary === "string" ? payload.summary : "Alert triggered",
        ...(typeof payload.fingerprint === "string" ? { fingerprint: payload.fingerprint } : {}),
        ...(typeof payload.errorMessage === "string" ? { errorMessage: payload.errorMessage } : {}),
        acknowledged: payload.acknowledged === true,
        ...(row.deliveredAt ? { deliveredAt: row.deliveredAt.toISOString() } : {}),
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  async acknowledgeNotification(workspaceId: string, notificationId: string): Promise<void> {
    const existing = await this.database.notification.findFirst({
      where: { id: notificationId, workspaceId },
    });
    if (!existing) throw new AlertRuleNotFoundError(notificationId);
    const current =
      existing.payload && typeof existing.payload === "object" && !Array.isArray(existing.payload)
        ? (existing.payload as Record<string, unknown>)
        : {};
    await this.database.notification.update({
      where: { id: existing.id },
      data: {
        payload: { ...current, acknowledged: true } as Prisma.InputJsonValue,
      },
    });
  }

  async evaluateAndDispatch(
    workspaceId: string,
    options?: {
      readonly emailSender?: {
        send(message: {
          readonly from: string;
          readonly to: string;
          readonly subject: string;
          readonly text: string;
        }): Promise<unknown>;
      };
      readonly emailFrom?: string;
      readonly queueProducer?: { send(body: unknown): Promise<void> };
    },
  ): Promise<{
    readonly evaluatedRules: number;
    readonly triggeredCount: number;
    readonly deliveredCount: number;
    readonly failedDeliveries: number;
  }> {
    const rules = await this.listRules(workspaceId);
    const enabledRules = rules.filter((r) => r.enabled);
    if (enabledRules.length === 0) {
      return { evaluatedRules: 0, triggeredCount: 0, deliveredCount: 0, failedDeliveries: 0 };
    }

    const projects = await this.database.project.findMany({
      where: { workspaceId },
      include: {
        providerConnections: { orderBy: { createdAt: "asc" }, take: 1 },
        securityFindings: { select: { severity: true, state: true, evidence: true } },
        metricSnapshots: { orderBy: { capturedAt: "desc" }, take: 50 },
      },
    });

    const contexts: AlertEvaluationProjectContext[] = projects.map((project) => {
      const latestMap = new Map<string, number>();
      for (const snap of project.metricSnapshots) {
        if (!latestMap.has(snap.metricName)) {
          latestMap.set(snap.metricName, Number(snap.value));
        }
      }
      const activeFindings = project.securityFindings.filter(
        (f) => f.state === "open" || f.state === "acknowledged",
      );
      const criticalFindings = activeFindings.filter((f) => f.severity === "critical").length;
      const derivedScore =
        project.securityFindings.length > 0
          ? computeSecurityScore(
              project.securityFindings.map((f) => ({
                severity: f.severity,
                state: f.state,
                domain: "database" as const,
              })),
            ).overallScore
          : null;

      return {
        projectId: project.id,
        projectName: project.name,
        connectionStatus: project.providerConnections[0]?.status ?? "not_connected",
        criticalFindings,
        securityScore: latestMap.get("security.score") ?? derivedScore,
        databaseBytes:
          latestMap.get("database.storage_bytes") ?? latestMap.get("database.bytes") ?? null,
        storageBytes: latestMap.get("storage.bytes") ?? null,
        functionErrorRate: latestMap.get("functions.error_rate") ?? null,
        authFailures24h: latestMap.get("auth.failures_24h") ?? null,
        backupFailed: (latestMap.get("backup.failed") ?? 0) > 0,
        customMetrics: Object.fromEntries(latestMap.entries()),
      };
    });

    const recentRows = await this.database.notification.findMany({
      where: {
        workspaceId,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { payload: true, createdAt: true },
    });
    const recentFingerprints: RecentNotificationFingerprint[] = recentRows
      .map((row) => {
        const payload =
          row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
            ? (row.payload as Record<string, unknown>)
            : {};
        return typeof payload.fingerprint === "string"
          ? { fingerprint: payload.fingerprint, createdAt: row.createdAt.toISOString() }
          : undefined;
      })
      .filter((x): x is RecentNotificationFingerprint => Boolean(x));

    const ruleInputs: AlertRuleInput[] = enabledRules.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      ...(r.projectId ? { projectId: r.projectId } : {}),
      name: r.name,
      severity: r.severity,
      enabled: r.enabled,
      condition: r.condition,
    }));

    const events = evaluateAlertRules(ruleInputs, contexts, recentFingerprints);
    let deliveredCount = 0;
    let failedDeliveries = 0;

    for (const event of events) {
      const rule = enabledRules.find((r) => r.id === event.alertId);
      for (const channel of event.channels) {
        if (channel !== "inbox" && options?.queueProducer) {
          try {
            await options.queueProducer.send({
              kind: "alert_notification",
              workspaceId,
              projectId: event.projectId,
              alertId: event.alertId,
              channel,
              ...(rule?.condition.webhookUrl ? { webhookUrl: rule.condition.webhookUrl } : {}),
              ...(rule?.condition.emailRecipient
                ? { emailRecipient: rule.condition.emailRecipient }
                : {}),
              event,
            });
            deliveredCount += 1;
            await this.database.notification.create({
              data: {
                workspaceId,
                projectId: event.projectId,
                alertId: event.alertId,
                channel,
                status: "pending",
                payload: {
                  summary: event.summary,
                  severity: event.severity,
                  fingerprint: event.fingerprint,
                  queued: true,
                } as Prisma.InputJsonValue,
              },
            });
            continue;
          } catch {
            // Fall back to direct synchronous delivery if queue enqueueing is unavailable.
          }
        }

        const delivery = await deliverAlertNotification({
          channel,
          event,
          webhookUrl: rule?.condition.webhookUrl,
          emailRecipient: rule?.condition.emailRecipient,
          emailSender: options?.emailSender,
          emailFrom: options?.emailFrom,
        });
        if (delivery.status === "delivered") deliveredCount += 1;
        else failedDeliveries += 1;

        await this.database.notification.create({
          data: {
            workspaceId,
            projectId: event.projectId,
            alertId: event.alertId,
            channel,
            status: delivery.status,
            deliveredAt: delivery.deliveredAt ? new Date(delivery.deliveredAt) : null,
            payload: {
              summary: event.summary,
              severity: event.severity,
              fingerprint: event.fingerprint,
              ...(delivery.errorMessage ? { errorMessage: delivery.errorMessage } : {}),
            } as Prisma.InputJsonValue,
          },
        });
      }
    }

    return {
      evaluatedRules: enabledRules.length,
      triggeredCount: events.length,
      deliveredCount,
      failedDeliveries,
    };
  }
}

export class PrismaGlobalSearchStore {
  constructor(private readonly database: PrismaClient) {}

  async searchWorkspace(input: {
    readonly workspaceId: string;
    readonly role: WorkspaceRole;
    readonly query: string;
    readonly limit?: number;
  }): Promise<readonly GlobalSearchResultItem[]> {
    const q = input.query.trim();
    const limit = Math.max(1, Math.min(25, input.limit ?? 15));
    const results: GlobalSearchResultItem[] = [];

    if (hasPermission(input.role, "project.view")) {
      const projects = await this.database.project.findMany({
        where: {
          workspaceId: input.workspaceId,
          ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
        },
        take: 6,
        select: { id: true, name: true, environment: true },
      });
      for (const p of projects) {
        results.push({
          id: `project:${p.id}`,
          category: "project",
          title: p.name,
          subtitle: `Project · ${p.environment}`,
          projectId: p.id,
          surface: "overview",
        });
      }
    }

    if (hasPermission(input.role, "database.read")) {
      const queries = await this.database.savedQuery.findMany({
        where: {
          workspaceId: input.workspaceId,
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: "insensitive" } },
                  { sqlText: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        take: 5,
        select: { id: true, name: true, projectId: true },
      });
      for (const sq of queries) {
        results.push({
          id: `query:${sq.id}`,
          category: "saved_query",
          title: sq.name,
          subtitle: "Saved SQL query",
          ...(sq.projectId ? { projectId: sq.projectId } : {}),
          surface: "database",
        });
      }
    }

    if (hasPermission(input.role, "security.read")) {
      const findings = await this.database.securityFinding.findMany({
        where: {
          project: { workspaceId: input.workspaceId },
          ...(q
            ? {
                OR: [
                  { title: { contains: q, mode: "insensitive" } },
                  { resourceId: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        take: 5,
        select: { id: true, title: true, severity: true, projectId: true },
      });
      for (const f of findings) {
        results.push({
          id: `finding:${f.id}`,
          category: "finding",
          title: f.title,
          subtitle: `Security finding · ${f.severity}`,
          projectId: f.projectId,
          surface: "security",
        });
      }
    }

    if (hasPermission(input.role, "analytics.read")) {
      const alerts = await this.database.alert.findMany({
        where: {
          workspaceId: input.workspaceId,
          ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
        },
        take: 5,
        select: { id: true, name: true, severity: true, projectId: true },
      });
      for (const a of alerts) {
        results.push({
          id: `alert:${a.id}`,
          category: "alert",
          title: a.name,
          subtitle: `Alert rule · ${a.severity}`,
          ...(a.projectId ? { projectId: a.projectId } : {}),
          surface: "alerts",
        });
      }
    }

    return results.slice(0, limit);
  }
}
