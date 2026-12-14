import { randomUUID } from "node:crypto";
import { computeCrossProjectAnalytics } from "@foundry/analytics";
import { AuthConfigurationError, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  PrismaAnalyticsStore,
  PrismaAuditLogWriter,
  PrismaProviderConnectionStore,
  type PrismaClient,
} from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault, VaultError } from "@foundry/encryption";
import {
  foundryScheduledTasks,
  MemoryCacheStore,
  ScheduledMetricCollectionJob,
  type CollectedMetricPoint,
} from "@foundry/jobs";
import { ProviderLifecycle } from "@foundry/providers-core";
import { createSupabaseProvider } from "@foundry/providers-supabase";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
  WorkspaceScopeError,
} from "@foundry/security";
import {
  createRequestAuth,
  createRequestCache,
  createRequestRateLimiter,
  getFoundryCloudflareContext,
} from "@/lib/cloudflare-runtime";
import {
  analyticsCacheKey,
  AnalyticsRequestValidationError,
  parseAnalyticsGetRequest,
  parseAnalyticsPostRequest,
} from "@/lib/analytics-management";

const analyticsRateLimiter = new FixedWindowRateLimiter(60, 60_000);
const sharedFallbackCache = new MemoryCacheStore();

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

async function resolveWorkspaceContext(
  request: Request,
  cfEnv?: Partial<CloudflareEnv>,
  requestedWorkspaceId?: string,
) {
  const { auth, database } = createRequestAuth(cfEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return {
      database,
      error: errorResponse("UNAUTHENTICATED", "A valid session is required.", 401),
    } as const;
  }

  const membership = await database.workspaceMember.findFirst({
    where: {
      userId: session.user.id,
      ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: {
      workspaceId: true,
      role: true,
      workspace: { select: { id: true, name: true, organizationId: true } },
    },
  });

  if (!membership) {
    return {
      database,
      error: errorResponse("FORBIDDEN", "You do not have access to this workspace.", 403),
    } as const;
  }

  const principal: AuthenticatedPrincipal = {
    userId: session.user.id,
    organizationId: membership.workspace.organizationId,
    workspaceId: membership.workspaceId,
    role: membership.role,
  };

  return { database, session, membership, principal } as const;
}

export async function GET(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const parsed = parseAnalyticsGetRequest(request.url);
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceContext(request, cf.env, parsed.workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const cache = createRequestCache(cf.env, sharedFallbackCache);
    const key = analyticsCacheKey(membership.workspaceId, parsed.windowDays);
    const audit = new PrismaAuditLogWriter(database!);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "analytics.read",
        action: "analytics.overview.read",
        resourceType: "workspace_analytics",
        resourceId: membership.workspaceId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", analyticsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          if (!parsed.bypassCache) {
            const cached = await cache.get<ReturnType<typeof computeCrossProjectAnalytics>>(key);
            if (cached) {
              return {
                workspace: {
                  id: membership.workspace.id,
                  name: membership.workspace.name,
                  actorRole: membership.role,
                },
                cacheHit: true,
                schedules: foundryScheduledTasks,
                summary: cached,
              };
            }
          }

          const store = new PrismaAnalyticsStore(database!);
          const input = await store.loadWorkspaceAnalyticsInput(
            membership.workspaceId,
            parsed.windowDays,
          );
          const summary = computeCrossProjectAnalytics({
            projects: input.projects,
            activity: input.activity,
            windowDays: parsed.windowDays,
          });
          await cache.set(key, summary, 120);

          return {
            workspace: {
              id: membership.workspace.id,
              name: membership.workspace.name,
              actorRole: membership.role,
            },
            cacheHit: false,
            schedules: foundryScheduledTasks,
            summary,
          };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AnalyticsRequestValidationError) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
      return errorResponse("FORBIDDEN", "You cannot access workspace analytics.", 403);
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
    return errorResponse("ANALYTICS_READ_FAILED", "Unable to compute workspace analytics.", 500);
  } finally {
    await database?.$disconnect();
  }
}

