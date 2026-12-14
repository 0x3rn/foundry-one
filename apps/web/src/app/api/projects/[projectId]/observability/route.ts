import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaProviderConnectionStore,
} from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault, VaultError } from "@foundry/encryption";
import { groupRecurringErrors } from "@foundry/observability";
import {
  ProviderError,
  ProviderLifecycle,
  type BackendProvider,
  type ErrorGroupEntry,
  type LogQueryResult,
  type NormalizedFunction,
  type ObservabilityCapabilities,
  type PerformanceSummary,
} from "@foundry/providers-core";
import { FirebaseCredentialError } from "@foundry/providers-firebase";
import { SupabaseCredentialError } from "@foundry/providers-supabase";
import { createProviderFromConnection } from "@/lib/provider-factory";
import {
  AuthorizationError,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
  type Permission,
} from "@foundry/security";
import {
  ObservabilityRequestValidationError,
  parseObservabilityGetRequest,
  scrubObservabilityAuditMetadata,
} from "@/lib/observability-management";

const observabilityRateLimiter = new FixedWindowRateLimiter(90, 60_000);
const MIN_SNAPSHOT_INTERVAL_MS = 60_000;

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function defaultCapabilities(provider: BackendProvider): ObservabilityCapabilities {
  return {
    functionsList: Boolean(provider.services.functions),
    functionDetails: Boolean(provider.services.functions?.getFunctionDetail),
    functionLogs: Boolean(provider.services.logs),
    apiLogs: Boolean(provider.services.logs),
    databaseLogs: Boolean(provider.services.logs),
    authLogs: Boolean(provider.services.logs),
    storageLogs: Boolean(provider.services.logs),
    systemLogs: Boolean(provider.services.logs),
    errorGrouping: Boolean(provider.services.logs),
    slowQueries: Boolean(provider.services.metrics),
    databasePerformance: Boolean(provider.services.metrics),
    apiLatency: Boolean(provider.services.metrics),
  };
}

async function maybeRecordAggregateSnapshots(
  database: ReturnType<typeof createDatabaseClient>,
  projectId: string,
  source: string,
  values: {
    readonly functionsCount?: number;
    readonly errorGroupCount?: number;
    readonly performance?: PerformanceSummary;
  },
): Promise<void> {
  const latest = await database.metricSnapshot.findFirst({
    where: {
      projectId,
      metricName: {
        in: [
          "observability.functions.count",
          "observability.errors.groups",
          "performance.cache_hit_ratio",
          "performance.active_connections",
        ],
      },
    },
    orderBy: { capturedAt: "desc" },
    select: { capturedAt: true },
  });
  if (latest && Date.now() - latest.capturedAt.getTime() < MIN_SNAPSHOT_INTERVAL_MS) {
    return;
  }

  const capturedAt = new Date();
  const entries: Array<{
    projectId: string;
    metricName: string;
    value: number;
    unit: string;
    source: string;
    capturedAt: Date;
  }> = [];

  if (values.functionsCount !== undefined) {
    entries.push({
      projectId,
      metricName: "observability.functions.count",
      value: values.functionsCount,
      unit: "functions",
      source,
      capturedAt,
    });
  }
  if (values.errorGroupCount !== undefined) {
    entries.push({
      projectId,
      metricName: "observability.errors.groups",
      value: values.errorGroupCount,
      unit: "groups",
      source,
      capturedAt,
    });
  }
  if (
    values.performance?.cacheHitRatio !== null &&
    values.performance?.cacheHitRatio !== undefined
  ) {
    entries.push({
      projectId,
      metricName: "performance.cache_hit_ratio",
      value: values.performance.cacheHitRatio,
      unit: "percent",
      source,
      capturedAt,
    });
  }
  if (
    values.performance?.activeConnections !== null &&
    values.performance?.activeConnections !== undefined
  ) {
    entries.push({
      projectId,
      metricName: "performance.active_connections",
      value: values.performance.activeConnections,
      unit: "connections",
      source,
      capturedAt,
    });
  }

  if (entries.length === 0) return;
  try {
    await database.metricSnapshot.createMany({ data: entries, skipDuplicates: true });
  } catch {
    // Do not fail observability reads when snapshot recording hits a transient error.
  }
}

