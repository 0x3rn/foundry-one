import { Prisma, type PrismaClient } from "@prisma/client";
import type {
  NormalizedSecurityFindingInput,
  SecurityDomain,
  SecurityFindingSeverity,
  SecurityFindingState,
  SecurityScoreSummary,
  StoredSecurityFindingRecord,
} from "@foundry/providers-core";
import {
  computeSecurityScore,
  reconcileSecurityFindings,
  type ExistingFindingSnapshot,
  type FindingReconciliationResult,
} from "@foundry/security";

export interface SecurityScoreHistoryPoint {
  readonly capturedAt: string;
  readonly overallScore: number;
  readonly openFindings: number | null;
  readonly criticalCount: number | null;
  readonly highCount: number | null;
}

export interface SyncSecurityFindingsResult {
  readonly findings: readonly StoredSecurityFindingRecord[];
  readonly score: SecurityScoreSummary;
  readonly delta: {
    readonly newCount: number;
    readonly persistedCount: number;
    readonly resolvedCount: number;
    readonly reintroducedCount: number;
  };
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Readonly<Record<string, unknown>>;
}

function readDomainFromEvidence(evidence: Readonly<Record<string, unknown>>): SecurityDomain {
  const domain = evidence.domain;
  if (
    domain === "database" ||
    domain === "authentication" ||
    domain === "storage" ||
    domain === "functions" ||
    domain === "general"
  ) {
    return domain;
  }
  return "general";
}

function toStoredRecord(row: {
  readonly id: string;
  readonly projectId: string;
  readonly fingerprint: string;
  readonly severity: SecurityFindingSeverity;
  readonly state: SecurityFindingState;
  readonly title: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly evidence: Prisma.JsonValue;
  readonly remediation: string | null;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  readonly resolvedAt: Date | null;
}): StoredSecurityFindingRecord {
  const evidence = asRecord(row.evidence);
  const domain = readDomainFromEvidence(evidence);
  const ruleCode = typeof evidence.ruleCode === "string" ? evidence.ruleCode : row.fingerprint;
  const description = typeof evidence.description === "string" ? evidence.description : undefined;
  const reintroduced = evidence.reintroduced === true;

  return {
    id: row.id,
    projectId: row.projectId,
    fingerprint: row.fingerprint,
    severity: row.severity,
    state: row.state,
    domain,
    ruleCode,
    title: row.title,
    resourceType: row.resourceType,
    ...(row.resourceId ? { resourceId: row.resourceId } : {}),
    ...(description ? { description } : {}),
    evidence,
    ...(row.remediation ? { remediation: row.remediation } : {}),
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    ...(row.resolvedAt ? { resolvedAt: row.resolvedAt.toISOString() } : {}),
    ...(reintroduced ? { reintroduced: true } : {}),
  };
}

export class SecurityFindingNotFoundError extends Error {
  readonly code = "SECURITY_FINDING_NOT_FOUND" as const;

  constructor(findingId: string) {
    super(`Security finding ${findingId} was not found for this project.`);
    this.name = "SecurityFindingNotFoundError";
  }
}

export class PrismaSecurityFindingStore {
  constructor(private readonly database: PrismaClient) {}

  async listByProject(
    projectId: string,
    filters?: {
      readonly state?: SecurityFindingState | "all";
      readonly severity?: SecurityFindingSeverity | "all";
      readonly domain?: SecurityDomain | "all";
    },
  ): Promise<readonly StoredSecurityFindingRecord[]> {
    const rows = await this.database.securityFinding.findMany({
      where: {
        projectId,
        ...(filters?.state && filters.state !== "all" ? { state: filters.state } : {}),
        ...(filters?.severity && filters.severity !== "all" ? { severity: filters.severity } : {}),
      },
      orderBy: [{ lastSeenAt: "desc" }, { createdAt: "desc" }],
    });

    const mapped = rows.map(toStoredRecord);
    if (filters?.domain && filters.domain !== "all") {
      return mapped.filter((item) => item.domain === filters.domain);
    }
    return mapped;
  }