export async function POST(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const parsed = await parseAnalyticsPostRequest(request);
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceContext(request, cf.env, parsed.workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const cache = createRequestCache(cf.env, sharedFallbackCache);
    const audit = new PrismaAuditLogWriter(database!);
    const analyticsStore = new PrismaAnalyticsStore(database!);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: parsed.operation === "toggle-favorite" ? "project.view" : "analytics.read",
        action: `analytics.${parsed.operation}`,
        resourceType: "workspace_analytics",
        resourceId:
          parsed.operation === "toggle-favorite" ? parsed.projectId : membership.workspaceId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", analyticsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          if (parsed.operation === "toggle-favorite") {
            const owned = await database!.project.findFirst({
              where: { id: parsed.projectId, workspaceId: membership.workspaceId },
              select: { id: true },
            });
            if (!owned) {
              throw new WorkspaceScopeError(membership.workspaceId);
            }
            const favoriteProjectIds = await analyticsStore.toggleFavoriteProject(
              membership.workspaceId,
              parsed.projectId,
              parsed.favorite,
            );
            await cache.invalidatePrefix(`analytics:${membership.workspaceId}:`);
            return { favoriteProjectIds };
          }

          // collect-snapshots via idempotent ScheduledMetricCollectionJob
          const connectionStore = new PrismaProviderConnectionStore(database!);
          const vault = new CredentialVault(createKeyringFromEnvironment());
          const job = new ScheduledMetricCollectionJob(
            {
              async listTargets(wsId) {
                const projects = await database!.project.findMany({
                  where: { workspaceId: wsId ?? membership.workspaceId },
                  select: { id: true, workspaceId: true },
                });
                return projects.map((p) => ({ workspaceId: p.workspaceId, projectId: p.id }));
              },
              async collectProjectMetrics(target) {
                const conn = await database!.providerConnection.findFirst({
                  where: { projectId: target.projectId, provider: "supabase" },
                  orderBy: { createdAt: "asc" },
                  select: { id: true },
                });
                if (!conn) return [];
                const stored = await connectionStore.findById(conn.id);
                if (!stored) return [];
                const creds = vault.decrypt(stored.credential);
                const provider = createSupabaseProvider(creds);
                const lifecycle = new ProviderLifecycle(provider);
                try {
                  const status = await lifecycle.connect();
                  if (status.state === "disconnected") return [];
                  const points: CollectedMetricPoint[] = [];
                  if (provider.services.auth?.getAuthAnalytics) {
                    const authAnalytics = await provider.services.auth.getAuthAnalytics();
                    if (authAnalytics.totalUsers !== null) {
                      points.push({
                        metricName: "auth.users",
                        value: authAnalytics.totalUsers,
                        unit: "users",
                        source: "scheduled.auth",
                      });
                    }
                  }
                  if (provider.services.storage?.getStorageAnalytics) {
                    const storageAnalytics = await provider.services.storage.getStorageAnalytics();
                    if (storageAnalytics.status !== "unavailable") {
                      points.push({
                        metricName: "storage.bytes",
                        value: storageAnalytics.totalBytes,
                        unit: "bytes",
                        source: "scheduled.storage",
                      });
                    }
                  }
                  if (provider.services.metrics?.getPerformanceSummary) {
                    const perf = await provider.services.metrics.getPerformanceSummary();
                    if (perf.activeConnections !== null) {
                      points.push({
                        metricName: "performance.active_connections",
                        value: perf.activeConnections,
                        unit: "connections",
                        source: "scheduled.metrics",
                      });
                    }
                  }
                  return points;
                } finally {
                  await lifecycle.close();
                }
              },
              async persistBucketedSnapshots(input) {
                return analyticsStore.persistBucketedSnapshots(input);
              },
            },
            cache,
          );

          const result = await job.execute({
            workspaceId: membership.workspaceId,
            intervalMinutes: parsed.intervalMinutes,
          });
          return { collection: result };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof VaultError) {
      return errorResponse(error.code, "Credential encryption is not configured.", 503);
    }
    if (error instanceof AnalyticsRequestValidationError) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
      return errorResponse("FORBIDDEN", "You cannot modify workspace analytics.", 403);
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
    return errorResponse("ANALYTICS_MUTATION_FAILED", "Unable to update workspace analytics.", 500);
  } finally {
    await database?.$disconnect();
  }
}
