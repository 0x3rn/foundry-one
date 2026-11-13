import type {
  AuthAnalyticsSummary,
  AuthConfigSummary,
  AuthRecoveryActionInput,
  AuthUserQuery,
  AuthUserStatus,
} from "@foundry/providers-core";

export class AuthRequestValidationError extends Error {
  readonly code = "INVALID_AUTH_REQUEST";

  constructor(message: string) {
    super(message);
    this.name = "AuthRequestValidationError";
  }
}

export type AuthGetResource = "overview" | "users" | "user" | "config" | "analytics";

export interface ParsedAuthGetRequest {
  readonly resource: AuthGetResource;
  readonly userId?: string;
  readonly query: AuthUserQuery;
}

export type AuthMutationOperation =
  | "create-user"
  | "update-user"
  | "update-metadata"
  | "change-email"
  | "set-password"
  | "send-recovery"
  | "set-verification"
  | "ban-user"
  | "unban-user"
  | "revoke-sessions"
  | "prepare-delete"
  | "delete-user";

export interface ParsedAuthMutation {
  readonly operation: AuthMutationOperation;
  readonly userId?: string;
  readonly email?: string;
  readonly password?: string;
  readonly name?: string;
  readonly phone?: string;
  readonly role?: string;
  readonly emailConfirm?: boolean;
  readonly phoneConfirm?: boolean;
  readonly banDuration?: string;
  readonly recoveryType?: AuthRecoveryActionInput["type"];
  readonly redirectTo?: string;
  readonly sessionId?: string;
  readonly confirmationToken?: string;
  readonly userMetadata?: Readonly<Record<string, unknown>>;
  readonly appMetadata?: Readonly<Record<string, unknown>>;
}

const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BAN_DURATION_REGEX = /^\d+(s|m|h)$/i;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_METADATA_JSON_LENGTH = 16_384;

function asPlainObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AuthRequestValidationError(`${fieldName} must be a JSON object.`);
  }
  const serialized = JSON.stringify(value);
  if (serialized.length > MAX_METADATA_JSON_LENGTH) {
    throw new AuthRequestValidationError(
      `${fieldName} exceeds the ${MAX_METADATA_JSON_LENGTH}-character limit.`,
    );
  }
  return value as Record<string, unknown>;
}

function validateUserIdParam(value: unknown, required: boolean): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) {
      throw new AuthRequestValidationError("A valid managed userId is required.");
    }
    return undefined;
  }
  if (typeof value !== "string") {
    throw new AuthRequestValidationError("userId must be a string.");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[/?#\\]/.test(trimmed) || trimmed.includes("..")) {
    throw new AuthRequestValidationError("userId contains unsupported characters.");
  }
  return trimmed;
}

function validateEmail(value: unknown, required: boolean): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) {
      throw new AuthRequestValidationError("A valid email address is required.");
    }
    return undefined;
  }
  if (typeof value !== "string") {
    throw new AuthRequestValidationError("Email must be a string.");
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length > 320 || !BASIC_EMAIL_REGEX.test(trimmed)) {
    throw new AuthRequestValidationError("Enter a valid email address.");
  }
  return trimmed;
}

function validatePassword(value: unknown, required: boolean): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) {
      throw new AuthRequestValidationError("A password is required.");
    }
    return undefined;
  }
  if (typeof value !== "string") {
    throw new AuthRequestValidationError("Password must be a string.");
  }
  if (value.length < 6 || value.length > 256) {
    throw new AuthRequestValidationError("Password must be between 6 and 256 characters.");
  }
  return value;
}