  async syncScanFindings(
    projectId: string,
    scanned: readonly NormalizedSecurityFindingInput[],
    degradedDomains: readonly SecurityDomain[],
    source: string,
    scannedAt = new Date(),
  ): Promise<SyncSecurityFindingsResult> {
    const reconciliation: FindingReconciliationResult = await this.database.$transaction(
      async (tx) => {
        const existingRows = await tx.securityFinding.findMany({
          where: { projectId },
          select: {
            fingerprint: true,
            severity: true,
            state: true,
            title: true,
            resourceType: true,
            resourceId: true,
            remediation: true,
            evidence: true,
            firstSeenAt: true,
            lastSeenAt: true,
            resolvedAt: true,
          },
        });

        const existingSnapshots: ExistingFindingSnapshot[] = existingRows.map((row) => ({
          fingerprint: row.fingerprint,
          severity: row.severity,
          state: row.state,
          title: row.title,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          remediation: row.remediation,
          evidence: asRecord(row.evidence),
          firstSeenAt: row.firstSeenAt,
          lastSeenAt: row.lastSeenAt,
          resolvedAt: row.resolvedAt,
        }));

        const result = reconcileSecurityFindings(
          existingSnapshots,
          scanned,
          degradedDomains,
          scannedAt,
        );

        for (const item of result.records) {
          if (item.transition === "unchanged") {
            continue;
          }
          const jsonEvidence = JSON.parse(JSON.stringify(item.evidence)) as Prisma.InputJsonValue;
          await tx.securityFinding.upsert({
            where: {
              projectId_fingerprint: {
                projectId,
                fingerprint: item.fingerprint,
              },
            },
            create: {
              projectId,
              fingerprint: item.fingerprint,
              severity: item.severity,
              state: item.state,
              title: item.title,
              resourceType: item.resourceType,
              resourceId: item.resourceId || null,
              evidence: jsonEvidence,
              remediation: item.remediation || null,
              firstSeenAt: item.firstSeenAt,
              lastSeenAt: item.lastSeenAt,
              resolvedAt: item.resolvedAt,
            },
            update: {
              severity: item.severity,
              state: item.state,
              title: item.title,
              resourceType: item.resourceType,
              resourceId: item.resourceId || null,
              evidence: jsonEvidence,
              remediation: item.remediation || null,
              lastSeenAt: item.lastSeenAt,
              resolvedAt: item.resolvedAt,
            },
          });
        }

        return result;
      },
    );

    const allFindings = await this.listByProject(projectId);
    const score = computeSecurityScore(allFindings);
    await this.recordScoreSnapshots(projectId, score, source, scannedAt);

    return {
      findings: allFindings,
      score,
      delta: {
        newCount: reconciliation.newCount,
        persistedCount: reconciliation.persistedCount,
        resolvedCount: reconciliation.resolvedCount,
        reintroducedCount: reconciliation.reintroducedCount,
      },
    };
  }

  async updateFindingState(
    projectId: string,
    findingId: string,
    nextState: SecurityFindingState,
  ): Promise<{
    readonly finding: StoredSecurityFindingRecord;
    readonly findings: readonly StoredSecurityFindingRecord[];
    readonly score: SecurityScoreSummary;
  }> {
    const existing = await this.database.securityFinding.findFirst({
      where: { id: findingId, projectId },
    });
    if (!existing) {
      throw new SecurityFindingNotFoundError(findingId);
    }

    const now = new Date();
    const updated = await this.database.securityFinding.update({
      where: { id: existing.id },
      data: {
        state: nextState,
        resolvedAt: nextState === "resolved" ? now : null,
      },
    });

    const allFindings = await this.listByProject(projectId);
    const score = computeSecurityScore(allFindings);
    await this.recordScoreSnapshots(projectId, score, "foundry.security", now);

    return {
      finding: toStoredRecord(updated),
      findings: allFindings,
      score,
    };
  }

  async recordScoreSnapshots(
    projectId: string,
    score: SecurityScoreSummary,
    source: string,
    capturedAt = new Date(),
  ): Promise<void> {
    const entries = [
      {
        projectId,
        metricName: "security.score",
        value: score.overallScore,
        unit: "score",
        source,
        capturedAt,
      },
      {
        projectId,
        metricName: "security.findings.open",
        value: score.openTotal + score.acknowledgedTotal,
        unit: "findings",
        source,
        capturedAt,
      },
      {
        projectId,
        metricName: "security.findings.critical",
        value: score.bySeverity.critical,
        unit: "findings",
        source,
        capturedAt,
      },
      {
        projectId,
        metricName: "security.findings.high",
        value: score.bySeverity.high,
        unit: "findings",
        source,
        capturedAt,
      },
      ...score.components.map((component) => ({
        projectId,
        metricName: `security.score.${component.domain}`,
        value: component.score,
        unit: "score",
        source,
        capturedAt,
      })),
    ];

    try {
      await this.database.metricSnapshot.createMany({
        data: entries,
        skipDuplicates: true,
      });
    } catch {
      // Do not fail a security scan if snapshot history insertion hits a transient conflict.
    }
  }

  async getScoreHistory(
    projectId: string,
    limit = 24,
  ): Promise<readonly SecurityScoreHistoryPoint[]> {
    const rows = await this.database.metricSnapshot.findMany({
      where: {
        projectId,
        metricName: {
          in: [
            "security.score",
            "security.findings.open",
            "security.findings.critical",
            "security.findings.high",
          ],
        },
      },
      orderBy: { capturedAt: "desc" },
      take: limit * 4,
      select: {
        metricName: true,
        value: true,
        capturedAt: true,
      },
    });

    const grouped = new Map<
      string,
      {
        capturedAt: string;
        overallScore?: number;
        openFindings: number | null;
        criticalCount: number | null;
        highCount: number | null;
      }
    >();

    for (const row of rows) {
      const iso = row.capturedAt.toISOString();
      const bucket = grouped.get(iso) ?? {
        capturedAt: iso,
        openFindings: null,
        criticalCount: null,
        highCount: null,
      };
      const numeric = Number(row.value);
      if (row.metricName === "security.score") bucket.overallScore = numeric;
      else if (row.metricName === "security.findings.open") bucket.openFindings = numeric;
      else if (row.metricName === "security.findings.critical") bucket.criticalCount = numeric;
      else if (row.metricName === "security.findings.high") bucket.highCount = numeric;
      grouped.set(iso, bucket);
    }

    return [...grouped.values()]
      .filter((entry): entry is SecurityScoreHistoryPoint => typeof entry.overallScore === "number")
      .slice(0, limit);
  }
}
