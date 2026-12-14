import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  ConfirmationChallengeError,
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaConfirmationChallengeStore,
  PrismaProviderConnectionStore,
  PrismaSecurityFindingStore,
  SecurityFindingNotFoundError,
} from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault, VaultError } from "@foundry/encryption";
import {
  ProviderError,
  ProviderLifecycle,
  type DatabaseExposureEntry,
  type SecurityCapabilities,
  type SecurityProvider,
} from "@foundry/providers-core";
import { FirebaseCredentialError } from "@foundry/providers-firebase";
import { SupabaseCredentialError } from "@foundry/providers-supabase";
import type { ProviderName } from "@foundry/types";
import { createProviderFromConnection } from "@/lib/provider-factory";
import {
  assertPermission,
  AuthorizationError,
  computeSecurityScore,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  ProjectScopeError,
  RateLimitError,
  RlsSqlValidationError,
  type Permission,
  type SensitiveAction,
} from "@foundry/security";
import {
  isDestructiveRlsOperation,
  parseSecurityGetRequest,
  parseSecurityPostRequest,
  scrubSecurityAuditMetadata,
  SecurityRequestValidationError,
} from "@/lib/security-center";

const securityRateLimiter = new FixedWindowRateLimiter(60, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

function defaultSecurityCapabilities(service: SecurityProvider): SecurityCapabilities {
  return {
    databaseScan: Boolean(service.runSecurityScan),
    storageScan: Boolean(service.runSecurityScan),
    authScan: false,
    functionsScan: false,
    rlsInspect: Boolean(service.listTablePolicies),
    rlsMutate: Boolean(service.applyRlsMutation),
    exposureMatrix: Boolean(service.listTablePolicies),
  };
}

function handleSecurityRouteError(error: unknown, forbiddenMessage: string): Response | undefined {
  if (error instanceof AuthConfigurationError) {
    return errorResponse(error.code, error.message, 503);
  }
  if (
    error instanceof SecurityRequestValidationError ||
    error instanceof SupabaseCredentialError ||
    error instanceof FirebaseCredentialError ||
    error instanceof RlsSqlValidationError
  ) {
    return errorResponse(error.code, error.message, 400);
  }
  if (error instanceof SecurityFindingNotFoundError) {
    return errorResponse(error.code, error.message, 404);
  }
  if (error instanceof VaultError) {
    return errorResponse(error.code, "Credential encryption is not configured.", 503);
  }
  if (error instanceof ConfirmationChallengeError) {
    return errorResponse(error.code, error.message, 409);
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

async function resolveProjectSecurityContext(request: Request, projectId: string) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    return {
      error: errorResponse("UNAUTHENTICATED", "A valid session is required.", 401),
    } as const;
  }

  if (!projectId.trim()) {
    return { error: errorResponse("INVALID_PROJECT", "A project is required.", 400) } as const;
  }

  const client = createDatabaseClient();
  const project = await client.project.findFirst({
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
    return {
      database: client,
      error: errorResponse("FORBIDDEN", "You cannot access this project.", 403),
    } as const;
  }

  const membership = project.workspace.members[0];
  const connection = project.providerConnections[0];
  if (!membership || !connection) {
    return {
      database: client,
      error: errorResponse(
        "SECURITY_UNAVAILABLE",
        "Connect a provider project before running security scans.",
        409,
      ),
    } as const;
  }

  const store = new PrismaProviderConnectionStore(client);
  const storedConnection = await store.findById(connection.id);
  if (!storedConnection) {
    return {
      database: client,
      error: errorResponse("SECURITY_UNAVAILABLE", "The provider connection is unavailable.", 409),
    } as const;
  }

  const principal: AuthenticatedPrincipal = {
    userId: session.user.id,
    organizationId: project.workspace.organizationId,
    workspaceId: project.workspaceId,
    role: membership.role,
  };

  return {
    database: client,
    session,
    project,
    membership,
    storedConnection,
    principal,
    audit: new PrismaAuditLogWriter(client),
    findingStore: new PrismaSecurityFindingStore(client),
    challengeStore: new PrismaConfirmationChallengeStore(client),
    scopeResolver: {
      async projectBelongsToWorkspace(targetProjectId: string, workspaceId: string) {
        const match = await client.project.findFirst({
          where: { id: targetProjectId, workspaceId },
          select: { id: true },
        });
        return Boolean(match);
      },
    },
  } as const;
}

async function connectSecurityProvider(
  providerName: ProviderName,
  encryptedCredential: NonNullable<
    Awaited<ReturnType<PrismaProviderConnectionStore["findById"]>>
  >["credential"],
  operation: string,
): Promise<{ readonly lifecycle: ProviderLifecycle; readonly service: SecurityProvider }> {
  const vault = new CredentialVault(createKeyringFromEnvironment());
  const credentials = vault.decrypt(encryptedCredential);
  const provider = await createProviderFromConnection({ provider: providerName, credentials });
  const lifecycle = new ProviderLifecycle(provider);
  const connectionState = await lifecycle.connect();
  if (connectionState.state === "disconnected" || connectionState.state === "credentials_expired") {
    await lifecycle.close();
    throw new ProviderError(
      "provider_unavailable",
      `The connected ${providerName} project is currently unavailable.`,
      { provider: providerName, operation, retryable: true },
    );
  }

  const service = provider.services.security;
  if (!service) {
    await lifecycle.close();
    throw new ProviderError(
      "capability_unsupported",
      "Security scanning is unavailable for this connection.",
      { provider: providerName, operation },
    );
  }

  return { lifecycle, service };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    const parsed = parseSecurityGetRequest(request.url);
    const resolved = await resolveProjectSecurityContext(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) {
      return resolved.error;
    }

    const { project, membership, storedConnection, principal, audit, findingStore, scopeResolver } =
      resolved;

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "security.read",
        action: `security.${parsed.resource}.read`,
        provider: storedConnection.provider,
        resourceType: "security",
        requestId: requestId(request),
        rateLimiter: securityRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const allFindings = await findingStore.listByProject(project.id);
          const filteredFindings = await findingStore.listByProject(project.id, {
            state: parsed.state,
            severity: parsed.severity,
            domain: parsed.domain,
          });
          const score = computeSecurityScore(allFindings);
          const history = await findingStore.getScoreHistory(project.id, 24);

          if (parsed.resource === "findings") {
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              findings: filteredFindings,
              score,
            };
          }

          if (parsed.resource === "history") {
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              score,
              history,
            };
          }

          const connected = await connectSecurityProvider(
            storedConnection.provider,
            storedConnection.credential,
            `security.${parsed.resource}.read`,
          );
          lifecycle = connected.lifecycle;
          const service = connected.service;

          const capabilities = service.getSecurityCapabilities
            ? await service.getSecurityCapabilities()
            : defaultSecurityCapabilities(service);

          if (parsed.resource === "rules") {
            const rules = service.listSecurityRules ? await service.listSecurityRules() : [];
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              rules,
            };
          }

          let exposureMatrix: readonly DatabaseExposureEntry[] = [];
          let exposureStatus: "available" | "unavailable" = "unavailable";
          let exposureReason: string | undefined;

          if (capabilities.exposureMatrix && service.listTablePolicies) {
            try {
              exposureMatrix = await service.listTablePolicies(parsed.schema);
              exposureStatus = "available";
            } catch (error) {
              exposureReason =
                error instanceof Error
                  ? error.message
                  : "Database exposure inspection could not complete.";
            }
          } else {
            exposureReason =
              "Connect a PostgreSQL database URL on this project to inspect RLS policies and table exposure.";
          }

          if (parsed.resource === "exposure") {
            return {
              project: {
                id: project.id,
                name: project.name,
                environment: project.environment,
                provider: storedConnection.provider,
                actorRole: membership.role,
              },
              capabilities,
              exposureStatus,
              ...(exposureReason ? { exposureReason } : {}),
              exposureMatrix,
            };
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
            score,
            findings: filteredFindings,
            history,
            exposureStatus,
            ...(exposureReason ? { exposureReason } : {}),
            exposureMatrix,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleSecurityRouteError(
      error,
      "You do not have permission to view security findings for this project.",
    );
    if (handled) return handled;
    return errorResponse(
      "SECURITY_READ_FAILED",
      "Unable to inspect project security posture.",
      500,
    );
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const { projectId } = await context.params;
    const parsed = await parseSecurityPostRequest(request);
    const resolved = await resolveProjectSecurityContext(request, projectId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) {
      return resolved.error;
    }

    const {
      project,
      membership,
      storedConnection,
      principal,
      audit,
      findingStore,
      challengeStore,
      scopeResolver,
    } = resolved;

    const permission: Permission =
      parsed.operation === "run-scan"
        ? "security.read"
        : parsed.operation === "preview-rules-deploy" || parsed.operation === "prepare-rules-deploy"
          ? "security.read"
          : parsed.operation === "deploy-rules"
            ? "security.manage"
            : parsed.operation === "apply-rls-mutation" &&
                isDestructiveRlsOperation(parsed.mutation.operation)
              ? "destructive.execute"
              : "security.manage";

    const challengeAction: SensitiveAction | undefined =
      parsed.operation === "deploy-rules"
        ? "security.policy.change"
        : parsed.operation === "apply-rls-mutation"
          ? parsed.mutation.operation === "disable_rls"
            ? "rls.disable"
            : "security.policy.change"
          : undefined;

    if (
      parsed.operation === "apply-rls-mutation" &&
      isDestructiveRlsOperation(parsed.mutation.operation) &&
      membership.role !== "owner" &&
      membership.role !== "admin"
    ) {
      // Enforce security.manage as well as destructive.execute consistently via authorize flow below.
    }

    const auditMetadata = scrubSecurityAuditMetadata({
      operation: parsed.operation,
      ...(parsed.operation === "update-finding-state"
        ? { findingId: parsed.findingId, state: parsed.state }
        : {}),
      ...(parsed.operation === "preview-rls-mutation" ||
      parsed.operation === "prepare-rls-mutation" ||
      parsed.operation === "apply-rls-mutation"
        ? {
            schema: parsed.mutation.schema,
            table: parsed.mutation.table,
            rlsOperation: parsed.mutation.operation,
            ...(parsed.mutation.policyName ? { policyName: parsed.mutation.policyName } : {}),
          }
        : {}),
    });

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action: `security.${parsed.operation}`,
        provider: storedConnection.provider,
        resourceType: "security",
        ...(parsed.operation === "update-finding-state" ? { resourceId: parsed.findingId } : {}),
        ...(parsed.operation === "apply-rls-mutation"
          ? { resourceId: `${parsed.mutation.schema}.${parsed.mutation.table}` }
          : {}),
        requestId: requestId(request),
        rateLimiter: securityRateLimiter,
        rateLimitKey: `${project.workspaceId}:${resolved.session.user.id}`,
        metadata: auditMetadata,
        execute: async () => {
          if (parsed.operation === "update-finding-state") {
            const updated = await findingStore.updateFindingState(
              project.id,
              parsed.findingId,
              parsed.state,
            );
            const history = await findingStore.getScoreHistory(project.id, 24);
            return { ...updated, history };
          }

          if (parsed.operation === "prepare-rls-mutation") {
            if (isDestructiveRlsOperation(parsed.mutation.operation)) {
              if (membership.role !== "owner" && membership.role !== "admin") {
                throw new AuthorizationError(membership.role, "destructive.execute");
              }
            }
            const connected = await connectSecurityProvider(
              storedConnection.provider,
              storedConnection.credential,
              "security.prepare-rls-mutation",
            );
            lifecycle = connected.lifecycle;
            if (!connected.service.previewRlsMutation) {
              throw new ProviderError(
                "capability_unsupported",
                "RLS policy preview is unsupported by this provider.",
                { provider: storedConnection.provider, operation: "preview RLS mutation" },
              );
            }
            const preview = await connected.service.previewRlsMutation(parsed.mutation);
            const targetAction: SensitiveAction =
              parsed.mutation.operation === "disable_rls"
                ? "rls.disable"
                : "security.policy.change";
            const challenge = await challengeStore.create({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: resolved.session.user.id,
              action: targetAction,
            });
            return {
              preview,
              challenge: {
                action: targetAction,
                token: challenge.token,
                expiresAt: challenge.expiresAt.toISOString(),
              },
            };
          }

          if (parsed.operation === "prepare-rules-deploy") {
            const connected = await connectSecurityProvider(
              storedConnection.provider,
              storedConnection.credential,
              "security.prepare-rules-deploy",
            );
            lifecycle = connected.lifecycle;
            if (!connected.service.previewRulesDeployment) {
              throw new ProviderError(
                "capability_unsupported",
                "Security rules deployment is unsupported by this provider.",
                { provider: storedConnection.provider, operation: "prepare rules deployment" },
              );
            }
            const preview = await connected.service.previewRulesDeployment({
              target: parsed.target,
              source: parsed.source,
            });
            const challenge = await challengeStore.create({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: resolved.session.user.id,
              action: "security.policy.change",
            });
            return {
              preview,
              challenge: {
                action: "security.policy.change" as const,
                token: challenge.token,
                expiresAt: challenge.expiresAt.toISOString(),
              },
            };
          }

          const connected = await connectSecurityProvider(
            storedConnection.provider,
            storedConnection.credential,
            `security.${parsed.operation}`,
          );
          lifecycle = connected.lifecycle;
          const service = connected.service;

          if (parsed.operation === "preview-rules-deploy") {
            if (!service.previewRulesDeployment) {
              throw new ProviderError(
                "capability_unsupported",
                "Security rules preview is unsupported by this provider.",
                { provider: storedConnection.provider, operation: "preview security rules" },
              );
            }
            const preview = await service.previewRulesDeployment({
              target: parsed.target,
              source: parsed.source,
            });
            return { preview };
          }

          if (parsed.operation === "deploy-rules") {
            assertPermission(membership.role, "security.manage");
            if (!service.deploySecurityRules || !service.runSecurityScan) {
              throw new ProviderError(
                "capability_unsupported",
                "Security rules deployment is unsupported by this provider.",
                { provider: storedConnection.provider, operation: "deploy security rules" },
              );
            }
            await challengeStore.claim({
              workspaceId: project.workspaceId,
              projectId: project.id,
              actorUserId: resolved.session.user.id,
              action: "security.policy.change",
              token: parsed.confirmationToken,
            });
            const deployResult = await service.deploySecurityRules({
              target: parsed.target,
              source: parsed.source,
            });
            const rescan = await service.runSecurityScan();
            const synced = await findingStore.syncScanFindings(
              project.id,
              rescan.findings,
              rescan.degradedDomains,
              `${storedConnection.provider}.security`,
              new Date(rescan.scannedAt),
            );
            const history = await findingStore.getScoreHistory(project.id, 24);
            return {
              deployment: deployResult,
              rescan: {
                status: rescan.status,
                reason: rescan.reason,
                scannedAt: rescan.scannedAt,
                degradedChecks: rescan.degradedChecks,
              },
              findings: synced.findings,
              score: synced.score,
              delta: synced.delta,
              history,
            };
          }

          if (parsed.operation === "preview-rls-mutation") {
            if (!service.previewRlsMutation) {
              throw new ProviderError(
                "capability_unsupported",
                "RLS policy preview is unsupported by this provider.",
                { provider: "supabase", operation: "preview RLS mutation" },
              );
            }
            const preview = await service.previewRlsMutation(parsed.mutation);
            return { preview };
          }

          if (parsed.operation === "run-scan") {
            if (!service.runSecurityScan) {
              throw new ProviderError(
                "capability_unsupported",
                "Security scanning is unsupported by this provider.",
                { provider: "supabase", operation: "run security scan" },
              );
            }
            const report = await service.runSecurityScan();
            const synced = await findingStore.syncScanFindings(
              project.id,
              report.findings,
              report.degradedDomains,
              `${storedConnection.provider}.security`,
              new Date(report.scannedAt),
            );
            const history = await findingStore.getScoreHistory(project.id, 24);
            return {
              report: {
                status: report.status,
                reason: report.reason,
                scannedAt: report.scannedAt,
                capabilities: report.capabilities,
                degradedChecks: report.degradedChecks,
              },
              exposureMatrix: report.exposureMatrix,
              findings: synced.findings,
              score: synced.score,
              delta: synced.delta,
              history,
            };
          }

          // apply-rls-mutation: verify security.manage + challenge + execute + re-scan.
          if (parsed.operation !== "apply-rls-mutation") {
            throw new SecurityRequestValidationError("Unsupported security operation.");
          }
          assertPermission(membership.role, "security.manage");
          if (!service.applyRlsMutation || !service.runSecurityScan) {
            throw new ProviderError(
              "capability_unsupported",
              "Applying RLS policy changes requires a connected PostgreSQL database.",
              { provider: "supabase", operation: "apply RLS mutation" },
            );
          }

          const expectedAction: SensitiveAction = challengeAction ?? "security.policy.change";
          await challengeStore.claim({
            workspaceId: project.workspaceId,
            projectId: project.id,
            actorUserId: resolved.session.user.id,
            action: expectedAction,
            token: parsed.confirmationToken,
          });

          const mutationResult = await service.applyRlsMutation(parsed.mutation);
          const rescan = await service.runSecurityScan();
          const synced = await findingStore.syncScanFindings(
            project.id,
            rescan.findings,
            rescan.degradedDomains,
            `${storedConnection.provider}.security`,
            new Date(rescan.scannedAt),
          );
          const history = await findingStore.getScoreHistory(project.id, 24);

          return {
            mutation: mutationResult,
            rescan: {
              status: rescan.status,
              reason: rescan.reason,
              scannedAt: rescan.scannedAt,
              degradedChecks: rescan.degradedChecks,
            },
            exposureMatrix: rescan.exposureMatrix,
            findings: synced.findings,
            score: synced.score,
            delta: synced.delta,
            history,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    const handled = handleSecurityRouteError(
      error,
      "You do not have permission to modify security findings or RLS policies for this project.",
    );
    if (handled) return handled;
    return errorResponse("SECURITY_MUTATION_FAILED", "Unable to execute security operation.", 500);
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
