import { Prisma, type PrismaClient } from "@prisma/client";
import type {
  AnalyticsActivityItem,
  AnalyticsProjectInput,
  AnalyticsSnapshotPoint,
} from "@foundry/analytics";
import type { CollectedMetricPoint } from "@foundry/jobs";
import { computeSecurityScore } from "@foundry/security";

const FAVORITES_INTEGRATION_NAME = "foundry:favorites";
const FAVORITES_PROVIDER_KEY = "workspace_preferences";

export class PrismaAnalyticsStore {
  constructor(private readonly database: PrismaClient) {}

  async getFavoriteProjectIds(workspaceId: string): Promise<ReadonlySet<string>> {
    const row = await this.database.integration.findUnique({
      where: {
        workspaceId_name: {
          workspaceId,
          name: FAVORITES_INTEGRATION_NAME,
        },
      },
      select: { config: true },
    });
    const config = row?.config;
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return new Set();
    }
    const ids = (config as Record<string, unknown>).favoriteProjectIds;
    if (!Array.isArray(ids)) return new Set();
    return new Set(ids.filter((id): id is string => typeof id === "string"));
  }

  async toggleFavoriteProject(
    workspaceId: string,
    projectId: string,
    favorite: boolean,
  ): Promise<readonly string[]> {
    const current = new Set(await this.getFavoriteProjectIds(workspaceId));
    if (favorite) current.add(projectId);
    else current.delete(projectId);
    const nextIds = [...current];

    await this.database.integration.upsert({
      where: {
        workspaceId_name: {
          workspaceId,
          name: FAVORITES_INTEGRATION_NAME,
        },
      },
      create: {
        workspaceId,
        name: FAVORITES_INTEGRATION_NAME,
        provider: FAVORITES_PROVIDER_KEY,
        status: "active",
        config: { favoriteProjectIds: nextIds } as Prisma.InputJsonValue,
      },
      update: {
        config: { favoriteProjectIds: nextIds } as Prisma.InputJsonValue,
      },
    });

    return nextIds;
  }

  async loadWorkspaceAnalyticsInput(
    workspaceId: string,
    windowDays = 30,
  ): Promise<{
    readonly projects: readonly AnalyticsProjectInput[];
    readonly activity: readonly AnalyticsActivityItem[];
  }> {
    const safeWindowDays = Math.max(1, Math.min(90, Math.trunc(windowDays)));
    const since = new Date(Date.now() - safeWindowDays * 86_400_000);
    const favoriteIds = await this.getFavoriteProjectIds(workspaceId);

    const projectRows = await this.database.project.findMany({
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
          select: {
            id: true,
            name: true,
            provider: true,
            status: true,
            lastCheckedAt: true,
          },
        },
        metricSnapshots: {
          where: { capturedAt: { gte: since } },
          orderBy: { capturedAt: "desc" },
          take: 250,
          select: {
            projectId: true,
            metricName: true,
            value: true,
            unit: true,
            source: true,
            capturedAt: true,
          },
        },
        securityFindings: {
          select: {
            severity: true,
            state: true,
            evidence: true,
          },
        },
      },
    });

    const projectNameById = new Map(projectRows.map((p) => [p.id, p.name]));

    const projects: AnalyticsProjectInput[] = projectRows.map((project) => {
      const activeFindings = project.securityFindings.filter(
        (f) => f.state === "open" || f.state === "acknowledged",
      );
      const criticalCount = activeFindings.filter((f) => f.severity === "critical").length;
      const derivedScore =
        project.securityFindings.length > 0
          ? computeSecurityScore(
              project.securityFindings.map((f) => {
                const ev =
                  f.evidence && typeof f.evidence === "object" && !Array.isArray(f.evidence)
                    ? (f.evidence as Record<string, unknown>)
                    : {};
                const dom = ev.domain;
                const domain =
                  dom === "database" ||
                  dom === "authentication" ||
                  dom === "storage" ||
                  dom === "functions"
                    ? dom
                    : "general";
                return {
                  severity: f.severity,
                  state: f.state,
                  domain,
                };
              }),
            ).overallScore
          : null;

      const snapshots: AnalyticsSnapshotPoint[] = project.metricSnapshots.map((s) => ({
        projectId: s.projectId,
        metricName: s.metricName,
        value: Number(s.value),
        ...(s.unit ? { unit: s.unit } : {}),
        ...(s.source ? { source: s.source } : {}),
        capturedAt: s.capturedAt.toISOString(),
      }));

      return {
        id: project.id,
        name: project.name,
        slug: project.slug,
        environment: project.environment,
        createdAt: project.createdAt.toISOString(),
        isFavorite: favoriteIds.has(project.id),
        connections: project.providerConnections.map((c) => ({
          id: c.id,
          name: c.name,
          provider: c.provider,
          status: c.status,
          ...(c.lastCheckedAt ? { lastCheckedAt: c.lastCheckedAt.toISOString() } : {}),
        })),
        snapshots,
        openFindingsCount: activeFindings.length,
        criticalFindingsCount: criticalCount,
        latestSecurityScore: derivedScore,
      };
    });

    const auditRows = await this.database.auditLog.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: {
        id: true,
        projectId: true,
        action: true,
        resourceType: true,
        result: true,
        createdAt: true,
      },
    });

    const activity: AnalyticsActivityItem[] = auditRows.map((row) => ({
      id: row.id,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      ...(row.projectId && projectNameById.has(row.projectId)
        ? { projectName: projectNameById.get(row.projectId) }
        : {}),
      action: row.action,
      resourceType: row.resourceType,
      result: row.result,
      createdAt: row.createdAt.toISOString(),
    }));

    return { projects, activity };
  }

  async persistBucketedSnapshots(input: {
    readonly projectId: string;
    readonly capturedAt: Date;
    readonly metrics: readonly CollectedMetricPoint[];
  }): Promise<{ readonly insertedCount: number; readonly skippedCount: number }> {
    if (input.metrics.length === 0) {
      return { insertedCount: 0, skippedCount: 0 };
    }
    const result = await this.database.metricSnapshot.createMany({
      data: input.metrics.map((metric) => ({
        projectId: input.projectId,
        metricName: metric.metricName,
        value: metric.value,
        unit: metric.unit ?? null,
        source: metric.source,
        capturedAt: input.capturedAt,
      })),
      skipDuplicates: true,
    });
    return {
      insertedCount: result.count,
      skippedCount: Math.max(0, input.metrics.length - result.count),
    };
  }
}
