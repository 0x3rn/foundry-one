import { URL } from "node:url";
import {
  ProviderError,
  type AuthAnalyticsSeriesPoint,
  type AuthAnalyticsSummary,
  type AuthCapabilities,
  type AuthConfigSummary,
  type AuthHealthIssue,
  type AuthProvider,
  type AuthProviderConfigEntry,
  type AuthProviderDistributionEntry,
  type AuthRecoveryActionInput,
  type AuthRecoveryActionResult,
  type AuthUserDetail,
  type AuthUserFactor,
  type AuthUserIdentity,
  type AuthUserListResult,
  type AuthUserQuery,
  type AuthUserSession,
  type AuthUserSessionsState,
  type AuthUserStatus,
  type CreateAuthUserInput,
  type NormalizedUser,
  type ProviderPage,
  type UpdateAuthUserInput,
} from "@foundry/providers-core";
import type {
  SupabaseCredentials,
  SupabaseDatabaseClient,
  SupabaseHttpClient,
  SupabaseHttpResponse,
} from "./index";

const SUPABASE_MANAGEMENT_API = "https://api.supabase.com";
const MAX_FILTER_SCAN_PAGES = 10;
const FILTER_SCAN_PAGE_SIZE = 100;
const ANALYTICS_SCAN_PAGES = 5;
const ANALYTICS_SCAN_PAGE_SIZE = 200;
const DAY_COUNT_SERIES = 14;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BAN_DURATION_REGEX = /^(none|\d+(s|m|h))$/i;

const KNOWN_OAUTH_PROVIDERS: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly category: AuthProviderConfigEntry["category"];
  readonly requiresClientId?: boolean;
}> = [
  { id: "apple", name: "Apple", category: "oauth", requiresClientId: true },
  { id: "azure", name: "Azure / Microsoft", category: "oauth", requiresClientId: true },
  { id: "bitbucket", name: "Bitbucket", category: "oauth", requiresClientId: true },
  { id: "discord", name: "Discord", category: "oauth", requiresClientId: true },
  { id: "facebook", name: "Facebook", category: "oauth", requiresClientId: true },
  { id: "figma", name: "Figma", category: "oauth", requiresClientId: true },
  { id: "github", name: "GitHub", category: "oauth", requiresClientId: true },
  { id: "gitlab", name: "GitLab", category: "oauth", requiresClientId: true },
  { id: "google", name: "Google", category: "oauth", requiresClientId: true },
  { id: "kakao", name: "Kakao", category: "oauth", requiresClientId: true },
  { id: "keycloak", name: "Keycloak", category: "oauth", requiresClientId: true },
  { id: "linkedin_oidc", name: "LinkedIn (OIDC)", category: "oauth", requiresClientId: true },
  { id: "notion", name: "Notion", category: "oauth", requiresClientId: true },
  { id: "slack_oidc", name: "Slack (OIDC)", category: "oauth", requiresClientId: true },
  { id: "spotify", name: "Spotify", category: "oauth", requiresClientId: true },
  { id: "twitch", name: "Twitch", category: "oauth", requiresClientId: true },
  { id: "twitter", name: "X / Twitter", category: "oauth", requiresClientId: true },
  { id: "workos", name: "WorkOS", category: "sso", requiresClientId: true },
  { id: "zoom", name: "Zoom", category: "oauth", requiresClientId: true },
];

export interface SupabaseAuthContext {
  readonly credentials: SupabaseCredentials;
  readonly client: SupabaseHttpClient;
  readonly databaseClient?: SupabaseDatabaseClient;
  readonly projectReference: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asRecords(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
    : [];
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function toIsoString(value: unknown): string | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  return asString(value);
}

function projectHeaders(credentials: SupabaseCredentials): Readonly<Record<string, string>> {
  return {
    apikey: credentials.serviceRoleKey,
    Authorization: `Bearer ${credentials.serviceRoleKey}`,
  };
}

function managementHeaders(credentials: SupabaseCredentials): Readonly<Record<string, string>> {
  return credentials.managementApiToken
    ? { Authorization: `Bearer ${credentials.managementApiToken}` }
    : {};
}

function scrubCredentials(message: string, credentials: SupabaseCredentials): string {
  let scrubbed = message;
  const secrets = [
    credentials.serviceRoleKey,
    credentials.managementApiToken,
    credentials.databaseUrl,
  ].filter((item): item is string => Boolean(item && item.length > 4));
  for (const secret of secrets) {
    scrubbed = scrubbed.split(secret).join("[redacted]");
  }
  scrubbed = scrubbed.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-db-url]");
  return scrubbed;
}

async function readErrorDetail(
  response: SupabaseHttpResponse,
  credentials: SupabaseCredentials,
): Promise<string | undefined> {
  try {
    const payload = asRecord(await response.json());
    if (!payload) return undefined;
    const raw =
      asString(payload.msg) ??
      asString(payload.message) ??
      asString(payload.error_description) ??
      asString(payload.error);
    return raw ? scrubCredentials(raw, credentials).slice(0, 220) : undefined;
  } catch {
    return undefined;
  }
}

function normalizeAuthHttpError(
  status: number,
  operation: string,
  detail: string | undefined,
  credentials: SupabaseCredentials,
): ProviderError {
  const safeDetail = detail ? scrubCredentials(detail, credentials) : undefined;
  if (status === 401 || status === 403) {
    return new ProviderError(
      "permission_missing",
      `Permission was denied while trying to ${operation}.`,
      { provider: "supabase", operation, retryable: false },
    );
  }
  if (status === 404) {
    return new ProviderError(
      "invalid_configuration",
      safeDetail ?? `Requested resource was not found while trying to ${operation}.`,
      { provider: "supabase", operation, retryable: false },
    );
  }
  if (status === 400 || status === 422) {
    return new ProviderError(
      "invalid_configuration",
      safeDetail ?? `Supabase Auth rejected the request while trying to ${operation}.`,
      { provider: "supabase", operation, retryable: false },
    );
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new ProviderError(
      "provider_unavailable",
      safeDetail
        ? `Supabase Auth could not complete ${operation}: ${safeDetail}`
        : `Supabase Auth could not complete ${operation} (${status}).`,
      { provider: "supabase", operation, retryable: true },
    );
  }
  return new ProviderError(
    "connection_failed",
    `Unexpected response (${status}) while trying to ${operation}.`,
    { provider: "supabase", operation, retryable: false },
  );
}

