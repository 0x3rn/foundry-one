import type { CachePort } from "./cache";

export interface TriggerScheduleDefinition {
  readonly id: string;
  readonly cron: string;
  readonly description: string;
  readonly maxRetries: number;
  readonly backoffFactor: number;
}

export const foundryScheduledTasks: readonly TriggerScheduleDefinition[] = [
  {
    id: "foundry.metrics.collect",
    cron: "*/15 * * * *",
    description: "Collect operational auth, database, storage, and observability metric snapshots.",
    maxRetries: 3,
    backoffFactor: 2,
  },
  {
    id: "foundry.health.check",
    cron: "*/5 * * * *",
    description: "Check provider connection health and capability states across active workspaces.",
    maxRetries: 3,
    backoffFactor: 2,
  },
  {
    id: "foundry.security.scan",
    cron: "0 * * * *",
    description: "Run scheduled security scans and update finding histories and security scores.",
    maxRetries: 2,
    backoffFactor: 2,
  },
  {
    id: "foundry.alerts.evaluate",
    cron: "*/5 * * * *",
    description: "Evaluate alert rules against latest snapshots and dispatch notifications.",
    maxRetries: 3,
    backoffFactor: 2,
  },
];

/** Rounds a UTC timestamp down to a deterministic interval bucket for idempotent snapshot keys. */
export function bucketCaptureTimestamp(now: Date, intervalMinutes = 15): Date {
  const safeMinutes = Math.max(1, Math.min(1440, Math.trunc(intervalMinutes)));
  const bucketMs = safeMinutes * 60_000;
  return new Date(Math.floor(now.getTime() / bucketMs) * bucketMs);
}

export interface CollectedMetricPoint {
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly source: string;
}

export interface MetricCollectionTarget {
  readonly workspaceId: string;
  readonly projectId: string;
}

export interface MetricCollectionStorePort {
  listTargets(workspaceId?: string): Promise<readonly MetricCollectionTarget[]>;
  collectProjectMetrics(target: MetricCollectionTarget): Promise<readonly CollectedMetricPoint[]>;
  persistBucketedSnapshots(input: {
    readonly projectId: string;
    readonly capturedAt: Date;
    readonly metrics: readonly CollectedMetricPoint[];
  }): Promise<{ readonly insertedCount: number; readonly skippedCount: number }>;
}

export interface MetricCollectionJobInput {
  readonly workspaceId?: string;
  readonly intervalMinutes?: number;
  readonly now?: Date;
}

export interface MetricCollectionJobResult {
  readonly bucketTimestamp: string;
  readonly processedProjects: number;
  readonly insertedSnapshots: number;
  readonly skippedDuplicates: number;
  readonly failedProjects: readonly { readonly projectId: string; readonly reason: string }[];
}

export class ScheduledMetricCollectionJob {
  constructor(
    private readonly store: MetricCollectionStorePort,
    private readonly cache?: CachePort,
  ) {}

  async execute(input: MetricCollectionJobInput = {}): Promise<MetricCollectionJobResult> {
    const now = input.now ?? new Date();
    const bucket = bucketCaptureTimestamp(now, input.intervalMinutes ?? 15);
    const targets = await this.store.listTargets(input.workspaceId);

    let insertedSnapshots = 0;
    let skippedDuplicates = 0;
    const failedProjects: { readonly projectId: string; readonly reason: string }[] = [];
    const touchedWorkspaces = new Set<string>();

    for (const target of targets) {
      try {
        const metrics = await this.store.collectProjectMetrics(target);
        if (metrics.length > 0) {
          const persisted = await this.store.persistBucketedSnapshots({
            projectId: target.projectId,
            capturedAt: bucket,
            metrics,
          });
          insertedSnapshots += persisted.insertedCount;
          skippedDuplicates += persisted.skippedCount;
          touchedWorkspaces.add(target.workspaceId);
        }
      } catch (error) {
        failedProjects.push({
          projectId: target.projectId,
          reason: error instanceof Error ? error.message : "Metric collection failed.",
        });
      }
    }

    if (this.cache) {
      for (const workspaceId of touchedWorkspaces) {
        await this.cache.invalidatePrefix(`analytics:${workspaceId}:`);
      }
    }

    return {
      bucketTimestamp: bucket.toISOString(),
      processedProjects: targets.length,
      insertedSnapshots,
      skippedDuplicates,
      failedProjects,
    };
  }
}