export function parseAuthGetRequest(requestUrl: string): ParsedAuthGetRequest {
  const url = new URL(requestUrl, "https://foundry.local");
  const rawResource = (url.searchParams.get("resource") ?? "overview").trim().toLowerCase();
  if (
    rawResource !== "overview" &&
    rawResource !== "users" &&
    rawResource !== "user" &&
    rawResource !== "config" &&
    rawResource !== "analytics"
  ) {
    throw new AuthRequestValidationError(`Unsupported auth resource '${rawResource}'.`);
  }

  const resource = rawResource as AuthGetResource;
  const userId = validateUserIdParam(url.searchParams.get("userId"), resource === "user");

  const rawPage = Number(url.searchParams.get("page") ?? "1");
  const rawPerPage = Number(url.searchParams.get("perPage") ?? "25");
  if (!Number.isFinite(rawPage) || rawPage < 1 || rawPage > 1000) {
    throw new AuthRequestValidationError("page must be between 1 and 1000.");
  }
  if (!Number.isFinite(rawPerPage) || rawPerPage < 1 || rawPerPage > 100) {
    throw new AuthRequestValidationError("perPage must be between 1 and 100.");
  }

  const rawVerification = (url.searchParams.get("verification") ?? "all").trim().toLowerCase();
  if (
    rawVerification !== "all" &&
    rawVerification !== "verified" &&
    rawVerification !== "unverified"
  ) {
    throw new AuthRequestValidationError(
      "verification filter must be all, verified, or unverified.",
    );
  }

  const rawStatus = (url.searchParams.get("status") ?? "all").trim().toLowerCase();
  if (
    rawStatus !== "all" &&
    rawStatus !== "active" &&
    rawStatus !== "invited" &&
    rawStatus !== "disabled"
  ) {
    throw new AuthRequestValidationError(
      "status filter must be all, active, invited, or disabled.",
    );
  }

  const rawSearch = (url.searchParams.get("search") ?? "").trim();
  if (rawSearch.length > 120) {
    throw new AuthRequestValidationError("search filter exceeds 120 characters.");
  }

  const rawProvider = (url.searchParams.get("provider") ?? "all").trim().toLowerCase();
  if (rawProvider.length > 64) {
    throw new AuthRequestValidationError("provider filter exceeds 64 characters.");
  }

  return {
    resource,
    ...(userId ? { userId } : {}),
    query: {
      page: Math.floor(rawPage),
      perPage: Math.floor(rawPerPage),
      ...(rawSearch ? { search: rawSearch } : {}),
      provider: rawProvider || "all",
      verification: rawVerification,
      status: rawStatus as "all" | AuthUserStatus,
    },
  };
}