function handleObservabilityError(error: unknown, forbiddenMessage: string): Response | undefined {
  if (error instanceof AuthConfigurationError) {
    return errorResponse(error.code, error.message, 503);
  }
  if (
    error instanceof ObservabilityRequestValidationError ||
    error instanceof SupabaseCredentialError ||
    error instanceof FirebaseCredentialError
  ) {
    return errorResponse(error.code, error.message, 400);
  }
  if (error instanceof VaultError) {
    return errorResponse(error.code, "Credential encryption is not configured.", 503);
  }
  if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
    return errorResponse("FORBIDDEN", forbiddenMessage, 403);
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
  if (error instanceof ProviderError) {
    return errorResponse(
      error.code,
      error.message,
      error.code === "capability_unsupported"
        ? 409
        : error.code === "invalid_configuration"
          ? 400
          : error.code === "permission_missing"
            ? 403
            : 502,
    );
  }
  return undefined;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    const parsed = parseObservabilityGetRequest(request.url);
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) {
      return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    }
    if (!projectId.trim()) {
      return errorResponse("INVALID_PROJECT", "A project is required.", 400);
    }

    database = createDatabaseClient();
    const project = await database.project.findFirst({
      where: {
        id: projectId,
        workspace: { members: { some: { userId: session.user.id } } },
      },
      select: {
        id: true,
        name: true,
        environment: true,
        workspaceId: true,
        workspace: {
          select: {
            organizationId: true,
            members: { where: { userId: session.user.id }, select: { role: true }, take: 1 },
          },
        },
        providerConnections: {
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { id: true, provider: true },
        },
      },
    });

    if (!project) {
      return errorResponse("FORBIDDEN", "You cannot access this project.", 403);
    }
    const membership = project.workspace.members[0];
    const connection = project.providerConnections[0];
    if (!membership || !connection) {
      return errorResponse(
        "OBSERVABILITY_UNAVAILABLE",
        "Connect a provider project before inspecting observability.",
        409,
      );
    }

    const store = new PrismaProviderConnectionStore(database);
    const storedConnection = await store.findById(connection.id);
    if (!storedConnection) {
      return errorResponse(
        "OBSERVABILITY_UNAVAILABLE",
        "The provider connection is unavailable.",
        409,
      );
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: project.workspace.organizationId,
      workspaceId: project.workspaceId,
      role: membership.role,
    };

    const permission: Permission =
      parsed.resource === "functions" || parsed.resource === "function-detail"
        ? "functions.read"
        : "analytics.read";

    const audit = new PrismaAuditLogWriter(database);
    const scopeResolver = {
      async projectBelongsToWorkspace(targetProjectId: string, workspaceId: string) {
        const match = await database!.project.findFirst({
          where: { id: targetProjectId, workspaceId },
          select: { id: true },
        });
        return Boolean(match);
      },
    };

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action: `observability.${parsed.resource}.read`,
        provider: storedConnection.provider,
        resourceType: "observability",
        ...(parsed.functionId ? { resourceId: parsed.functionId } : {}),
        requestId: requestId(request),
        rateLimiter: observabilityRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        metadata: scrubObservabilityAuditMetadata({ resource: parsed.resource }),
        execute: async () => {
          const vault = new CredentialVault(createKeyringFromEnvironment());
          const credentials = vault.decrypt(storedConnection.credential);
          const provider = await createProviderFromConnection({
            provider: storedConnection.provider,
            credentials,
          });
          lifecycle = new ProviderLifecycle(provider);
          const state = await lifecycle.connect();
          if (state.state === "disconnected" || state.state === "credentials_expired") {
            throw new ProviderError(
              "provider_unavailable",
              `The connected ${storedConnection.provider} project is currently unavailable.`,
              {
                provider: storedConnection.provider,
                operation: `observability.${parsed.resource}`,
                retryable: true,
              },
            );
          }

          const capabilities = provider.services.functions?.getObservabilityCapabilities
            ? await provider.services.functions.getObservabilityCapabilities()
            : defaultCapabilities(provider);

          if (parsed.resource === "function-detail") {
            if (!provider.services.functions?.getFunctionDetail || !parsed.functionId) {
              throw new ProviderError(
                "capability_unsupported",
                "Function detail inspection is unavailable for this connection.",
                { provider: storedConnection.provider, operation: "inspect Function detail" },
              );
            }
            const detail = await provider.services.functions.getFunctionDetail(parsed.functionId);
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              functionDetail: detail,
            };
          }

          if (parsed.resource === "functions") {
            let functionsStatus: "available" | "unavailable" = "unavailable";
            let functionsReason: string | undefined;
            let functions: readonly NormalizedFunction[] = [];
            if (provider.services.functions) {
              try {
                functions = await provider.services.functions.listFunctions();
                functionsStatus = "available";
              } catch (error) {
                functionsReason =
                  error instanceof Error ? error.message : "Edge Functions could not be listed.";
              }
            }
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              functionsStatus,
              ...(functionsReason ? { functionsReason } : {}),
              functions,
            };
          }

          if (parsed.resource === "logs") {
            const logsResult: LogQueryResult = provider.services.logs?.queryLogs
              ? await provider.services.logs.queryLogs(parsed.logQuery)
              : {
                  status: "unavailable",
                  reason: "Logs provider service is unavailable.",
                  items: [],
                  truncated: false,
                  redactedCount: 0,
                };
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              logs: logsResult,
            };
          }

          if (parsed.resource === "errors") {
            const logsResult: LogQueryResult = provider.services.logs?.queryLogs
              ? await provider.services.logs.queryLogs({
                  ...parsed.logQuery,
                  severities: ["error", "fatal"],
                  limit: 200,
                })
              : {
                  status: "unavailable",
                  reason: "Logs provider service is unavailable.",
                  items: [],
                  truncated: false,
                  redactedCount: 0,
                };
            const errorGroups: readonly ErrorGroupEntry[] =
              logsResult.status === "unavailable" ? [] : groupRecurringErrors(logsResult.items);
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              errorsStatus: logsResult.status,
              ...(logsResult.reason ? { errorsReason: logsResult.reason } : {}),
              errorGroups,
            };
          }

          if (parsed.resource === "performance") {
            const performance: PerformanceSummary = provider.services.metrics?.getPerformanceSummary
              ? await provider.services.metrics.getPerformanceSummary()
              : {
                  status: "unavailable",
                  reason: "Performance telemetry is unavailable for this provider.",
                  capturedAt: new Date().toISOString(),
                  cacheHitRatio: null,
                  activeConnections: null,
                  maxConnections: null,
                  longRunningTransactions: null,
                  blockedLocks: null,
                  apiAvgLatencyMs: null,
                  functionAvgLatencyMs: null,
                  slowQueries: [],
                  tableSizes: [],
                  unavailableMetrics: [],
                };
            await maybeRecordAggregateSnapshots(
              database!,
              project.id,
              `${storedConnection.provider}.observability`,
              {
                performance,
              },
            );
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              performance,
            };
          }

          // overview
          let functionsStatus: "available" | "unavailable" = "unavailable";
          let functionsReason: string | undefined;
          let functions: readonly NormalizedFunction[] = [];
          if (provider.services.functions) {
            try {
              functions = await provider.services.functions.listFunctions();
              functionsStatus = "available";
            } catch (error) {
              functionsReason =
                error instanceof Error ? error.message : "Edge Functions could not be listed.";
            }
          }

          const logsResult: LogQueryResult = provider.services.logs?.queryLogs
            ? await provider.services.logs.queryLogs(parsed.logQuery)
            : {
                status: "unavailable",
                reason: "Logs provider service is unavailable.",
                items: [],
                truncated: false,
                redactedCount: 0,
              };

          const errorGroups: readonly ErrorGroupEntry[] =
            logsResult.status === "unavailable" ? [] : groupRecurringErrors(logsResult.items);

          const performance: PerformanceSummary = provider.services.metrics?.getPerformanceSummary
            ? await provider.services.metrics.getPerformanceSummary()
            : {
                status: "unavailable",
                reason: "Performance telemetry is unavailable.",
                capturedAt: new Date().toISOString(),
                cacheHitRatio: null,
                activeConnections: null,
                maxConnections: null,
                longRunningTransactions: null,
                blockedLocks: null,
                apiAvgLatencyMs: null,
                functionAvgLatencyMs: null,
                slowQueries: [],
                tableSizes: [],
                unavailableMetrics: [],
              };

          await maybeRecordAggregateSnapshots(
            database!,
            project.id,
            `${storedConnection.provider}.observability`,
            {
              ...(functionsStatus === "available" ? { functionsCount: functions.length } : {}),
              ...(logsResult.status !== "unavailable"
                ? { errorGroupCount: errorGroups.length }
                : {}),
              performance,
            },
          );

          return {
            project: {
              id: project.id,
              name: project.name,
              environment: project.environment,
              provider: storedConnection.provider,
              actorRole: membership.role,
            },
            capabilities,
            functionsStatus,
            ...(functionsReason ? { functionsReason } : {}),
            functions,
            logs: logsResult,
            errorGroups,
            performance,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleObservabilityError(
      error,
      "You do not have permission to view observability telemetry for this project.",
    );
    if (handled) return handled;
    return errorResponse(
      "OBSERVABILITY_READ_FAILED",
      "Unable to load observability telemetry.",
      500,
    );
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
