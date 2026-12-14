import { randomUUID } from "node:crypto";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  ConfirmationChallengeError,
  createDatabaseClient,
  PrismaAuditLogWriter,
  PrismaConfirmationChallengeStore,
  PrismaProviderConnectionStore,
} from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault, VaultError } from "@foundry/encryption";
import {
  ProviderError,
  ProviderLifecycle,
  type AuthAnalyticsSummary,
  type AuthCapabilities,
  type AuthConfigSummary,
  type AuthProvider,
  type AuthUserListResult,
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
  AuthRequestValidationError,
  parseAuthGetRequest,
  parseAuthMutationBody,
  scrubAuthAuditMetadata,
} from "@/lib/auth-management";

const authRateLimiter = new FixedWindowRateLimiter(60, 60_000);
const SNAPSHOT_MIN_AGE_MS = 15 * 60_000;

interface AuthMetricSnapshotView {
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly capturedAt: string;
}

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

async function listUsersFallback(
  service: AuthProvider,
  page: number,
  perPage: number,
): Promise<AuthUserListResult> {
  if (service.queryUsers) {
    return service.queryUsers({ page, perPage });
  }
  const result = await service.listUsers(String(page));
  return {
    items: result.items,
    page,
    perPage,
    hasNextPage: Boolean(result.nextCursor),
    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
  };
}

function defaultCapabilitiesFromService(service: AuthProvider): AuthCapabilities {
  return {
    users: true,
    createUser: Boolean(service.createUser),
    updateUser: Boolean(service.updateUser),
    deleteUser: Boolean(service.deleteUser),
    banUser: Boolean(service.updateUser),
    verifyUser: Boolean(service.updateUser),
    passwordReset: Boolean(service.sendRecovery || service.updateUser),
    metadataEdit: Boolean(service.updateUser),
    sessionList: false,
    sessionRevoke: Boolean(service.revokeUserSessions),
    providerConfig: false,
    analytics: Boolean(service.getAuthAnalytics),
  };
}

function mapSnapshots(
  rows: ReadonlyArray<{
    readonly metricName: string;
    readonly value: { toString(): string } | number;
    readonly unit: string | null;
    readonly capturedAt: Date;
  }>,
): AuthMetricSnapshotView[] {
  return rows.map((row) => ({
    metricName: row.metricName,
    value: Number(row.value),
    ...(row.unit ? { unit: row.unit } : {}),
    capturedAt: row.capturedAt.toISOString(),
  }));
}