export function parseAuthMutationBody(body: unknown): ParsedAuthMutation {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthRequestValidationError("Request body must be a JSON object.");
  }
  const record = body as Record<string, unknown>;
  const operation = typeof record.operation === "string" ? record.operation.trim() : "";

  switch (operation) {
    case "create-user": {
      const email = validateEmail(record.email, true) as string;
      const password = validatePassword(record.password, false);
      const name =
        typeof record.name === "string" && record.name.trim()
          ? record.name.trim().slice(0, 120)
          : undefined;
      const phone =
        typeof record.phone === "string" && record.phone.trim()
          ? record.phone.trim().slice(0, 32)
          : undefined;
      const role =
        typeof record.role === "string" && record.role.trim()
          ? record.role.trim().slice(0, 64)
          : undefined;
      const emailConfirm =
        record.emailConfirm !== undefined ? Boolean(record.emailConfirm) : undefined;
      const phoneConfirm =
        record.phoneConfirm !== undefined ? Boolean(record.phoneConfirm) : undefined;
      const userMetadata =
        record.userMetadata !== undefined
          ? asPlainObject(record.userMetadata, "userMetadata")
          : undefined;
      const appMetadata =
        record.appMetadata !== undefined
          ? asPlainObject(record.appMetadata, "appMetadata")
          : undefined;
      return {
        operation,
        email,
        ...(password !== undefined ? { password } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(phone !== undefined ? { phone } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(emailConfirm !== undefined ? { emailConfirm } : {}),
        ...(phoneConfirm !== undefined ? { phoneConfirm } : {}),
        ...(userMetadata ? { userMetadata } : {}),
        ...(appMetadata ? { appMetadata } : {}),
      };
    }

    case "update-user": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const email = record.email !== undefined ? validateEmail(record.email, false) : undefined;
      const name = typeof record.name === "string" ? record.name.trim().slice(0, 120) : undefined;
      const phone = typeof record.phone === "string" ? record.phone.trim().slice(0, 32) : undefined;
      const role =
        typeof record.role === "string" && record.role.trim()
          ? record.role.trim().slice(0, 64)
          : undefined;
      if (email === undefined && name === undefined && phone === undefined && role === undefined) {
        throw new AuthRequestValidationError("Provide at least one profile field to update.");
      }
      return {
        operation,
        userId,
        ...(email !== undefined ? { email } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(phone !== undefined ? { phone } : {}),
        ...(role !== undefined ? { role } : {}),
      };
    }

    case "update-metadata": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const userMetadata =
        record.userMetadata !== undefined
          ? asPlainObject(record.userMetadata, "userMetadata")
          : undefined;
      const appMetadata =
        record.appMetadata !== undefined
          ? asPlainObject(record.appMetadata, "appMetadata")
          : undefined;
      if (!userMetadata && !appMetadata) {
        throw new AuthRequestValidationError("Provide userMetadata or appMetadata to update.");
      }
      return {
        operation,
        userId,
        ...(userMetadata ? { userMetadata } : {}),
        ...(appMetadata ? { appMetadata } : {}),
      };
    }

    case "change-email": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const email = validateEmail(record.email, true) as string;
      const emailConfirm = record.emailConfirm !== undefined ? Boolean(record.emailConfirm) : true;
      return { operation, userId, email, emailConfirm };
    }

    case "set-password": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const password = validatePassword(record.password, true) as string;
      return { operation, userId, password };
    }

    case "send-recovery": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const recoveryType =
        typeof record.recoveryType === "string" ? record.recoveryType.trim() : "";
      if (
        recoveryType !== "recovery" &&
        recoveryType !== "invite" &&
        recoveryType !== "magiclink" &&
        recoveryType !== "verification"
      ) {
        throw new AuthRequestValidationError(
          "recoveryType must be recovery, invite, magiclink, or verification.",
        );
      }
      const email = record.email !== undefined ? validateEmail(record.email, false) : undefined;
      let redirectTo: string | undefined;
      if (record.redirectTo !== undefined && record.redirectTo !== "") {
        if (typeof record.redirectTo !== "string" || record.redirectTo.length > 512) {
          throw new AuthRequestValidationError("redirectTo must be a valid URL under 512 chars.");
        }
        try {
          const parsed = new URL(record.redirectTo);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            throw new Error("Invalid protocol");
          }
          redirectTo = parsed.toString();
        } catch {
          throw new AuthRequestValidationError("redirectTo must be an http(s) URL.");
        }
      }
      return {
        operation,
        userId,
        recoveryType,
        ...(email ? { email } : {}),
        ...(redirectTo ? { redirectTo } : {}),
      };
    }

    case "set-verification": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const emailConfirm =
        typeof record.emailConfirm === "boolean" ? record.emailConfirm : undefined;
      const phoneConfirm =
        typeof record.phoneConfirm === "boolean" ? record.phoneConfirm : undefined;
      if (emailConfirm === undefined && phoneConfirm === undefined) {
        throw new AuthRequestValidationError(
          "Provide emailConfirm or phoneConfirm to update verification state.",
        );
      }
      return {
        operation,
        userId,
        ...(emailConfirm !== undefined ? { emailConfirm } : {}),
        ...(phoneConfirm !== undefined ? { phoneConfirm } : {}),
      };
    }

    case "ban-user": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const rawDuration =
        typeof record.banDuration === "string" && record.banDuration.trim()
          ? record.banDuration.trim().toLowerCase()
          : "876000h";
      if (!BAN_DURATION_REGEX.test(rawDuration)) {
        throw new AuthRequestValidationError(
          "banDuration must be a duration such as '24h', '168h', or '876000h'.",
        );
      }
      return { operation, userId, banDuration: rawDuration };
    }

    case "unban-user": {
      const userId = validateUserIdParam(record.userId, true) as string;
      return { operation, userId, banDuration: "none" };
    }

    case "revoke-sessions": {
      const userId = validateUserIdParam(record.userId, true) as string;
      if (!UUID_REGEX.test(userId)) {
        throw new AuthRequestValidationError("Session revocation requires a UUID userId.");
      }
      let sessionId: string | undefined;
      if (record.sessionId !== undefined && record.sessionId !== "") {
        if (typeof record.sessionId !== "string" || !UUID_REGEX.test(record.sessionId.trim())) {
          throw new AuthRequestValidationError("sessionId must be a valid UUID.");
        }
        sessionId = record.sessionId.trim();
      }
      return { operation, userId, ...(sessionId ? { sessionId } : {}) };
    }

    case "prepare-delete": {
      const userId = validateUserIdParam(record.userId, true) as string;
      return { operation, userId };
    }

    case "delete-user": {
      const userId = validateUserIdParam(record.userId, true) as string;
      const token =
        typeof record.confirmationToken === "string" ? record.confirmationToken.trim() : "";
      if (!token || token.length > 256) {
        throw new AuthRequestValidationError(
          "A valid confirmationToken is required to delete a managed user.",
        );
      }
      return { operation, userId, confirmationToken: token };
    }

    default:
      throw new AuthRequestValidationError(`Unsupported auth mutation operation '${operation}'.`);
  }
}

