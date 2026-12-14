import { randomUUID } from "node:crypto";
import {
  buildGlobalAttentionQueue,
  computeCostMonitoringSummary,
  detectMetricAnomalies,
  type AnomalyMetricKind,
  type AttentionHealthInput,
  type AttentionSecurityInput,
  type MetricSamplePoint,
  type MetricSeriesInput,
  type ProjectCostInput,
} from "@foundry/analytics";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  createDatabaseClient,
  PrismaAnalyticsStore,
  PrismaAuditLogWriter,
} from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
  WorkspaceScopeError,
} from "@foundry/security";
import {
  AnalyticsRequestValidationError,
  parseAnalyticsGetRequest,
} from "@/lib/analytics-management";

const costAnalyticsRateLimiter = new FixedWindowRateLimiter(60, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

const ANOMALY_METRIC_MAP: ReadonlyArray<{
  readonly snapshotName: string;
  readonly anomalyKind: AnomalyMetricKind;
}> = [
  { snapshotName: "storage_size_bytes", anomalyKind: "storage_spike" },
  { snapshotName: "auth_users", anomalyKind: "auth_spike" },
  { snapshotName: "firestore_writes", anomalyKind: "write_spike" },
  { snapshotName: "database_writes", anomalyKind: "write_spike" },
  { snapshotName: "function_errors", anomalyKind: "function_error_spike" },
  { snapshotName: "firestore_reads", anomalyKind: "firebase_read_spike" },
];

export async function GET(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) {
      return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    }

    const parsed = parseAnalyticsGetRequest(request.url);
    const client = createDatabaseClient();
    database = client;

    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        workspaceId: true,
        role: true,
        workspace: { select: { id: true, name: true, organizationId: true } },
      },
    });

    if (!membership) {
      return errorResponse("FORBIDDEN", "You do not have access to this workspace.", 403);
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };

    const audit = new PrismaAuditLogWriter(client);
    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "analytics.read",
        action: "analytics.costs_anomalies.read",
        resourceType: "workspace_analytics",
        resourceId: membership.workspaceId,
        requestId: requestId(request),
        rateLimiter: costAnalyticsRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => {
          const store = new PrismaAnalyticsStore(client);
          const input = await store.loadWorkspaceAnalyticsInput(
            membership.workspaceId,
            parsed.windowDays,
          );

          const costInputs: ProjectCostInput[] = [];
          const seriesInputs: MetricSeriesInput[] = [];
          const securityInputs: AttentionSecurityInput[] = [];
          const healthInputs: AttentionHealthInput[] = [];

          for (const project of input.projects) {
            const primaryConn = project.connections[0];
            const provider = primaryConn?.provider ?? "unknown";
            const latestByMetric = new Map<string, number>();
            const samplesByMetric = new Map<string, MetricSamplePoint[]>();

            for (const snap of project.snapshots) {
              if (!latestByMetric.has(snap.metricName)) {
                latestByMetric.set(snap.metricName, snap.value);
              }
              const list = samplesByMetric.get(snap.metricName) ?? [];
              list.push({ capturedAt: snap.capturedAt, value: snap.value });
              samplesByMetric.set(snap.metricName, list);
            }

            const billingMonthlyUsd: Partial<
              Record<
                "databaseCompute" | "readsWrites" | "storage" | "bandwidth" | "functions",
                number
              >
            > = {};
            const mapBilling = (
              key: string,
              target: "databaseCompute" | "readsWrites" | "storage" | "bandwidth" | "functions",
            ) => {
              const val = latestByMetric.get(key);
              if (val !== undefined && Number.isFinite(val) && val >= 0) {
                billingMonthlyUsd[target] = val;
              }
            };
            mapBilling("billing_database_usd", "databaseCompute");
            mapBilling("billing_reads_writes_usd", "readsWrites");
            mapBilling("billing_storage_usd", "storage");
            mapBilling("billing_bandwidth_usd", "bandwidth");
            mapBilling("billing_functions_usd", "functions");

            costInputs.push({
              projectId: project.id,
              projectName: project.name,
              provider,
              environment: project.environment,
              ...(Object.keys(billingMonthlyUsd).length > 0 ? { billingMonthlyUsd } : {}),
              usage: {
                databaseBytes: latestByMetric.get("database_size_bytes") ?? null,
                storageBytes: latestByMetric.get("storage_size_bytes") ?? null,
                bandwidthBytes: latestByMetric.get("bandwidth_bytes") ?? null,
                functionInvocations: latestByMetric.get("function_invocations") ?? null,
                documentReads: latestByMetric.get("firestore_reads") ?? null,
                documentWrites:
                  latestByMetric.get("firestore_writes") ??
                  latestByMetric.get("database_writes") ??
                  null,
                authUsers: latestByMetric.get("auth_users") ?? null,
              },
            });

            for (const mapping of ANOMALY_METRIC_MAP) {
              const metricSamples = samplesByMetric.get(mapping.snapshotName);
              if (metricSamples && metricSamples.length > 0) {
                seriesInputs.push({
                  projectId: project.id,
                  projectName: project.name,
                  provider,
                  environment: project.environment,
                  metric: mapping.anomalyKind,
                  samples: metricSamples,
                });
              }
            }

            securityInputs.push({
              projectId: project.id,
              projectName: project.name,
              provider,
              environment: project.environment,
              securityScore: project.latestSecurityScore ?? null,
              openFindingsCount: project.openFindingsCount,
              criticalFindingsCount: project.criticalFindingsCount,
            });

            if (primaryConn) {
              const mappedStatus: AttentionHealthInput["status"] =
                primaryConn.status === "healthy"
                  ? "healthy"
                  : primaryConn.status === "degraded"
                    ? "degraded"
                    : primaryConn.status === "disconnected" ||
                        primaryConn.status === "credentials_expired" ||
                        primaryConn.status === "permission_missing"
                      ? "unreachable"
                      : "unknown";
              healthInputs.push({
                projectId: project.id,
                projectName: project.name,
                provider,
                environment: project.environment,
                status: mappedStatus,
                checkedAt: primaryConn.lastCheckedAt ?? project.createdAt,
              });
            }
          }

          const costSummary = computeCostMonitoringSummary(costInputs);
          const anomalyReport = detectMetricAnomalies(seriesInputs);
          const attentionQueue = buildGlobalAttentionQueue({
            costs: costSummary,
            anomalies: anomalyReport,
            security: securityInputs,
            health: healthInputs,
          });

          return {
            workspace: {
              id: membership.workspace.id,
              name: membership.workspace.name,
            },
            windowDays: parsed.windowDays,
            costSummary,
            anomalyReport,
            attentionQueue,
          };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (error instanceof AnalyticsRequestValidationError) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
      return errorResponse("FORBIDDEN", "You cannot access workspace cost analytics.", 403);
    }
    if (error instanceof RateLimitError) {
      return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)),
        },
      });
    }
    return errorResponse("INTERNAL_ERROR", "Unable to compute cost and anomaly analytics.", 500);
  } finally {
    await database?.$disconnect().catch(() => undefined);
  }
}