async function maybeRecordAuthSnapshots(
  database: ReturnType<typeof createDatabaseClient>,
  projectId: string,
  analytics: AuthAnalyticsSummary | undefined,
  existingSnapshots: readonly AuthMetricSnapshotView[],
): Promise<AuthMetricSnapshotView[]> {
  if (!analytics || analytics.totalUsers === null) {
    return [...existingSnapshots];
  }

  const latestUsersSnapshot = existingSnapshots.find((item) => item.metricName === "auth.users");
  const latestMs = latestUsersSnapshot ? Date.parse(latestUsersSnapshot.capturedAt) : NaN;
  if (!Number.isNaN(latestMs) && Date.now() - latestMs < SNAPSHOT_MIN_AGE_MS) {
    return [...existingSnapshots];
  }

  const capturedAt = new Date();
  const entries: Array<{
    projectId: string;
    metricName: string;
    value: number;
    unit: string;
    source: string;
    capturedAt: Date;
  }> = [
    {
      projectId,
      metricName: "auth.users",
      value: analytics.totalUsers,
      unit: "users",
      source: analytics.source,
      capturedAt,
    },
  ];
  if (analytics.signups24h !== null) {
    entries.push({
      projectId,
      metricName: "auth.signups_24h",
      value: analytics.signups24h,
      unit: "users",
      source: analytics.source,
      capturedAt,
    });
  }
  if (analytics.activeSignIns24h !== null) {
    entries.push({
      projectId,
      metricName: "auth.signins_24h",
      value: analytics.activeSignIns24h,
      unit: "users",
      source: analytics.source,
      capturedAt,
    });
  }
  if (analytics.activeSessions !== null && analytics.activeSessions !== undefined) {
    entries.push({
      projectId,
      metricName: "auth.active_sessions",
      value: analytics.activeSessions,
      unit: "sessions",
      source: analytics.source,
      capturedAt,
    });
  }

  try {
    await database.metricSnapshot.createMany({ data: entries });
    const appended: AuthMetricSnapshotView[] = entries.map((entry) => ({
      metricName: entry.metricName,
      value: entry.value,
      unit: entry.unit,
      capturedAt: capturedAt.toISOString(),
    }));
    return [...appended, ...existingSnapshots].slice(0, 24);
  } catch {
    return [...existingSnapshots];
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  let lifecycle: ProviderLifecycle | undefined;

  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);

    const { projectId } = await context.params;
    if (!projectId.trim()) return errorResponse("INVALID_PROJECT", "A project is required.", 400);

    const parsed = parseAuthGetRequest(request.url);
    const client = createDatabaseClient();
    database = client;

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
        metricSnapshots: {
          where: {
            metricName: {
              in: [
                "auth.users",
                "users",
                "total_users",
                "auth.signups_24h",
                "auth.signins_24h",
                "auth.active_sessions",
              ],
            },
          },
          orderBy: { capturedAt: "desc" },
          take: 24,
          select: { metricName: true, value: true, unit: true, capturedAt: true },
        },
      },
    });
    if (!project) return errorResponse("FORBIDDEN", "You cannot access this project.", 403);

    const membership = project.workspace.members[0];
    const connection = project.providerConnections[0];
    if (!membership || !connection) {
      return errorResponse(
        "AUTH_UNAVAILABLE",
        "Connect a backend project before managing authentication.",
        409,
      );
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: project.workspace.organizationId,
      workspaceId: project.workspaceId,
      role: membership.role,
    };
    const audit = new PrismaAuditLogWriter(client);
    const scopeResolver = {
      projectBelongsToWorkspace: async (candidateProjectId: string, workspaceId: string) =>
        candidateProjectId === project.id && workspaceId === project.workspaceId,
    };
    const store = new PrismaProviderConnectionStore(client);
    const storedConnection = await store.findById(connection.id);
    if (!storedConnection) {
      return errorResponse("AUTH_UNAVAILABLE", "The provider connection is unavailable.", 409);
    }

    const vault = new CredentialVault(createKeyringFromEnvironment());
    const storedSnapshots = mapSnapshots(project.metricSnapshots);

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission: "auth.read",
        action: `auth.${parsed.resource}.read`,
        provider: connection.provider,
        resourceType: "auth",
        ...(parsed.userId ? { resourceId: parsed.userId } : {}),
        requestId: requestId(request),
        rateLimiter: authRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        execute: async () => {
          const credentials = vault.decrypt(storedConnection.credential);
          const provider = await createProviderFromConnection({
            provider: storedConnection.provider,
            credentials,
          });
          lifecycle = new ProviderLifecycle(provider);
          const connectionState = await lifecycle.connect();
          if (
            connectionState.state === "disconnected" ||
            connectionState.state === "credentials_expired"
          ) {
            throw new ProviderError(
              "provider_unavailable",
              `The connected ${storedConnection.provider} project is currently unavailable.`,
              {
                provider: storedConnection.provider,
                operation: `auth.${parsed.resource}.read`,
                retryable: true,
              },
            );
          }

          const capabilities = await provider.getCapabilities();
          const service = provider.services.auth;
          if (!capabilities.auth || !service) {
            throw new ProviderError(
              "capability_unsupported",
              "Authentication management is unavailable for this connection.",
              { provider: storedConnection.provider, operation: `auth.${parsed.resource}.read` },
            );
          }

          if (parsed.resource === "users") {
            if (service.queryUsers) {
              return service.queryUsers(parsed.query);
            }
            return listUsersFallback(service, parsed.query.page ?? 1, parsed.query.perPage ?? 25);
          }

          if (parsed.resource === "user") {
            if (!service.getUser) {
              throw new ProviderError(
                "capability_unsupported",
                "User inspection is unsupported by this provider.",
                { provider: storedConnection.provider, operation: "auth.user.read" },
              );
            }
            return service.getUser(parsed.userId as string);
          }

          if (parsed.resource === "config") {
            if (!service.getAuthConfig) {
              return {
                provider: storedConnection.provider,
                status: "unsupported",
                reason: "Auth provider configuration inspection is unsupported by this adapter.",
                providers: [],
                healthIssues: [],
              } satisfies AuthConfigSummary;
            }
            return service.getAuthConfig();
          }

          if (parsed.resource === "analytics") {
            const analytics = service.getAuthAnalytics
              ? await service.getAuthAnalytics()
              : undefined;
            const snapshots = await maybeRecordAuthSnapshots(
              client,
              project.id,
              analytics,
              storedSnapshots,
            );
            return { analytics, snapshots };
          }

          const authCapabilities = service.getAuthCapabilities
            ? await service.getAuthCapabilities()
            : defaultCapabilitiesFromService(service);
          const users = await listUsersFallback(
            service,
            parsed.query.page ?? 1,
            parsed.query.perPage ?? 25,
          );
          const config: AuthConfigSummary = service.getAuthConfig
            ? await service.getAuthConfig()
            : {
                provider: storedConnection.provider,
                status: "unsupported",
                reason: "Provider configuration is unsupported.",
                providers: [],
                healthIssues: [],
              };
          const analytics = service.getAuthAnalytics ? await service.getAuthAnalytics() : undefined;
          const snapshots = await maybeRecordAuthSnapshots(
            client,
            project.id,
            analytics,
            storedSnapshots,
          );

          return {
            project: {
              id: project.id,
              name: project.name,
              environment: project.environment.toLowerCase(),
              provider: storedConnection.provider,
              actorRole: membership.role,
            },
            capabilities: authCapabilities,
            users,
            config,
            analytics,
            snapshots,
          };
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (
      error instanceof AuthRequestValidationError ||
      error instanceof SupabaseCredentialError ||
      error instanceof FirebaseCredentialError
    ) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof VaultError) {
      return errorResponse(error.code, "Credential encryption is not configured.", 503);
    }
    if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
      return errorResponse("FORBIDDEN", "You are not allowed to view managed auth users.", 403);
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
    throw error;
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
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);

    const { projectId } = await context.params;
    if (!projectId.trim()) return errorResponse("INVALID_PROJECT", "A project is required.", 400);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorResponse("INVALID_JSON", "Request body must be valid JSON.", 400);
    }

    const input = parseAuthMutationBody(body);

    const client = createDatabaseClient();
    database = client;
    const project = await client.project.findFirst({
      where: {
        id: projectId,
        workspace: { members: { some: { userId: session.user.id } } },
      },
      select: {
        id: true,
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
    if (!project) return errorResponse("FORBIDDEN", "You cannot access this project.", 403);

    const membership = project.workspace.members[0];
    const connection = project.providerConnections[0];
    if (!membership || !connection) {
      return errorResponse(
        "AUTH_UNAVAILABLE",
        "Connect a backend project before managing authentication.",
        409,
      );
    }

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: project.workspace.organizationId,
      workspaceId: project.workspaceId,
      role: membership.role,
    };
    const audit = new PrismaAuditLogWriter(client);
    const scopeResolver = {
      projectBelongsToWorkspace: async (candidateProjectId: string, workspaceId: string) =>
        candidateProjectId === project.id && workspaceId === project.workspaceId,
    };
    const store = new PrismaProviderConnectionStore(client);
    const storedConnection = await store.findById(connection.id);
    if (!storedConnection) {
      return errorResponse("AUTH_UNAVAILABLE", "The provider connection is unavailable.", 409);
    }

    const vault = new CredentialVault(createKeyringFromEnvironment());
    const confirmationStore = new PrismaConfirmationChallengeStore(client);

    const isDelete = input.operation === "delete-user";
    const isDestructive = isDelete || input.operation === "prepare-delete";
    const permission: Permission = isDestructive ? "destructive.execute" : "auth.manage";
    const action = isDelete ? "user.delete" : `auth.${input.operation}`;

    const data = await executeAuthorizedProjectAction(
      {
        principal,
        workspaceId: project.workspaceId,
        projectId: project.id,
        permission,
        action,
        ...(isDelete
          ? {
              expectedConfirmation: {
                action: "user.delete" as const,
                token: input.confirmationToken as string,
              },
              providedConfirmation: {
                action: "user.delete" as const,
                token: input.confirmationToken as string,
              },
            }
          : {}),
        provider: storedConnection.provider,
        resourceType: "auth_user",
        ...(input.userId ? { resourceId: input.userId } : {}),
        requestId: requestId(request),
        rateLimiter: authRateLimiter,
        rateLimitKey: `${project.workspaceId}:${session.user.id}`,
        metadata: scrubAuthAuditMetadata(input),
        execute: async () => {
          const credentials = vault.decrypt(storedConnection.credential);
          const provider = await createProviderFromConnection({
            provider: storedConnection.provider,
            credentials,
          });
          lifecycle = new ProviderLifecycle(provider);
          const connectionState = await lifecycle.connect();
          if (
            connectionState.state === "disconnected" ||
            connectionState.state === "credentials_expired"
          ) {
            throw new ProviderError(
              "provider_unavailable",
              `The connected ${storedConnection.provider} project is currently unavailable.`,
              { provider: storedConnection.provider, operation: action, retryable: true },
            );
          }

          const capabilities = await provider.getCapabilities();
          const service = provider.services.auth;
          if (!capabilities.auth || !service) {
            throw new ProviderError(
              "capability_unsupported",
              "Authentication management is unavailable for this connection.",
              { provider: storedConnection.provider, operation: action },
            );
          }

          switch (input.operation) {
            case "create-user": {
              if (!service.createUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "User creation is not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.createUser({
                email: input.email as string,
                ...(input.password !== undefined ? { password: input.password } : {}),
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.phone !== undefined ? { phone: input.phone } : {}),
                ...(input.role !== undefined ? { role: input.role } : {}),
                ...(input.emailConfirm !== undefined ? { emailConfirm: input.emailConfirm } : {}),
                ...(input.phoneConfirm !== undefined ? { phoneConfirm: input.phoneConfirm } : {}),
                ...(input.userMetadata ? { userMetadata: input.userMetadata } : {}),
                ...(input.appMetadata ? { appMetadata: input.appMetadata } : {}),
              });
            }

            case "update-user": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "User updates are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                ...(input.email !== undefined ? { email: input.email } : {}),
                ...(input.phone !== undefined ? { phone: input.phone } : {}),
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.role !== undefined ? { role: input.role } : {}),
              });
            }

            case "update-metadata": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Metadata editing is not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                ...(input.userMetadata ? { userMetadata: input.userMetadata } : {}),
                ...(input.appMetadata ? { appMetadata: input.appMetadata } : {}),
              });
            }

            case "change-email": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Email updates are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                email: input.email as string,
                emailConfirm: input.emailConfirm ?? true,
              });
            }

            case "set-password": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Password updates are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                password: input.password as string,
              });
            }

            case "set-verification": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Verification changes are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                ...(input.emailConfirm !== undefined ? { emailConfirm: input.emailConfirm } : {}),
                ...(input.phoneConfirm !== undefined ? { phoneConfirm: input.phoneConfirm } : {}),
              });
            }

            case "ban-user":
            case "unban-user": {
              if (!service.updateUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Ban controls are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.updateUser(input.userId as string, {
                banDuration: input.banDuration ?? "none",
              });
            }

            case "send-recovery": {
              if (!service.sendRecovery) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Recovery email flows are not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.sendRecovery({
                userId: input.userId as string,
                type: input.recoveryType ?? "recovery",
                ...(input.email ? { email: input.email } : {}),
                ...(input.redirectTo ? { redirectTo: input.redirectTo } : {}),
              });
            }

            case "revoke-sessions": {
              if (!service.revokeUserSessions) {
                throw new ProviderError(
                  "capability_unsupported",
                  "Session revocation is not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return service.revokeUserSessions(input.userId as string, input.sessionId);
            }

            case "prepare-delete": {
              if (!service.deleteUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "User deletion is not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              return confirmationStore.create({
                workspaceId: project.workspaceId,
                projectId: project.id,
                actorUserId: session.user.id,
                action: "user.delete",
              });
            }

            case "delete-user": {
              if (!service.deleteUser) {
                throw new ProviderError(
                  "capability_unsupported",
                  "User deletion is not supported by this provider.",
                  { provider: "supabase", operation: action },
                );
              }
              await confirmationStore.claim({
                workspaceId: project.workspaceId,
                projectId: project.id,
                actorUserId: session.user.id,
                action: "user.delete",
                token: input.confirmationToken as string,
              });
              return service.deleteUser(input.userId as string);
            }
          }
        },
      },
      scopeResolver,
      audit,
    );

    return Response.json({ data }, { status: input.operation === "create-user" ? 201 : 200 });
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return errorResponse(error.code, error.message, 503);
    }
    if (
      error instanceof AuthRequestValidationError ||
      error instanceof SupabaseCredentialError ||
      error instanceof FirebaseCredentialError
    ) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof VaultError) {
      return errorResponse(error.code, "Credential encryption is not configured.", 503);
    }
    if (error instanceof ConfirmationChallengeError) {
      return errorResponse(error.code, error.message, 409);
    }
    if (error instanceof AuthorizationError || error instanceof ProjectScopeError) {
      return errorResponse(
        "FORBIDDEN",
        "You do not have permission to perform this managed auth action.",
        403,
      );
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
    throw error;
  } finally {
    await lifecycle?.close();
    await database?.$disconnect();
  }
}