export function scrubAuthAuditMetadata(
  mutation: ParsedAuthMutation,
): Readonly<Record<string, unknown>> {
  const emailDomain =
    mutation.email && mutation.email.includes("@")
      ? mutation.email.slice(mutation.email.indexOf("@") + 1)
      : undefined;
  return {
    operation: mutation.operation,
    ...(mutation.userId ? { targetUserId: mutation.userId } : {}),
    ...(emailDomain ? { emailDomain } : {}),
    ...(mutation.password !== undefined ? { passwordUpdated: true } : {}),
    ...(mutation.banDuration !== undefined ? { banDuration: mutation.banDuration } : {}),
    ...(mutation.recoveryType ? { recoveryType: mutation.recoveryType } : {}),
    ...(mutation.sessionId ? { sessionId: mutation.sessionId } : {}),
    ...(mutation.userMetadata
      ? { userMetadataKeys: Object.keys(mutation.userMetadata).slice(0, 20) }
      : {}),
    ...(mutation.appMetadata
      ? { appMetadataKeys: Object.keys(mutation.appMetadata).slice(0, 20) }
      : {}),
  };
}

export function parseMetadataJsonInput(
  raw: string,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  if (trimmed.length > MAX_METADATA_JSON_LENGTH) {
    return {
      ok: false,
      error: `Metadata JSON cannot exceed ${MAX_METADATA_JSON_LENGTH} characters.`,
    };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: 'Metadata must be a JSON object (for example, {"plan":"pro"}).' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Metadata must be valid JSON syntax." };
  }
}

export interface AuthAnalyticsRates {
  readonly verificationRatePercent: number | null;
  readonly disabledRatePercent: number | null;
  readonly availableProviderCount: number;
  readonly misconfiguredProviderCount: number;
}

export function summarizeAuthPosture(
  analytics: AuthAnalyticsSummary | undefined,
  config: AuthConfigSummary | undefined,
): AuthAnalyticsRates {
  const total = analytics?.totalUsers ?? null;
  const verified = analytics?.verifiedUsers ?? null;
  const disabled = analytics?.disabledUsers ?? null;

  const verificationRatePercent =
    total !== null && total > 0 && verified !== null
      ? Math.round((verified / total) * 1000) / 10
      : null;
  const disabledRatePercent =
    total !== null && total > 0 && disabled !== null
      ? Math.round((disabled / total) * 1000) / 10
      : null;
  const availableProviderCount =
    config?.status === "available" ? config.providers.filter((item) => item.enabled).length : 0;
  const misconfiguredProviderCount =
    config?.status === "available"
      ? config.providers.filter((item) => item.misconfigured).length
      : 0;

  return {
    verificationRatePercent,
    disabledRatePercent,
    availableProviderCount,
    misconfiguredProviderCount,
  };
}