function validateUserId(userId: string, operation: string): string {
  const trimmed = userId.trim();
  if (!trimmed || trimmed.length > 128 || /[/?#\\]/.test(trimmed) || trimmed.includes("..")) {
    throw new ProviderError("invalid_configuration", "A valid managed user ID is required.", {
      provider: "supabase",
      operation,
    });
  }
  return trimmed;
}

function isUserActivelyBanned(bannedUntil: string | undefined, nowMs = Date.now()): boolean {
  if (!bannedUntil || bannedUntil.toLowerCase() === "none") return false;
  const parsed = Date.parse(bannedUntil);
  if (!Number.isNaN(parsed)) {
    return parsed > nowMs;
  }
  return true;
}

function extractProviders(user: Record<string, unknown>): readonly string[] | undefined {
  const appMetadata = asRecord(user.app_metadata);
  const rawIdentities = asRecords(user.identities);
  const hasProviderSignals = Boolean(appMetadata || "identities" in user);
  const set = new Set<string>();

  if (appMetadata) {
    if (Array.isArray(appMetadata.providers)) {
      for (const item of appMetadata.providers) {
        const provider = asString(item);
        if (provider) set.add(provider);
      }
    }
    const primary = asString(appMetadata.provider);
    if (primary) set.add(primary);
  }

  for (const identity of rawIdentities) {
    const provider = asString(identity.provider);
    if (provider) set.add(provider);
  }

  if (set.size === 0 && !hasProviderSignals) {
    return undefined;
  }
  return [...set];
}

export function normalizeSupabaseUser(
  user: Record<string, unknown>,
  nowMs = Date.now(),
): NormalizedUser {
  const userMetadata = asRecord(user.user_metadata);
  const name =
    asString(userMetadata?.name) ??
    asString(userMetadata?.full_name) ??
    asString(userMetadata?.display_name);
  const phone = asString(user.phone);
  const createdAt = asString(user.created_at);
  const updatedAt = asString(user.updated_at);
  const emailConfirmedAt = asString(user.email_confirmed_at) ?? asString(user.confirmed_at);
  const phoneConfirmedAt = asString(user.phone_confirmed_at);
  const invitedAt = asString(user.invited_at);
  const lastSignInAt = asString(user.last_sign_in_at);
  const rawBannedUntil = asString(user.banned_until);
  const banned = isUserActivelyBanned(rawBannedUntil, nowMs);
  const bannedUntil = banned ? rawBannedUntil : undefined;
  const role = asString(user.role);
  const providers = extractProviders(user);
  const rawIdentities = Array.isArray(user.identities) ? asRecords(user.identities) : undefined;
  const rawFactors = Array.isArray(user.factors) ? asRecords(user.factors) : undefined;
  const hasEmailVerificationKey = "email_confirmed_at" in user || "confirmed_at" in user;
  const hasPhoneVerificationKey = "phone_confirmed_at" in user;
  const status: AuthUserStatus = banned
    ? "disabled"
    : invitedAt && !emailConfirmedAt && !lastSignInAt
      ? "invited"
      : "active";

  return {
    id: asString(user.id) ?? "unknown",
    email: asString(user.email) ?? (phone ? phone : "unknown"),
    ...(name ? { name } : {}),
    status,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(phone ? { phone } : {}),
    ...(emailConfirmedAt ? { emailConfirmedAt } : {}),
    ...(phoneConfirmedAt ? { phoneConfirmedAt } : {}),
    ...(hasEmailVerificationKey ? { emailVerified: Boolean(emailConfirmedAt) } : {}),
    ...(hasPhoneVerificationKey ? { phoneVerified: Boolean(phoneConfirmedAt) } : {}),
    ...(invitedAt ? { invitedAt } : {}),
    ...(lastSignInAt ? { lastSignInAt } : {}),
    ...(bannedUntil ? { bannedUntil } : {}),
    ...(role ? { role } : {}),
    ...(providers ? { providers } : {}),
    ...(rawIdentities ? { identitiesCount: rawIdentities.length } : {}),
    ...(rawFactors
      ? { mfaEnabled: rawFactors.some((factor) => asString(factor.status) === "verified") }
      : {}),
    ...(typeof user.is_anonymous === "boolean" ? { isAnonymous: user.is_anonymous } : {}),
  };
}

function normalizeUserDetail(
  user: Record<string, unknown>,
  sessions: AuthUserSessionsState,
  nowMs = Date.now(),
): AuthUserDetail {
  const base = normalizeSupabaseUser(user, nowMs);
  const userMetadata = asRecord(user.user_metadata) ?? {};
  const appMetadata = asRecord(user.app_metadata) ?? {};
  const identities: AuthUserIdentity[] = asRecords(user.identities).map((identity, index) => {
    const identityData = asRecord(identity.identity_data);
    const provider = asString(identity.provider) ?? "unknown";
    const providerUserId = asString(identity.id) ?? asString(identityData?.sub);
    const email = asString(identityData?.email);
    const createdAt = asString(identity.created_at);
    const lastSignInAt = asString(identity.last_sign_in_at);
    const updatedAt = asString(identity.updated_at);
    return {
      id: asString(identity.identity_id) ?? asString(identity.id) ?? `${provider}-${index}`,
      provider,
      ...(providerUserId ? { providerUserId } : {}),
      ...(email ? { email } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(lastSignInAt ? { lastSignInAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  });
  const factors: AuthUserFactor[] = asRecords(user.factors).map((factor, index) => {
    const friendlyName = asString(factor.friendly_name);
    const createdAt = asString(factor.created_at);
    const updatedAt = asString(factor.updated_at);
    return {
      id: asString(factor.id) ?? `factor-${index}`,
      factorType: asString(factor.factor_type) ?? "unknown",
      status: asString(factor.status) ?? "unverified",
      ...(friendlyName ? { friendlyName } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  });

  const appRole = asString(user.role);
  const isSuperAdmin = Boolean(user.is_super_admin);
  const isAnonymous = Boolean(user.is_anonymous);
  return {
    ...base,
    identities,
    factors,
    userMetadata,
    appMetadata,
    sessions,
    permissionsContext: {
      ...(appRole ? { appRole } : {}),
      isSuperAdmin,
      isAnonymous,
      note: "Managed application user identity inside the connected Supabase project. Separate from Foundry One workspace members and RBAC.",
    },
  };
}

function isUserVerified(user: NormalizedUser): boolean {
  return Boolean(
    user.emailVerified || user.emailConfirmedAt || user.phoneVerified || user.phoneConfirmedAt,
  );
}

function matchesAuthQuery(user: NormalizedUser, query: AuthUserQuery): boolean {
  if (query.status && query.status !== "all" && user.status !== query.status) {
    return false;
  }
  if (query.verification && query.verification !== "all") {
    const verified = isUserVerified(user);
    if (query.verification === "verified" && !verified) return false;
    if (query.verification === "unverified" && verified) return false;
  }
  if (query.provider && query.provider !== "all") {
    const wanted = query.provider.trim().toLowerCase();
    const providers = (user.providers ?? []).map((item) => item.toLowerCase());
    if (!providers.includes(wanted)) {
      return false;
    }
  }
  if (query.search && query.search.trim()) {
    const needle = query.search.trim().toLowerCase();
    const haystack = [
      user.id,
      user.email,
      user.name ?? "",
      user.phone ?? "",
      ...(user.providers ?? []),
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) {
      return false;
    }
  }
  return true;
}

function extractSingleUserPayload(body: unknown): Record<string, unknown> {
  const record = asRecord(body);
  if (!record) return {};
  const nested = asRecord(record.user);
  return nested ?? record;
}

function buildDailyDates(days: number, now = new Date()): string[] {
  const result: string[] = [];
  const endUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(endUtc - offset * 86_400_000);
    result.push(day.toISOString().slice(0, 10));
  }
  return result;
}

function computeProviderDistribution(
  counts: ReadonlyMap<string, number>,
  totalUsers: number,
): AuthProviderDistributionEntry[] {
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([provider, users]) => ({
      provider,
      users,
      percentage: totalUsers > 0 ? Math.round((users / totalUsers) * 1000) / 10 : 0,
    }));
}

function isDatabasePermissionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const text = error.message.toLowerCase();
  return (
    text.includes("permission denied") ||
    text.includes("42501") ||
    text.includes("must be owner") ||
    text.includes("insufficient privilege")
  );
}

export class SupabaseAuthService implements AuthProvider {
  constructor(private readonly context: SupabaseAuthContext) {}

  private async requestGoTrue(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
    },
    operation: string,
  ): Promise<SupabaseHttpResponse> {
    let response: SupabaseHttpResponse;
    try {
      response = await this.context.client.request(url, init);
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === "AbortError";
      const detail =
        error instanceof Error
          ? scrubCredentials(error.message, this.context.credentials)
          : "Network request failed";
      throw new ProviderError(
        "provider_unavailable",
        isTimeout
          ? `Supabase Auth timed out while trying to ${operation}.`
          : `Could not reach Supabase Auth to ${operation}: ${detail}`,
        { provider: "supabase", operation, retryable: true },
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw normalizeAuthHttpError(
        response.status,
        operation,
        await readErrorDetail(response, this.context.credentials),
        this.context.credentials,
      );
    }

    return response;
  }

  async listUsers(cursor?: string): Promise<ProviderPage<NormalizedUser>> {
    const url = new URL(`${this.context.credentials.projectUrl}/auth/v1/admin/users`);
    url.searchParams.set("page", cursor ?? "1");
    const response = await this.requestGoTrue(
      url.toString(),
      {
        method: "GET",
        headers: projectHeaders(this.context.credentials),
      },
      "list Supabase auth users",
    );

    const body = (await response.json()) as Record<string, unknown>;
    const users = asRecords(body.users ?? body);
    return {
      items: users.map((user) => normalizeSupabaseUser(user)),
    };
  }

  async getAuthCapabilities(): Promise<AuthCapabilities> {
    let adminWritable = false;
    try {
      const response = await this.context.client.request(
        `${this.context.credentials.projectUrl}/auth/v1/admin/users?page=1&per_page=1`,
        {
          method: "GET",
          headers: projectHeaders(this.context.credentials),
        },
      );
      adminWritable = response.status >= 200 && response.status < 300;
    } catch {
      adminWritable = false;
    }

    let providerConfig = false;
    if (this.context.credentials.managementApiToken) {
      try {
        const configResponse = await this.context.client.request(
          `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/config/auth`,
          {
            method: "GET",
            headers: managementHeaders(this.context.credentials),
          },
        );
        providerConfig = configResponse.status >= 200 && configResponse.status < 300;
      } catch {
        providerConfig = false;
      }
    }

    const sessionPrivileges = await this.checkSessionPrivileges();

    return {
      users: adminWritable,
      createUser: adminWritable,
      updateUser: adminWritable,
      deleteUser: adminWritable,
      banUser: adminWritable,
      verifyUser: adminWritable,
      passwordReset: adminWritable,
      metadataEdit: adminWritable,
      sessionList: sessionPrivileges.canSelect,
      sessionRevoke: sessionPrivileges.canDelete,
      providerConfig,
      analytics: adminWritable || sessionPrivileges.canReadAuthUsers,
    };
  }

  async queryUsers(query: AuthUserQuery = {}): Promise<AuthUserListResult> {
    const page = Math.max(1, Math.min(1000, Math.floor(query.page ?? 1)));
    const perPage = Math.max(1, Math.min(100, Math.floor(query.perPage ?? 25)));
    const hasFilter = Boolean(
      (query.search && query.search.trim()) ||
      (query.provider && query.provider !== "all") ||
      (query.verification && query.verification !== "all") ||
      (query.status && query.status !== "all"),
    );

    if (!hasFilter) {
      const result = await this.fetchAdminUsersPage(page, perPage);
      return {
        items: result.items,
        ...(result.total !== undefined ? { total: result.total } : {}),
        page,
        perPage,
        hasNextPage: result.hasNextPage,
        ...(result.hasNextPage ? { nextCursor: String(page + 1) } : {}),
      };
    }

    const collected: NormalizedUser[] = [];
    for (let currentPage = 1; currentPage <= MAX_FILTER_SCAN_PAGES; currentPage += 1) {
      const batch = await this.fetchAdminUsersPage(currentPage, FILTER_SCAN_PAGE_SIZE);
      collected.push(...batch.items);
      if (!batch.hasNextPage || batch.items.length < FILTER_SCAN_PAGE_SIZE) {
        break;
      }
    }

    const filtered = collected.filter((user) => matchesAuthQuery(user, query));
    const offset = (page - 1) * perPage;
    const paged = filtered.slice(offset, offset + perPage);
    const hasNextPage = offset + perPage < filtered.length;
    return {
      items: paged,
      total: filtered.length,
      page,
      perPage,
      hasNextPage,
      ...(hasNextPage ? { nextCursor: String(page + 1) } : {}),
    };
  }

  async getUser(userId: string): Promise<AuthUserDetail> {
    const safeId = validateUserId(userId, "inspect Supabase auth user");
    const response = await this.requestGoTrue(
      `${this.context.credentials.projectUrl}/auth/v1/admin/users/${encodeURIComponent(safeId)}`,
      {
        method: "GET",
        headers: projectHeaders(this.context.credentials),
      },
      "inspect Supabase auth user",
    );

    const rawUser = extractSingleUserPayload(await response.json());
    const sessions = await this.readUserSessions(safeId);
    return normalizeUserDetail(rawUser, sessions);
  }

  async createUser(input: CreateAuthUserInput): Promise<AuthUserDetail> {
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes("@") || email.length > 320) {
      throw new ProviderError("invalid_configuration", "A valid email address is required.", {
        provider: "supabase",
        operation: "create Supabase auth user",
      });
    }
    if (input.password !== undefined && input.password.length > 0 && input.password.length < 6) {
      throw new ProviderError(
        "invalid_configuration",
        "Password must be at least 6 characters when supplied.",
        { provider: "supabase", operation: "create Supabase auth user" },
      );
    }

    const userMetadata: Record<string, unknown> = {
      ...(input.userMetadata ?? {}),
      ...(input.name !== undefined && input.name.trim() ? { name: input.name.trim() } : {}),
    };

    const payload: Record<string, unknown> = {
      email,
      ...(input.password ? { password: input.password } : {}),
      ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
      ...(input.emailConfirm !== undefined ? { email_confirm: input.emailConfirm } : {}),
      ...(input.phoneConfirm !== undefined ? { phone_confirm: input.phoneConfirm } : {}),
      ...(input.role?.trim() ? { role: input.role.trim() } : {}),
      ...(Object.keys(userMetadata).length > 0 ? { user_metadata: userMetadata } : {}),
      ...(input.appMetadata && Object.keys(input.appMetadata).length > 0
        ? { app_metadata: input.appMetadata }
        : {}),
    };

    const response = await this.requestGoTrue(
      `${this.context.credentials.projectUrl}/auth/v1/admin/users`,
      {
        method: "POST",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      "create Supabase auth user",
    );

    const created = extractSingleUserPayload(await response.json());
    const sessions = await this.readUserSessions(asString(created.id) ?? "");
    return normalizeUserDetail(created, sessions);
  }

  async updateUser(userId: string, input: UpdateAuthUserInput): Promise<AuthUserDetail> {
    const safeId = validateUserId(userId, "update Supabase auth user");
    if (input.password !== undefined && input.password.length > 0 && input.password.length < 6) {
      throw new ProviderError(
        "invalid_configuration",
        "Password must be at least 6 characters when provided.",
        { provider: "supabase", operation: "update Supabase auth user" },
      );
    }
    if (input.banDuration !== undefined && !BAN_DURATION_REGEX.test(input.banDuration.trim())) {
      throw new ProviderError(
        "invalid_configuration",
        "Ban duration must be 'none' or a duration like '24h' or '876000h'.",
        { provider: "supabase", operation: "update Supabase auth user" },
      );
    }

    const payload: Record<string, unknown> = {};
    if (input.email !== undefined) {
      const trimmedEmail = input.email.trim().toLowerCase();
      if (!trimmedEmail || !trimmedEmail.includes("@")) {
        throw new ProviderError("invalid_configuration", "Updated email must be valid.", {
          provider: "supabase",
          operation: "update Supabase auth user",
        });
      }
      payload.email = trimmedEmail;
    }
    if (input.phone !== undefined) payload.phone = input.phone.trim();
    if (input.password !== undefined && input.password.length > 0)
      payload.password = input.password;
    if (input.emailConfirm !== undefined) payload.email_confirm = input.emailConfirm;
    if (input.phoneConfirm !== undefined) payload.phone_confirm = input.phoneConfirm;
    if (input.banDuration !== undefined)
      payload.ban_duration = input.banDuration.trim().toLowerCase();
    if (input.role !== undefined && input.role.trim()) payload.role = input.role.trim();
    if (input.userMetadata !== undefined || input.name !== undefined) {
      payload.user_metadata = {
        ...(input.userMetadata ?? {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      };
    }
    if (input.appMetadata !== undefined) {
      payload.app_metadata = input.appMetadata;
    }

    if (Object.keys(payload).length === 0) {
      throw new ProviderError(
        "invalid_configuration",
        "At least one user field must be supplied for update.",
        { provider: "supabase", operation: "update Supabase auth user" },
      );
    }

    const response = await this.requestGoTrue(
      `${this.context.credentials.projectUrl}/auth/v1/admin/users/${encodeURIComponent(safeId)}`,
      {
        method: "PUT",
        headers: {
          ...projectHeaders(this.context.credentials),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      "update Supabase auth user",
    );

    const updated = extractSingleUserPayload(await response.json());
    const sessions = await this.readUserSessions(safeId);
    return normalizeUserDetail(updated, sessions);
  }

  async deleteUser(userId: string): Promise<{ readonly deleted: true; readonly userId: string }> {
    const safeId = validateUserId(userId, "delete Supabase auth user");
    await this.requestGoTrue(
      `${this.context.credentials.projectUrl}/auth/v1/admin/users/${encodeURIComponent(safeId)}`,
      {
        method: "DELETE",
        headers: projectHeaders(this.context.credentials),
      },
      "delete Supabase auth user",
    );
    return { deleted: true, userId: safeId };
  }

  async sendRecovery(input: AuthRecoveryActionInput): Promise<AuthRecoveryActionResult> {
    const safeId = validateUserId(input.userId, "send auth recovery action");
    let email = input.email?.trim().toLowerCase();
    if (!email) {
      const detail = await this.getUser(safeId);
      email = detail.email;
    }
    if (!email || !email.includes("@")) {
      throw new ProviderError(
        "invalid_configuration",
        "This managed user does not have a valid email address for dispatch.",
        { provider: "supabase", operation: `auth.${input.type}` },
      );
    }

    const headers = {
      ...projectHeaders(this.context.credentials),
      "Content-Type": "application/json",
    };

    const requestBody: Record<string, unknown> = { email };
    if (input.redirectTo && /^https?:\/\//i.test(input.redirectTo)) {
      requestBody.redirect_to = input.redirectTo;
    }

    let endpoint = `${this.context.credentials.projectUrl}/auth/v1/recover`;
    let message = `Password recovery email requested for ${email}.`;

    if (input.type === "invite") {
      endpoint = `${this.context.credentials.projectUrl}/auth/v1/invite`;
      message = `Invitation email requested for ${email}.`;
    } else if (input.type === "magiclink") {
      endpoint = `${this.context.credentials.projectUrl}/auth/v1/otp`;
      requestBody.create_user = false;
      message = `Magic-link sign-in email requested for ${email}.`;
    } else if (input.type === "verification") {
      endpoint = `${this.context.credentials.projectUrl}/auth/v1/resend`;
      requestBody.type = "signup";
      message = `Verification email resend requested for ${email}.`;
    }

    await this.requestGoTrue(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
      },
      `send ${input.type} flow`,
    );

    return {
      status: "sent",
      type: input.type,
      delivery: "server_dispatch",
      message,
      email,
    };
  }

  async revokeUserSessions(
    userId: string,
    sessionId?: string,
  ): Promise<{
    readonly revokedCount: number;
    readonly userId: string;
    readonly sessionId?: string;
  }> {
    const safeUserId = validateUserId(userId, "revoke Supabase user sessions");
    if (!this.context.databaseClient) {
      throw new ProviderError(
        "capability_unsupported",
        "Session revocation requires a PostgreSQL database URL in this project's Supabase connection.",
        { provider: "supabase", operation: "auth.sessions.revoke" },
      );
    }
    if (!UUID_REGEX.test(safeUserId)) {
      throw new ProviderError(
        "invalid_configuration",
        "Session revocation requires a UUID Supabase user identifier.",
        { provider: "supabase", operation: "auth.sessions.revoke" },
      );
    }
    const safeSessionId = sessionId?.trim();
    if (safeSessionId !== undefined && !UUID_REGEX.test(safeSessionId)) {
      throw new ProviderError(
        "invalid_configuration",
        "Session revocation requires a valid UUID session identifier.",
        { provider: "supabase", operation: "auth.sessions.revoke" },
      );
    }

    try {
      const rows = safeSessionId
        ? await this.context.databaseClient.query<{ id: string }>(
            `DELETE FROM auth.sessions
             WHERE user_id = $1::uuid AND id = $2::uuid
             RETURNING id::text AS id`,
            [safeUserId, safeSessionId],
          )
        : await this.context.databaseClient.query<{ id: string }>(
            `DELETE FROM auth.sessions
             WHERE user_id = $1::uuid
             RETURNING id::text AS id`,
            [safeUserId],
          );

      return {
        revokedCount: rows.length,
        userId: safeUserId,
        ...(safeSessionId ? { sessionId: safeSessionId } : {}),
      };
    } catch (error) {
      if (isDatabasePermissionError(error)) {
        throw new ProviderError(
          "permission_missing",
          "The configured PostgreSQL role does not have permission to revoke rows in auth.sessions.",
          { provider: "supabase", operation: "auth.sessions.revoke" },
        );
      }
      throw new ProviderError(
        "provider_unavailable",
        "Could not revoke auth sessions via PostgreSQL.",
        { provider: "supabase", operation: "auth.sessions.revoke", retryable: true },
      );
    }
  }

  async getAuthConfig(): Promise<AuthConfigSummary> {
    if (!this.context.credentials.managementApiToken) {
      return {
        provider: "supabase",
        status: "unavailable",
        reason:
          "Configure a Supabase Management API token to inspect auth providers, OAuth readiness, and configuration health.",
        providers: [],
        healthIssues: [],
      };
    }

    let response: SupabaseHttpResponse;
    try {
      response = await this.context.client.request(
        `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/config/auth`,
        {
          method: "GET",
          headers: managementHeaders(this.context.credentials),
        },
      );
    } catch {
      return {
        provider: "supabase",
        status: "unavailable",
        reason: "Could not reach Supabase Management API to inspect auth configuration.",
        providers: [],
        healthIssues: [],
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        provider: "supabase",
        status: "unavailable",
        reason:
          "The configured Supabase Management API token lacks permission or has expired for reading auth config.",
        providers: [],
        healthIssues: [],
      };
    }

    if (response.status === 404 || response.status === 501) {
      return {
        provider: "supabase",
        status: "unsupported",
        reason: "Auth provider configuration is not exposed for this project.",
        providers: [],
        healthIssues: [],
      };
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        provider: "supabase",
        status: "unavailable",
        reason: `Supabase Management API returned HTTP ${response.status} while reading auth config.`,
        providers: [],
        healthIssues: [],
      };
    }

    const body = asRecord(await response.json()) ?? {};
    const providers: AuthProviderConfigEntry[] = [];
    const healthIssues: AuthHealthIssue[] = [];

    const emailEnabled = body.external_email_enabled !== false;
    const phoneEnabled = Boolean(body.external_phone_enabled);
    const anonEnabled = Boolean(body.external_anonymous_users_enabled);
    const samlEnabled = Boolean(body.saml_enabled);
    const mailerAutoconfirm = Boolean(body.mailer_autoconfirm);
    const disableSignup = Boolean(body.disable_signup);
    const siteUrl = asString(body.site_url);
    const jwtExpirySeconds = asFiniteNumber(body.jwt_exp);

    providers.push({
      id: "email",
      name: "Email / Password",
      category: "email",
      enabled: emailEnabled,
      misconfigured: false,
      issues: [],
      details: mailerAutoconfirm ? "Auto-confirm enabled" : "Email confirmation required",
    });

    providers.push({
      id: "phone",
      name: "Phone / SMS",
      category: "phone",
      enabled: phoneEnabled,
      misconfigured: false,
      issues: [],
    });

    providers.push({
      id: "anonymous",
      name: "Anonymous",
      category: "anonymous",
      enabled: anonEnabled,
      misconfigured: false,
      issues: [],
    });

    if ("saml_enabled" in body) {
      providers.push({
        id: "saml",
        name: "SAML 2.0 SSO",
        category: "sso",
        enabled: samlEnabled,
        misconfigured: false,
        issues: [],
      });
    }

    for (const def of KNOWN_OAUTH_PROVIDERS) {
      const enabledKey = `external_${def.id}_enabled`;
      const clientIdKey = `external_${def.id}_client_id`;
      if (!(enabledKey in body)) continue;
      const enabled = Boolean(body[enabledKey]);
      const clientId = asString(body[clientIdKey]);
      const issues: string[] = [];
      if (enabled && def.requiresClientId && !clientId) {
        issues.push(`Enabled without ${clientIdKey} configured.`);
        healthIssues.push({
          severity: "critical",
          code: `oauth_${def.id}_missing_client_id`,
          title: `${def.name} provider is missing a client ID`,
          detail: `${enabledKey} is true, but ${clientIdKey} is empty in Supabase auth config.`,
        });
      }
      providers.push({
        id: def.id,
        name: def.name,
        category: def.category,
        enabled,
        misconfigured: issues.length > 0,
        issues,
      });
    }

    if (!providers.some((item) => item.enabled)) {
      healthIssues.push({
        severity: "critical",
        code: "no_auth_providers_enabled",
        title: "No authentication providers are enabled",
        detail: "Users will not be able to sign in until at least one provider is enabled.",
      });
    }

    if (mailerAutoconfirm) {
      healthIssues.push({
        severity: "warning",
        code: "mailer_autoconfirm_enabled",
        title: "Email auto-confirm is active",
        detail: "New email signups are marked confirmed without clicking a verification link.",
      });
    }

    if (!siteUrl) {
      healthIssues.push({
        severity: "warning",
        code: "missing_site_url",
        title: "Auth Site URL is not configured",
        detail: "Confirmation and password recovery redirects rely on a configured Site URL.",
      });
    } else if (/^http:\/\/(localhost|127\.0\.0\.1)/i.test(siteUrl)) {
      healthIssues.push({
        severity: "info",
        code: "localhost_site_url",
        title: "Site URL targets localhost",
        detail: `Current site_url is ${siteUrl}. Update this before serving external production traffic.`,
      });
    }

    const passwordMinLength = asFiniteNumber(body.password_min_length);
    if (passwordMinLength !== undefined && passwordMinLength < 8) {
      healthIssues.push({
        severity: "warning",
        code: "short_password_minimum",
        title: `Minimum password length is ${passwordMinLength}`,
        detail: "Consider raising minimum password length to at least 8 characters.",
      });
    }

    if (disableSignup) {
      healthIssues.push({
        severity: "info",
        code: "signup_disabled",
        title: "Public user signups are disabled",
        detail: "New users must be invited or created from the server admin API.",
      });
    }

    return {
      provider: "supabase",
      status: "available",
      ...(siteUrl ? { siteUrl } : {}),
      externalEmailEnabled: emailEnabled,
      mailerAutoconfirm,
      disableSignup,
      ...(jwtExpirySeconds !== undefined ? { jwtExpirySeconds } : {}),
      providers,
      healthIssues,
    };
  }

  async getAuthAnalytics(): Promise<AuthAnalyticsSummary> {
    const capturedAt = new Date().toISOString();
    if (this.context.databaseClient) {
      const dbResult = await this.tryReadDatabaseAnalytics(capturedAt);
      if (dbResult) {
        return dbResult;
      }
    }

    return this.buildAnalyticsFromAdminApi(capturedAt);
  }

  private async fetchAdminUsersPage(
    page: number,
    perPage: number,
  ): Promise<{
    readonly items: readonly NormalizedUser[];
    readonly total?: number;
    readonly hasNextPage: boolean;
  }> {
    const url = new URL(`${this.context.credentials.projectUrl}/auth/v1/admin/users`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(perPage));
    const response = await this.requestGoTrue(
      url.toString(),
      {
        method: "GET",
        headers: projectHeaders(this.context.credentials),
      },
      "list Supabase auth users",
    );

    const body = (await response.json()) as Record<string, unknown>;
    const items = asRecords(body.users ?? body).map((user) => normalizeSupabaseUser(user));
    const total = asFiniteNumber(body.total);
    const nextPage = asFiniteNumber(body.nextPage ?? body.next_page);
    const hasNextPage =
      nextPage !== undefined
        ? nextPage > page
        : total !== undefined
          ? page * perPage < total
          : items.length >= perPage;

    return { items, ...(total !== undefined ? { total } : {}), hasNextPage };
  }

  private async checkSessionPrivileges(): Promise<{
    readonly canSelect: boolean;
    readonly canDelete: boolean;
    readonly canReadAuthUsers: boolean;
  }> {
    if (!this.context.databaseClient) {
      return { canSelect: false, canDelete: false, canReadAuthUsers: false };
    }
    try {
      const rows = await this.context.databaseClient.query<{
        can_select: boolean;
        can_delete: boolean;
        can_read_users: boolean;
      }>(
        `SELECT has_table_privilege(current_user, 'auth.sessions', 'SELECT') AS can_select,
                has_table_privilege(current_user, 'auth.sessions', 'DELETE') AS can_delete,
                has_table_privilege(current_user, 'auth.users', 'SELECT') AS can_read_users`,
      );
      const row = rows[0];
      return {
        canSelect: Boolean(row?.can_select),
        canDelete: Boolean(row?.can_delete),
        canReadAuthUsers: Boolean(row?.can_read_users),
      };
    } catch {
      return { canSelect: false, canDelete: false, canReadAuthUsers: false };
    }
  }

  private async readUserSessions(userId: string): Promise<AuthUserSessionsState> {
    if (!this.context.databaseClient) {
      return {
        status: "unavailable",
        reason: "Connect a PostgreSQL database URL to inspect active user sessions.",
        items: [],
      };
    }
    if (!UUID_REGEX.test(userId)) {
      return {
        status: "unsupported",
        reason: "User sessions require a UUID Supabase user identifier.",
        items: [],
      };
    }

    try {
      const rows = await this.context.databaseClient.query<{
        id: string;
        created_at?: unknown;
        updated_at?: unknown;
        refreshed_at?: unknown;
        not_after?: unknown;
        user_agent?: unknown;
        ip?: unknown;
        aal?: unknown;
        tag?: unknown;
      }>(
        `SELECT id::text AS id,
                created_at,
                updated_at,
                refreshed_at,
                not_after,
                user_agent,
                ip::text AS ip,
                aal::text AS aal,
                tag
         FROM auth.sessions
         WHERE user_id = $1::uuid
           AND (not_after IS NULL OR not_after > now())
         ORDER BY COALESCE(refreshed_at, updated_at, created_at) DESC
         LIMIT 50`,
        [userId],
      );

      const items: AuthUserSession[] = rows.map((row) => {
        const createdAt = toIsoString(row.created_at);
        const updatedAt = toIsoString(row.updated_at);
        const refreshedAt = toIsoString(row.refreshed_at);
        const notAfter = toIsoString(row.not_after);
        const userAgent = asString(row.user_agent);
        const ip = asString(row.ip);
        const aal = asString(row.aal);
        const tag = asString(row.tag);
        return {
          id: row.id,
          ...(createdAt ? { createdAt } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(refreshedAt ? { refreshedAt } : {}),
          ...(notAfter ? { notAfter } : {}),
          ...(userAgent ? { userAgent } : {}),
          ...(ip ? { ip } : {}),
          ...(aal ? { aal } : {}),
          ...(tag ? { tag } : {}),
        };
      });
      return { status: "available", items };
    } catch (error) {
      if (isDatabasePermissionError(error)) {
        return {
          status: "unavailable",
          reason: "The configured PostgreSQL role lacks read permission on auth.sessions.",
          items: [],
        };
      }
      return {
        status: "unavailable",
        reason: "Could not read user sessions from auth.sessions.",
        items: [],
      };
    }
  }

  private async tryReadDatabaseAnalytics(
    capturedAt: string,
  ): Promise<AuthAnalyticsSummary | undefined> {
    if (!this.context.databaseClient) return undefined;
    const notes: string[] = [];

    try {
      const summaryRows = await this.context.databaseClient.query<{
        total_users: number | string;
        disabled_users: number | string;
        invited_users: number | string;
        verified_users: number | string;
        signups_24h: number | string;
        signups_7d: number | string;
        signups_30d: number | string;
        signins_24h: number | string;
        signins_7d: number | string;
        signins_30d: number | string;
      }>(
        `SELECT COUNT(*)::int AS total_users,
                COUNT(*) FILTER (WHERE banned_until IS NOT NULL AND banned_until > now())::int AS disabled_users,
                COUNT(*) FILTER (
                  WHERE (banned_until IS NULL OR banned_until <= now())
                    AND invited_at IS NOT NULL
                    AND email_confirmed_at IS NULL
                    AND confirmed_at IS NULL
                    AND last_sign_in_at IS NULL
                )::int AS invited_users,
                COUNT(*) FILTER (
                  WHERE email_confirmed_at IS NOT NULL
                     OR confirmed_at IS NOT NULL
                     OR phone_confirmed_at IS NOT NULL
                )::int AS verified_users,
                COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS signups_24h,
                COUNT(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS signups_7d,
                COUNT(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS signups_30d,
                COUNT(*) FILTER (WHERE last_sign_in_at >= now() - interval '24 hours')::int AS signins_24h,
                COUNT(*) FILTER (WHERE last_sign_in_at >= now() - interval '7 days')::int AS signins_7d,
                COUNT(*) FILTER (WHERE last_sign_in_at >= now() - interval '30 days')::int AS signins_30d
         FROM auth.users
         WHERE deleted_at IS NULL`,
      );

      const counts = summaryRows[0];
      const totalUsers = asFiniteNumber(counts?.total_users) ?? 0;
      const disabledUsers = asFiniteNumber(counts?.disabled_users) ?? 0;
      const invitedUsers = asFiniteNumber(counts?.invited_users) ?? 0;
      const verifiedUsers = asFiniteNumber(counts?.verified_users) ?? 0;
      const activeUsers = Math.max(0, totalUsers - disabledUsers - invitedUsers);
      const unverifiedUsers = Math.max(0, totalUsers - verifiedUsers);

      const providerRows = await this.context.databaseClient.query<{
        provider: string;
        users: number | string;
      }>(
        `SELECT COALESCE(NULLIF(provider, ''), 'email') AS provider,
                COUNT(DISTINCT user_id)::int AS users
         FROM auth.identities
         GROUP BY 1
         ORDER BY 2 DESC, 1 ASC`,
      );
      const providerMap = new Map<string, number>();
      for (const row of providerRows) {
        providerMap.set(row.provider, asFiniteNumber(row.users) ?? 0);
      }
      const providerDistribution = computeProviderDistribution(providerMap, totalUsers);

      const dailyRows = await this.context.databaseClient.query<{
        day: unknown;
        signups: number | string;
        signins: number | string;
      }>(
        `WITH days AS (
           SELECT generate_series(
             date_trunc('day', now() AT TIME ZONE 'UTC') - interval '13 days',
             date_trunc('day', now() AT TIME ZONE 'UTC'),
             interval '1 day'
           ) AS day
         )
         SELECT to_char(days.day, 'YYYY-MM-DD') AS day,
                (SELECT COUNT(*)::int
                 FROM auth.users u
                 WHERE u.deleted_at IS NULL
                   AND (u.created_at AT TIME ZONE 'UTC') >= days.day
                   AND (u.created_at AT TIME ZONE 'UTC') < days.day + interval '1 day') AS signups,
                (SELECT COUNT(*)::int
                 FROM auth.users u
                 WHERE u.deleted_at IS NULL
                   AND u.last_sign_in_at IS NOT NULL
                   AND (u.last_sign_in_at AT TIME ZONE 'UTC') >= days.day
                   AND (u.last_sign_in_at AT TIME ZONE 'UTC') < days.day + interval '1 day') AS signins
         FROM days
         ORDER BY days.day ASC`,
      );
      const dailyActivity: AuthAnalyticsSeriesPoint[] = dailyRows.map((row) => ({
        date: asString(row.day) ?? "",
        signups: asFiniteNumber(row.signups) ?? 0,
        signIns: asFiniteNumber(row.signins) ?? 0,
      }));

      let activeSessions: number | null = null;
      try {
        const sessionRows = await this.context.databaseClient.query<{
          active_sessions: number | string;
        }>(
          `SELECT COUNT(*)::int AS active_sessions
           FROM auth.sessions
           WHERE not_after IS NULL OR not_after > now()`,
        );
        activeSessions = asFiniteNumber(sessionRows[0]?.active_sessions) ?? 0;
      } catch {
        notes.push("Active session count is unavailable for this PostgreSQL role.");
      }

      let mfaUsers: number | null = null;
      try {
        const mfaRows = await this.context.databaseClient.query<{ mfa_users: number | string }>(
          `SELECT COUNT(DISTINCT user_id)::int AS mfa_users
           FROM auth.mfa_factors
           WHERE status = 'verified'`,
        );
        mfaUsers = asFiniteNumber(mfaRows[0]?.mfa_users) ?? 0;
      } catch {
        notes.push("MFA enrollment count is unavailable for this PostgreSQL role.");
      }

      return {
        provider: "supabase",
        status: notes.length > 0 ? "partial" : "available",
        source: "database_and_admin",
        capturedAt,
        totalUsers,
        activeUsers,
        invitedUsers,
        disabledUsers,
        verifiedUsers,
        unverifiedUsers,
        mfaUsers,
        activeSessions,
        signups24h: asFiniteNumber(counts?.signups_24h) ?? 0,
        signups7d: asFiniteNumber(counts?.signups_7d) ?? 0,
        signups30d: asFiniteNumber(counts?.signups_30d) ?? 0,
        activeSignIns24h: asFiniteNumber(counts?.signins_24h) ?? 0,
        activeSignIns7d: asFiniteNumber(counts?.signins_7d) ?? 0,
        activeSignIns30d: asFiniteNumber(counts?.signins_30d) ?? 0,
        providerDistribution,
        dailyActivity,
        notes,
      };
    } catch {
      return undefined;
    }
  }

  private async buildAnalyticsFromAdminApi(capturedAt: string): Promise<AuthAnalyticsSummary> {
    const notes: string[] = [
      "Derived from Supabase Admin Users API because direct auth.users PostgreSQL analytics are unavailable.",
      "Active session counts require a PostgreSQL database URL.",
    ];
    const nowMs = Date.now();
    const collected: NormalizedUser[] = [];
    let reportedTotal: number | undefined;

    for (let currentPage = 1; currentPage <= ANALYTICS_SCAN_PAGES; currentPage += 1) {
      const batch = await this.fetchAdminUsersPage(currentPage, ANALYTICS_SCAN_PAGE_SIZE);
      if (batch.total !== undefined) reportedTotal = batch.total;
      collected.push(...batch.items);
      if (!batch.hasNextPage || batch.items.length < ANALYTICS_SCAN_PAGE_SIZE) {
        break;
      }
    }

    const totalUsers = reportedTotal ?? collected.length;
    if (reportedTotal !== undefined && reportedTotal > collected.length) {
      notes.push(
        `Sampled ${collected.length} of ${reportedTotal} managed users for timeline and provider breakdown.`,
      );
    }

    let activeUsers = 0;
    let invitedUsers = 0;
    let disabledUsers = 0;
    let verifiedUsers = 0;
    let unverifiedUsers = 0;
    let signups24h = 0;
    let signups7d = 0;
    let signups30d = 0;
    let activeSignIns24h = 0;
    let activeSignIns7d = 0;
    let activeSignIns30d = 0;

    const providerCounts = new Map<string, number>();
    const dayKeys = buildDailyDates(DAY_COUNT_SERIES);
    const daySet = new Map<string, { signups: number; signIns: number }>(
      dayKeys.map((key) => [key, { signups: 0, signIns: 0 }]),
    );

    const ms24h = 86_400_000;
    const ms7d = 7 * ms24h;
    const ms30d = 30 * ms24h;

    for (const user of collected) {
      if (user.status === "disabled") disabledUsers += 1;
      else if (user.status === "invited") invitedUsers += 1;
      else activeUsers += 1;

      if (isUserVerified(user)) verifiedUsers += 1;
      else unverifiedUsers += 1;

      const providers = user.providers && user.providers.length > 0 ? user.providers : ["email"];
      for (const provider of providers) {
        providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
      }

      if (user.createdAt) {
        const createdMs = Date.parse(user.createdAt);
        if (!Number.isNaN(createdMs)) {
          const age = nowMs - createdMs;
          if (age <= ms24h) signups24h += 1;
          if (age <= ms7d) signups7d += 1;
          if (age <= ms30d) signups30d += 1;
          const bucket = daySet.get(user.createdAt.slice(0, 10));
          if (bucket) bucket.signups += 1;
        }
      }

      if (user.lastSignInAt) {
        const signInMs = Date.parse(user.lastSignInAt);
        if (!Number.isNaN(signInMs)) {
          const age = nowMs - signInMs;
          if (age <= ms24h) activeSignIns24h += 1;
          if (age <= ms7d) activeSignIns7d += 1;
          if (age <= ms30d) activeSignIns30d += 1;
          const bucket = daySet.get(user.lastSignInAt.slice(0, 10));
          if (bucket) bucket.signIns += 1;
        }
      }
    }

    return {
      provider: "supabase",
      status: "partial",
      source: "admin_api",
      capturedAt,
      totalUsers,
      activeUsers,
      invitedUsers,
      disabledUsers,
      verifiedUsers,
      unverifiedUsers,
      mfaUsers: null,
      activeSessions: null,
      signups24h,
      signups7d,
      signups30d,
      activeSignIns24h,
      activeSignIns7d,
      activeSignIns30d,
      providerDistribution: computeProviderDistribution(providerCounts, collected.length),
      dailyActivity: dayKeys.map((date) => ({
        date,
        signups: daySet.get(date)?.signups ?? 0,
        signIns: daySet.get(date)?.signIns ?? 0,
      })),
      notes,
    };
  }
}
