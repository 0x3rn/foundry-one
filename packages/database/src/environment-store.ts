import type { PrismaClient } from "@prisma/client";
import type { EnvironmentProjectSnapshot, UnifiedTimelineEvent } from "@foundry/analytics";
import type { ProviderCapabilities, ProviderName } from "@foundry/types";

function latestNumericMetric(
  snapshots: readonly {
    readonly metricName: string;
    readonly value: { toString(): string } | number;
  }[],
  names: readonly string[],
): number | null {
  for (const name of names) {
    const match = snapshots.find((s) => s.metricName === name);
    if (match) {
      const parsed = Number(match.value);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function asCapabilities(raw: unknown): Partial<ProviderCapabilities> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Partial<ProviderCapabilities>;
}

function asProvider(raw: string | null | undefined): ProviderName | "unassigned" {
  if (raw === "supabase" || raw === "firebase") return raw;
  return "unassigned";
}

function readSchemaTableNamesFromConfig(config: unknown): readonly string[] | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
  const snapshot = (config as Record<string, unknown>).snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
  const tables = (snapshot as Record<string, unknown>).tables;
  if (!Array.isArray(tables)) return undefined;
  return tables
    .map((entry) => {
      if (!entry || typeof entry !== "object") return "";
      const row = entry as Record<string, unknown>;
      const schema = typeof row.schema === "string" ? row.schema : "public";
      const name = typeof row.name === "string" ? row.name : "";
      return name ? `${schema}.${name}` : "";
    })
    .filter(Boolean);
}

export class PrismaEnvironmentStore {
  constructor(private readonly database: PrismaClient) {}

  async loadWorkspaceEnvironmentContext(workspaceId: string): Promise<{
    readonly environments: readonly EnvironmentProjectSnapshot[];
    readonly timeline: readonly UnifiedTimelineEvent[];
  }> {
    const [projects, schemaRows, notifications, auditLogs, findings] = await Promise.all([
      this.database.project.findMany({
        where: { workspaceId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          name: true,
          slug: true,
          environment: true,
          createdAt: true,
          providerConnections: {
            orderBy: { createdAt: "asc" },
            take: 1,
            select: {
              provider: true,
              status: true,
              capabilities: true,
              lastCheckedAt: true,
            },
          },
          metricSnapshots: {
            orderBy: { capturedAt: "desc" },
            take: 40,
            select: { metricName: true, value: true },
          },
          securityFindings: {
            where: { state: { in: ["open", "acknowledged"] } },
            select: { severity: true },
          },
        },
      }),
      this.database.integration.findMany({
        where: { workspaceId, provider: "schema_snapshot" },
        orderBy: { createdAt: "desc" },
        take: 40,
        select: {
          projectId: true,
          config: true,
        },
      }),
      this.database.notification.findMany({
        where: { workspaceId },
        orderBy: { createdAt: "desc" },
        take: 40,
        select: {
          id: true,
          projectId: true,
          channel: true,
          status: true,
          payload: true,
          createdAt: true,
          alert: { select: { name: true, severity: true } },
          project: {
            select: {
              name: true,
              environment: true,
              providerConnections: { take: 1, select: { provider: true } },
            },
          },
        },
      }),
      this.database.auditLog.findMany({
        where: { workspaceId },
        orderBy: { createdAt: "desc" },
        take: 60,
        select: {
          id: true,
          projectId: true,
          provider: true,
          action: true,
          resourceType: true,
          result: true,
          createdAt: true,
          project: {
            select: {
              name: true,
              environment: true,
              providerConnections: { take: 1, select: { provider: true } },
            },
          },
        },
      }),
      this.database.securityFinding.findMany({
        where: { project: { workspaceId } },
        orderBy: { lastSeenAt: "desc" },
        take: 40,
        select: {
          id: true,
          projectId: true,
          severity: true,
          state: true,
          title: true,
          resourceType: true,
          resourceId: true,
          lastSeenAt: true,
          project: {
            select: {
              name: true,
              environment: true,
              providerConnections: { take: 1, select: { provider: true } },
            },
          },
        },
      }),
    ]);

    const latestSchemaByProject = new Map<string, readonly string[]>();
    for (const row of schemaRows) {
      if (row.projectId && !latestSchemaByProject.has(row.projectId)) {
        const names = readSchemaTableNamesFromConfig(row.config);
        if (names) {
          latestSchemaByProject.set(row.projectId, names);
        }
      }
    }

    const environments: EnvironmentProjectSnapshot[] = projects.map((project) => {
      const connection = project.providerConnections[0];
      const schemaTableNames = latestSchemaByProject.get(project.id);

      return {
        id: project.id,
        name: project.name,
        slug: project.slug,
        environment: project.environment,
        provider: asProvider(connection?.provider),
        connectionStatus: connection?.status ?? "not_connected",
        ...(connection ? { capabilities: asCapabilities(connection.capabilities) } : {}),
        securityScore: latestNumericMetric(project.metricSnapshots, ["security.score"]),
        openFindingsCount: project.securityFindings.length,
        criticalFindingsCount: project.securityFindings.filter((f) => f.severity === "critical")
          .length,
        ...(schemaTableNames ? { schemaTableNames } : {}),
        metrics: {
          users: latestNumericMetric(project.metricSnapshots, [
            "auth.users",
            "users",
            "total_users",
          ]),
          databaseBytes: latestNumericMetric(project.metricSnapshots, [
            "database.storage_bytes",
            "database.bytes",
          ]),
          storageBytes: latestNumericMetric(project.metricSnapshots, [
            "storage.bytes",
            "storage.storage_bytes",
          ]),
          functionsCount: latestNumericMetric(project.metricSnapshots, [
            "observability.functions.count",
            "functions.count",
          ]),
          errorGroups: latestNumericMetric(project.metricSnapshots, [
            "observability.errors.groups",
            "errors.recent_count",
          ]),
        },
        ...(connection?.lastCheckedAt
          ? { lastCheckedAt: connection.lastCheckedAt.toISOString() }
          : {}),
        createdAt: project.createdAt.toISOString(),
      };
    });

    const timeline: UnifiedTimelineEvent[] = [
      ...notifications.map((note) => {
        const payloadObj =
          note.payload && typeof note.payload === "object" && !Array.isArray(note.payload)
            ? (note.payload as Record<string, unknown>)
            : {};
        const message =
          typeof payloadObj.summary === "string"
            ? payloadObj.summary
            : `${note.channel} · ${note.status}`;
        const alertSeverity = note.alert?.severity ?? "medium";
        return {
          id: `alert-${note.id}`,
          kind: "alert" as const,
          ...(note.projectId ? { projectId: note.projectId } : {}),
          ...(note.project
            ? { projectName: note.project.name, environment: note.project.environment }
            : {}),
          provider: asProvider(note.project?.providerConnections[0]?.provider),
          severity:
            alertSeverity === "critical" || alertSeverity === "high"
              ? ("critical" as const)
              : alertSeverity === "medium"
                ? ("warning" as const)
                : ("info" as const),
          title: note.alert?.name ?? "Alert notification",
          detail: `${note.status} · ${message}`,
          occurredAt: note.createdAt.toISOString(),
        };
      }),
      ...findings.map((finding) => ({
        id: `finding-${finding.id}`,
        kind: "finding" as const,
        projectId: finding.projectId,
        projectName: finding.project.name,
        environment: finding.project.environment,
        provider: asProvider(finding.project.providerConnections[0]?.provider),
        severity:
          finding.severity === "critical" || finding.severity === "high"
            ? ("critical" as const)
            : finding.severity === "medium"
              ? ("warning" as const)
              : ("info" as const),
        title: finding.title,
        detail: `${finding.state} · ${finding.resourceType}${finding.resourceId ? `:${finding.resourceId}` : ""}`,
        occurredAt: finding.lastSeenAt.toISOString(),
      })),
      ...auditLogs.map((log) => ({
        id: `audit-${log.id}`,
        kind: "audit" as const,
        ...(log.projectId ? { projectId: log.projectId } : {}),
        ...(log.project
          ? { projectName: log.project.name, environment: log.project.environment }
          : {}),
        provider: asProvider(log.provider ?? log.project?.providerConnections[0]?.provider),
        severity: log.result.toLowerCase() === "success" ? ("info" as const) : ("warning" as const),
        title: log.action,
        detail: `${log.resourceType} · ${log.result}`,
        occurredAt: log.createdAt.toISOString(),
      })),
    ];

    return { environments, timeline };
  }
}
