import { randomUUID } from "node:crypto";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  deliverAlertNotification,
  deliverFoundryWebhook,
  type FoundryWebhookEventType,
} from "@foundry/analytics";
import { createDatabaseClient, PrismaAlertStore } from "@foundry/database";
import {
  createEnvironmentCache,
  processFoundryQueueBatch,
  resolveCronTasks,
  type CloudflareQueueMessageHandle,
  type FoundryQueueMessage,
} from "@foundry/jobs";
import { emitCloudflareWorkerLog } from "@foundry/observability";
import type { AlertSeverity, NotificationChannel } from "@foundry/types";
import openNextWorker, {
  BucketCachePurge,
  DOQueueHandler,
  DOShardedTagCache,
} from "./.open-next/worker.js";

export { BucketCachePurge, DOQueueHandler, DOShardedTagCache };

export interface ScheduledWorkflowParams {
  readonly cron: string;
  readonly tasks: readonly string[];
}

export class FoundryScheduledWorkflow extends WorkflowEntrypoint<
  CloudflareEnv,
  ScheduledWorkflowParams
> {
  async run(event: WorkflowEvent<ScheduledWorkflowParams>, step: WorkflowStep): Promise<void> {
    const database = createDatabaseClient(
      this.env.HYPERDRIVE ? { hyperdrive: this.env.HYPERDRIVE } : undefined,
    );

    try {
      const workspaces = await step.do("list-active-workspaces", async () => {
        return database.workspace.findMany({
          select: { id: true },
          take: 200,
        });
      });

      if (event.payload.tasks.includes("alerts.evaluate")) {
        await step.do(
          "evaluate-workspace-alerts",
          {
            retries: { limit: 3, delay: "15 seconds", backoff: "exponential" },
            timeout: "2 minutes",
          },
          async () => {
            const store = new PrismaAlertStore(database);
            let evaluated = 0;
            for (const ws of workspaces) {
              await store.evaluateAndDispatch(ws.id, {
                emailSender: this.env.EMAIL,
                emailFrom: this.env.FOUNDRY_EMAIL_FROM,
                queueProducer: this.env.FOUNDRY_EVENTS_QUEUE,
              });
              evaluated += 1;
            }
            return { evaluated };
          },
        );
      }

      if (event.payload.tasks.includes("metrics.collect") && this.env.FOUNDRY_CACHE) {
        await step.do("invalidate-stale-analytics-caches", async () => {
          const cache = createEnvironmentCache({ kv: this.env.FOUNDRY_CACHE });
          for (const ws of workspaces) {
            await cache.invalidatePrefix(`analytics:${ws.id}:`);
          }
          return { invalidated: workspaces.length };
        });
      }

      emitCloudflareWorkerLog("info", {
        event: "workflow.scheduled.completed",
        metadata: { cron: event.payload.cron, tasks: event.payload.tasks },
      });
    } catch (error) {
      emitCloudflareWorkerLog("error", {
        event: "workflow.scheduled.failed",
        error,
        metadata: { cron: event.payload.cron },
      });
      throw error;
    } finally {
      await database.$disconnect().catch(() => undefined);
    }
  }
}

const worker = {
  async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
    return (
      openNextWorker as {
        fetch(req: Request, e: CloudflareEnv, c: ExecutionContext): Promise<Response>;
      }
    ).fetch(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: CloudflareEnv, ctx: ExecutionContext) {
    const tasks = resolveCronTasks(controller.cron);
    if (tasks.length === 0) return;

    if (env.FOUNDRY_JOBS_WORKFLOW) {
      ctx.waitUntil(
        env.FOUNDRY_JOBS_WORKFLOW.create({
          params: { cron: controller.cron, tasks: [...tasks] },
        }).catch((error) => {
          emitCloudflareWorkerLog("error", {
            event: "cron.workflow_dispatch_failed",
            error,
            metadata: { cron: controller.cron },
          });
        }),
      );
      return;
    }

    if (tasks.includes("alerts.evaluate")) {
      ctx.waitUntil(
        (async () => {
          const database = createDatabaseClient(
            env.HYPERDRIVE ? { hyperdrive: env.HYPERDRIVE } : undefined,
          );
          try {
            const store = new PrismaAlertStore(database);
            const workspaces = await database.workspace.findMany({
              select: { id: true },
              take: 100,
            });
            for (const ws of workspaces) {
              await store.evaluateAndDispatch(ws.id, {
                emailSender: env.EMAIL,
                emailFrom: env.FOUNDRY_EMAIL_FROM,
                queueProducer: env.FOUNDRY_EVENTS_QUEUE,
              });
            }
          } catch (error) {
            emitCloudflareWorkerLog("error", {
              event: "cron.alerts_fallback_failed",
              error,
            });
          } finally {
            await database.$disconnect().catch(() => undefined);
          }
        })(),
      );
    }
  },

  async queue(batch: MessageBatch<FoundryQueueMessage>, env: CloudflareEnv) {
    const handles = batch.messages as unknown as readonly CloudflareQueueMessageHandle[];
    const database = createDatabaseClient(
      env.HYPERDRIVE ? { hyperdrive: env.HYPERDRIVE } : undefined,
    );

    try {
      await processFoundryQueueBatch(handles, async (message) => {
        if (message.kind === "alert_notification") {
          const delivery = await deliverAlertNotification({
            channel: message.channel,
            webhookUrl: message.webhookUrl,
            webhookSecret: message.webhookSecret,
            emailRecipient: message.emailRecipient,
            emailFrom: env.FOUNDRY_EMAIL_FROM,
            emailSender: env.EMAIL,
            event: {
              alertId: message.event.alertId,
              alertName: message.event.alertName ?? "Foundry Alert",
              workspaceId: message.event.workspaceId,
              projectId: message.event.projectId,
              projectName: message.event.projectName,
              severity: message.event.severity as AlertSeverity,
              summary: message.event.summary,
              fingerprint: message.event.fingerprint,
              evaluatedAt: message.event.evaluatedAt,
              channels: message.event.channels as readonly NotificationChannel[],
            },
          });

          if (delivery.status === "failed") {
            throw new Error(delivery.errorMessage ?? "Alert queue delivery failed.");
          }

          await database.notification.create({
            data: {
              workspaceId: message.workspaceId,
              projectId: message.projectId ?? null,
              alertId: message.alertId ?? null,
              channel: message.channel,
              status: "delivered",
              deliveredAt: delivery.deliveredAt ? new Date(delivery.deliveredAt) : new Date(),
              payload: {
                summary: message.event.summary,
                severity: message.event.severity,
                fingerprint: message.event.fingerprint,
                deliveredViaQueue: true,
              },
            },
          });
          return;
        }

        const res = await deliverFoundryWebhook({
          webhookUrl: message.url,
          signingSecret: message.secret,
          eventType: message.eventName as FoundryWebhookEventType,
          deliveryId: randomUUID(),
          workspaceId: message.workspaceId,
          data: message.payload,
        });
        if (!res.delivered) {
          throw new Error(res.errorMessage ?? "Webhook queue delivery failed.");
        }
      });
    } finally {
      await database.$disconnect().catch(() => undefined);
    }
  },
};

export default worker;