export interface HealthCheckTarget {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly connectionId: string;
}

export interface HealthCheckPort {
  listConnections(workspaceId?: string): Promise<readonly HealthCheckTarget[]>;
  checkConnection(target: HealthCheckTarget): Promise<{ readonly status: string }>;
}

export class ScheduledHealthCheckJob {
  constructor(
    private readonly port: HealthCheckPort,
    private readonly cache?: CachePort,
  ) {}

  async execute(workspaceId?: string): Promise<{
    readonly checked: number;
    readonly failed: number;
  }> {
    const targets = await this.port.listConnections(workspaceId);
    let checked = 0;
    let failed = 0;
    const touched = new Set<string>();

    for (const target of targets) {
      try {
        await this.port.checkConnection(target);
        checked += 1;
        touched.add(target.workspaceId);
      } catch {
        failed += 1;
      }
    }

    if (this.cache) {
      for (const wsId of touched) {
        await this.cache.invalidatePrefix(`analytics:${wsId}:`);
      }
    }

    return { checked, failed };
  }
}

export interface SecurityScanTarget {
  readonly workspaceId: string;
  readonly projectId: string;
}

export interface ScheduledSecurityScanPort {
  listProjects(workspaceId?: string): Promise<readonly SecurityScanTarget[]>;
  scanProject(target: SecurityScanTarget): Promise<{ readonly findingsCount: number }>;
}

export class ScheduledSecurityScanJob {
  constructor(
    private readonly port: ScheduledSecurityScanPort,
    private readonly cache?: CachePort,
  ) {}

  async execute(workspaceId?: string): Promise<{
    readonly scanned: number;
    readonly failed: number;
  }> {
    const targets = await this.port.listProjects(workspaceId);
    let scanned = 0;
    let failed = 0;
    const touched = new Set<string>();

    for (const target of targets) {
      try {
        await this.port.scanProject(target);
        scanned += 1;
        touched.add(target.workspaceId);
      } catch {
        failed += 1;
      }
    }

    if (this.cache) {
      for (const wsId of touched) {
        await this.cache.invalidatePrefix(`analytics:${wsId}:`);
      }
    }

    return { scanned, failed };
  }
}

export type CloudflareScheduledJobKind =
  "metrics.collect" | "health.check" | "security.scan" | "alerts.evaluate";

export function resolveCronTasks(cron: string): readonly CloudflareScheduledJobKind[] {
  switch (cron.trim()) {
    case "*/5 * * * *":
      return ["health.check", "alerts.evaluate"];
    case "*/15 * * * *":
      return ["metrics.collect"];
    case "0 * * * *":
      return ["security.scan"];
    default:
      return [];
  }
}

export type FoundryQueueMessage =
  | {
      readonly kind: "alert_notification";
      readonly workspaceId: string;
      readonly projectId?: string;
      readonly alertId?: string;
      readonly channel: "email" | "webhook" | "slack" | "discord" | "telegram";
      readonly webhookUrl?: string;
      readonly webhookSecret?: string;
      readonly emailRecipient?: string;
      readonly event: {
        readonly alertId: string;
        readonly alertName?: string;
        readonly workspaceId: string;
        readonly projectId: string;
        readonly projectName: string;
        readonly severity: string;
        readonly summary: string;
        readonly fingerprint: string;
        readonly evaluatedAt: string;
        readonly channels: readonly string[];
      };
    }
  | {
      readonly kind: "webhook_delivery";
      readonly workspaceId: string;
      readonly url: string;
      readonly secret: string;
      readonly eventName: string;
      readonly payload: Readonly<Record<string, unknown>>;
    };

export interface CloudflareQueueMessageHandle<T = FoundryQueueMessage> {
  readonly body: T;
  ack(): void;
  retry(): void;
}

export async function processFoundryQueueBatch(
  messages: readonly CloudflareQueueMessageHandle[],
  handler: (message: FoundryQueueMessage) => Promise<void>,
): Promise<{ readonly acked: number; readonly retried: number }> {
  let acked = 0;
  let retried = 0;

  for (const entry of messages) {
    try {
      await handler(entry.body);
      entry.ack();
      acked += 1;
    } catch {
      entry.retry();
      retried += 1;
    }
  }

  return { acked, retried };
}
