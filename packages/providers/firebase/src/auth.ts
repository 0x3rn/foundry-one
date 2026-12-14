import {
  ProviderError,
  type AuthAnalyticsSummary,
  type AuthCapabilities,
  type AuthConfigSummary,
  type AuthProvider,
  type AuthProviderConfigEntry,
  type AuthProviderDistributionEntry,
  type AuthRecoveryActionInput,
  type AuthRecoveryActionResult,
  type AuthUserDetail,
  type AuthUserIdentity,
  type AuthUserListResult,
  type AuthUserQuery,
  type AuthUserStatus,
  type CreateAuthUserInput,
  type NormalizedUser,
  type ProviderPage,
  type UpdateAuthUserInput,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

interface IdentityToolkitUser {
  readonly localId?: string;
  readonly email?: string;
  readonly displayName?: string;
  readonly phoneNumber?: string;
  readonly emailVerified?: boolean;
  readonly disabled?: boolean;
  readonly createdAt?: string;
  readonly lastLoginAt?: string;
  readonly customAttributes?: string;
  readonly mfaInfo?: readonly {
    readonly mfaEnrollmentId?: string;
    readonly displayName?: string;
    readonly phoneInfo?: string;
    readonly enrolledAt?: string;
  }[];
  readonly providerUserInfo?: readonly {
    readonly providerId?: string;
    readonly rawId?: string;
    readonly email?: string;
    readonly displayName?: string;
  }[];
}

function asIsoFromEpochMs(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return new Date(parsed).toISOString();
}

function parseCustomClaims(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapFirebaseUserStatus(raw: IdentityToolkitUser): AuthUserStatus {
  if (raw.disabled) return "disabled";
  return "active";
}

function mapFirebaseUser(raw: IdentityToolkitUser): NormalizedUser {
  const claims = parseCustomClaims(raw.customAttributes);
  const providers = (raw.providerUserInfo ?? [])
    .map((entry) => entry.providerId)
    .filter((id): id is string => Boolean(id));
  const status = mapFirebaseUserStatus(raw);
  const createdAt = asIsoFromEpochMs(raw.createdAt);
  const lastSignInAt = asIsoFromEpochMs(raw.lastLoginAt);
  const emailVerified = Boolean(raw.emailVerified);
  const phoneVerified = Boolean(raw.phoneNumber);
  const mfaEnabled = Boolean(raw.mfaInfo && raw.mfaInfo.length > 0);
  const role = typeof claims.role === "string" ? claims.role : undefined;

  return {
    id: raw.localId ?? "",
    email: raw.email ?? "",
    ...(raw.displayName ? { name: raw.displayName } : {}),
    status,
    ...(createdAt ? { createdAt } : {}),
    ...(raw.phoneNumber ? { phone: raw.phoneNumber } : {}),
    emailVerified,
    phoneVerified,
    ...(lastSignInAt ? { lastSignInAt } : {}),
    ...(role ? { role } : {}),
    ...(providers.length > 0 ? { providers } : {}),
    identitiesCount: providers.length,
    mfaEnabled,
    isAnonymous: providers.length === 0 && !raw.email && !raw.phoneNumber,
  };
}

function mapFirebaseUserDetail(raw: IdentityToolkitUser): AuthUserDetail {
  const base = mapFirebaseUser(raw);
  const claims = parseCustomClaims(raw.customAttributes);
  const identities: AuthUserIdentity[] = (raw.providerUserInfo ?? []).map((entry, index) => ({
    id: entry.rawId ?? `${raw.localId ?? "user"}:${entry.providerId ?? index}`,
    provider: entry.providerId ?? "password",
    ...(entry.email ? { email: entry.email } : {}),
  }));
  const factors = (raw.mfaInfo ?? []).map((entry) => ({
    id: entry.mfaEnrollmentId ?? "mfa",
    factorType: entry.phoneInfo ? "phone" : "totp",
    status: "verified",
    ...(entry.displayName ? { friendlyName: entry.displayName } : {}),
    ...(entry.enrolledAt ? { createdAt: entry.enrolledAt } : {}),
  }));

  return {
    ...base,
    identities,
    factors,
    userMetadata: {
      ...(raw.displayName ? { displayName: raw.displayName } : {}),
    },
    appMetadata: claims,
    sessions: {
      status: "unsupported",
      reason:
        "Firebase Identity Toolkit supports session revocation (tokensValidAfter) but does not list active refresh tokens.",
      items: [],
    },
    permissionsContext: {
      ...(typeof claims.role === "string" ? { appRole: claims.role } : {}),
      isAnonymous: Boolean(base.isAnonymous),
      note: "Firebase custom claims govern client/rules authorization; token revocation invalidates refresh tokens globally per user.",
    },
  };
}

export class FirebaseAuthService implements AuthProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private get projectSegment(): string {
    return encodeURIComponent(this.context.credentials.projectId);
  }

  private async requestJson<T>(
    url: string,
    init: { readonly method: "GET" | "POST" | "PATCH" | "DELETE"; readonly body?: unknown },
    operation: string,
  ): Promise<T> {
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, operation, errorText);
    }
    return (await response.json()) as T;
  }

  async getAuthCapabilities(): Promise<AuthCapabilities> {
    return {
      users: true,
      createUser: true,
      updateUser: true,
      deleteUser: true,
      banUser: true,
      verifyUser: true,
      passwordReset: true,
      metadataEdit: true,
      sessionList: false,
      sessionRevoke: true,
      providerConfig: true,
      analytics: true,
    };
  }

  async listUsers(cursor?: string): Promise<ProviderPage<NormalizedUser>> {
    const data = await this.requestJson<{
      readonly userInfo?: readonly IdentityToolkitUser[];
      readonly nextPageToken?: string;
    }>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:query`,
      {
        method: "POST",
        body: {
          returnUserInfo: true,
          limit: 50,
          ...(cursor && cursor !== "1" ? { nextPageToken: cursor } : {}),
        },
      },
      "list Firebase Auth users",
    );

    return {
      items: (data.userInfo ?? []).map((item) => mapFirebaseUser(item)),
      ...(data.nextPageToken ? { nextCursor: data.nextPageToken } : {}),
    };
  }

  async queryUsers(query: AuthUserQuery = {}): Promise<AuthUserListResult> {
    const page = Math.max(1, query.page ?? 1);
    const perPage = Math.min(Math.max(1, query.perPage ?? 25), 100);
    const data = await this.requestJson<{
      readonly userInfo?: readonly IdentityToolkitUser[];
      readonly recordsCount?: string;
      readonly nextPageToken?: string;
    }>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:query`,
      {
        method: "POST",
        body: {
          returnUserInfo: true,
          limit: perPage,
          offset: (page - 1) * perPage,
          ...(query.search ? { expression: [{ email: query.search }] } : {}),
        },
      },
      "query Firebase Auth users",
    );

    let items = (data.userInfo ?? []).map((item) => mapFirebaseUser(item));
    if (query.provider && query.provider !== "all") {
      items = items.filter((item) => item.providers?.includes(query.provider as string));
    }
    if (query.verification === "verified") {
      items = items.filter((item) => item.emailVerified || item.phoneVerified);
    } else if (query.verification === "unverified") {
      items = items.filter((item) => !item.emailVerified && !item.phoneVerified);
    }
    if (query.status && query.status !== "all") {
      items = items.filter((item) => item.status === query.status);
    }

    const total = data.recordsCount !== undefined ? Number(data.recordsCount) : undefined;
    return {
      items,
      ...(total !== undefined && Number.isFinite(total) ? { total } : {}),
      page,
      perPage,
      hasNextPage: Boolean(data.nextPageToken),
      ...(data.nextPageToken ? { nextCursor: data.nextPageToken } : {}),
    };
  }

  async getUser(userId: string): Promise<AuthUserDetail> {
    const data = await this.requestJson<{ readonly users?: readonly IdentityToolkitUser[] }>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:lookup`,
      { method: "POST", body: { localId: [userId] } },
      `read Firebase Auth user ${userId}`,
    );
    const user = data.users?.[0];
    if (!user) {
      throw new ProviderError("invalid_configuration", `Firebase user ${userId} was not found.`, {
        provider: "firebase",
        operation: "read Firebase Auth user",
      });
    }
    return mapFirebaseUserDetail(user);
  }

  async createUser(input: CreateAuthUserInput): Promise<AuthUserDetail> {
    const claims: Record<string, unknown> = {
      ...(input.appMetadata ?? {}),
      ...(input.role ? { role: input.role } : {}),
    };
    const created = await this.requestJson<{ readonly localId?: string }>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts`,
      {
        method: "POST",
        body: {
          email: input.email,
          ...(input.password ? { password: input.password } : {}),
          ...(input.name ? { displayName: input.name } : {}),
          ...(input.phone ? { phoneNumber: input.phone } : {}),
          ...(input.emailConfirm !== undefined ? { emailVerified: input.emailConfirm } : {}),
          ...(Object.keys(claims).length > 0 ? { customAttributes: JSON.stringify(claims) } : {}),
        },
      },
      "create Firebase Auth user",
    );
    if (!created.localId) {
      throw new ProviderError("invalid_configuration", "Firebase did not return a user ID.", {
        provider: "firebase",
        operation: "create Firebase Auth user",
      });
    }
    return this.getUser(created.localId);
  }

  async updateUser(userId: string, input: UpdateAuthUserInput): Promise<AuthUserDetail> {
    const claims: Record<string, unknown> = {
      ...(input.appMetadata ?? {}),
      ...(input.role ? { role: input.role } : {}),
    };
    const disableUser =
      input.banDuration === undefined
        ? undefined
        : input.banDuration !== "none" && input.banDuration !== "0s";

    await this.requestJson<unknown>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:update`,
      {
        method: "POST",
        body: {
          localId: userId,
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.phone !== undefined ? { phoneNumber: input.phone } : {}),
          ...(input.password !== undefined ? { password: input.password } : {}),
          ...(input.name !== undefined ? { displayName: input.name } : {}),
          ...(input.emailConfirm !== undefined ? { emailVerified: input.emailConfirm } : {}),
          ...(disableUser !== undefined ? { disableUser } : {}),
          ...(Object.keys(claims).length > 0 ? { customAttributes: JSON.stringify(claims) } : {}),
        },
      },
      `update Firebase Auth user ${userId}`,
    );
    return this.getUser(userId);
  }

  async deleteUser(userId: string): Promise<{ readonly deleted: true; readonly userId: string }> {
    await this.requestJson<unknown>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:delete`,
      { method: "POST", body: { localId: userId } },
      `delete Firebase Auth user ${userId}`,
    );
    return { deleted: true, userId };
  }

  async revokeUserSessions(userId: string): Promise<{
    readonly revokedCount: number;
    readonly userId: string;
  }> {
    await this.requestJson<unknown>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:update`,
      {
        method: "POST",
        body: {
          localId: userId,
          validSince: Math.floor(Date.now() / 1000),
        },
      },
      `revoke Firebase Auth refresh tokens for ${userId}`,
    );
    return { revokedCount: 1, userId };
  }

  async sendRecovery(input: AuthRecoveryActionInput): Promise<AuthRecoveryActionResult> {
    if (!input.email) {
      throw new ProviderError(
        "invalid_configuration",
        "An email address is required for Firebase recovery/verification links.",
        { provider: "firebase", operation: "send Firebase recovery action" },
      );
    }
    const requestType = input.type === "verification" ? "VERIFY_EMAIL" : "PASSWORD_RESET";
    await this.requestJson<unknown>(
      `https://identitytoolkit.googleapis.com/v1/projects/${this.projectSegment}/accounts:sendOobCode`,
      {
        method: "POST",
        body: {
          requestType,
          email: input.email,
          ...(input.redirectTo ? { continueUrl: input.redirectTo } : {}),
        },
      },
      `send Firebase ${requestType} action`,
    );
    return {
      status: "sent",
      type: input.type,
      delivery: "server_dispatch",
      message: `Dispatched ${requestType.toLowerCase()} email via Firebase Identity Toolkit.`,
      email: input.email,
    };
  }

  async getAuthConfig(): Promise<AuthConfigSummary> {
    try {
      const data = await this.requestJson<{
        readonly signIn?: {
          readonly email?: { readonly enabled?: boolean; readonly passwordRequired?: boolean };
          readonly phoneNumber?: { readonly enabled?: boolean };
          readonly anonymous?: { readonly enabled?: boolean };
          readonly allowDuplicateEmails?: boolean;
        };
      }>(
        `https://identitytoolkit.googleapis.com/admin/v2/projects/${this.projectSegment}/config`,
        { method: "GET" },
        "read Firebase Auth configuration",
      );

      const emailEnabled = Boolean(data.signIn?.email?.enabled);
      const phoneEnabled = Boolean(data.signIn?.phoneNumber?.enabled);
      const anonymousEnabled = Boolean(data.signIn?.anonymous?.enabled);

      const providers: AuthProviderConfigEntry[] = [
        {
          id: "password",
          name: "Email & Password",
          category: "email",
          enabled: emailEnabled,
          issues: [],
        },
        {
          id: "phone",
          name: "Phone SMS",
          category: "phone",
          enabled: phoneEnabled,
          issues: [],
        },
        {
          id: "anonymous",
          name: "Anonymous",
          category: "anonymous",
          enabled: anonymousEnabled,
          issues: anonymousEnabled
            ? [
                "Anonymous authentication is enabled; ensure Firestore and Storage rules guard unauthenticated access.",
              ]
            : [],
        },
      ];

      return {
        provider: "firebase",
        status: "available",
        externalEmailEnabled: emailEnabled,
        providers,
        healthIssues: anonymousEnabled
          ? [
              {
                severity: "warning",
                code: "firebase_anonymous_enabled",
                title: "Anonymous Firebase accounts enabled",
                detail:
                  "Verify security rules enforce request.auth.token.firebase.sign_in_provider != 'anonymous' on sensitive collections.",
              },
            ]
          : [],
      };
    } catch {
      return {
        provider: "firebase",
        status: "unavailable",
        reason: "Unable to read Identity Toolkit Admin v2 project config.",
        providers: [],
        healthIssues: [],
      };
    }
  }

  async getAuthAnalytics(): Promise<AuthAnalyticsSummary> {
    const queried = await this.queryUsers({ page: 1, perPage: 100 });
    const users = queried.items;
    const total = queried.total ?? users.length;
    const disabledUsers = users.filter((u) => u.status === "disabled").length;
    const verifiedUsers = users.filter((u) => Boolean(u.emailVerified || u.phoneVerified)).length;
    const mfaUsers = users.filter((u) => Boolean(u.mfaEnabled)).length;
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const monthAgo = now - 30 * 24 * 60 * 60 * 1000;

    const countSince = (field: "createdAt" | "lastSignInAt", threshold: number) =>
      users.filter((u) => {
        const value = u[field];
        if (!value) return false;
        const ts = Date.parse(value);
        return !Number.isNaN(ts) && ts >= threshold;
      }).length;

    const providerCounts = new Map<string, number>();
    for (const user of users) {
      for (const id of user.providers ?? ["anonymous"]) {
        providerCounts.set(id, (providerCounts.get(id) ?? 0) + 1);
      }
    }
    const denominator = Math.max(1, users.length);
    const providerDistribution: AuthProviderDistributionEntry[] = [...providerCounts.entries()].map(
      ([provider, count]) => ({
        provider,
        users: count,
        percentage: Math.round((count / denominator) * 100),
      }),
    );

    return {
      provider: "firebase",
      status: queried.hasNextPage ? "partial" : "available",
      source: "admin_api",
      capturedAt: new Date().toISOString(),
      totalUsers: total,
      activeUsers: Math.max(0, total - disabledUsers),
      invitedUsers: 0,
      disabledUsers,
      verifiedUsers,
      unverifiedUsers: Math.max(0, users.length - verifiedUsers),
      mfaUsers,
      activeSessions: null,
      signups24h: countSince("createdAt", dayAgo),
      signups7d: countSince("createdAt", weekAgo),
      signups30d: countSince("createdAt", monthAgo),
      activeSignIns24h: countSince("lastSignInAt", dayAgo),
      activeSignIns7d: countSince("lastSignInAt", weekAgo),
      activeSignIns30d: countSince("lastSignInAt", monthAgo),
      providerDistribution,
      dailyActivity: [],
      notes: queried.hasNextPage
        ? [
            "Firebase Identity Toolkit breakdown computed from first 100 queried users; total count comes from recordsCount.",
          ]
        : [],
    };
  }
}
