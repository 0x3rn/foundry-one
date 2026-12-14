import { Buffer } from "node:buffer";
import { createHash, createPrivateKey, createSign } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { URL, URLSearchParams } from "node:url";
import { ProviderError } from "@foundry/providers-core";

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_GOOGLE_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_SKEW_SECONDS = 60;

export interface FirebaseCredentials {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly databaseUrl?: string;
  readonly storageBucket?: string;
}

export interface FirebaseHttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export interface FirebaseHttpClient {
  request(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string | Uint8Array;
    },
  ): Promise<FirebaseHttpResponse>;
}

function toFetchBody(body: string | Uint8Array | undefined): string | Uint8Array | undefined {
  if (body === undefined || typeof body === "string") return body;
  return new Uint8Array(body);
}

export class FirebaseCredentialError extends Error {
  readonly code = "INVALID_FIREBASE_CREDENTIALS";

  constructor(message: string) {
    super(message);
    this.name = "FirebaseCredentialError";
  }
}

export function createDefaultFirebaseHttpClient(
  timeoutMs = DEFAULT_TIMEOUT_MS,
): FirebaseHttpClient {
  return {
    async request(url, init) {
      const controller = new globalThis.AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await globalThis.fetch(url, {
          method: init.method,
          headers: init.headers,
          body: toFetchBody(init.body) as never,
          signal: controller.signal,
        });
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return {
          status: response.status,
          headers,
          json: () => response.json(),
          text: () => response.text(),
        };
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw new ProviderError(
            "provider_unavailable",
            "Firebase request timed out before responding.",
            {
              provider: "firebase",
              operation: "http request",
              retryable: true,
              cause: "timeout",
            },
          );
        }
        throw new ProviderError(
          "provider_unavailable",
          "Could not reach Firebase / Google Cloud APIs.",
          {
            provider: "firebase",
            operation: "http request",
            retryable: true,
          },
        );
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizePrivateKeyPem(rawKey: string): string {
  const normalized = rawKey.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
  if (!normalized.includes("BEGIN") || !normalized.includes("PRIVATE KEY")) {
    throw new FirebaseCredentialError(
      "Service account privateKey must be a valid PEM private key.",
    );
  }
  try {
    createPrivateKey({ key: normalized, format: "pem" });
  } catch {
    throw new FirebaseCredentialError(
      "Service account privateKey could not be parsed as a valid PEM key.",
    );
  }
  return normalized;
}

function normalizeProjectId(value: string): string {
  const trimmed = value.trim();
  if (!/^[a-z][a-z0-9-]{3,61}[a-z0-9]$/.test(trimmed)) {
    throw new FirebaseCredentialError(
      "projectId must match a valid Firebase/Google Cloud project ID (lowercase letters, digits, hyphens).",
    );
  }
  return trimmed;
}

function normalizeClientEmail(value: string): string {
  const trimmed = value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new FirebaseCredentialError("clientEmail must be a valid service account email address.");
  }
  return trimmed;
}

function normalizeDatabaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new FirebaseCredentialError("databaseUrl must be a valid https:// URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new FirebaseCredentialError("databaseUrl must use https://.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new FirebaseCredentialError(
      "databaseUrl must be a root Realtime Database origin without embedded credentials or query strings.",
    );
  }
  return parsed.origin;
}

function normalizeStorageBucket(value: string): string {
  const stripped = value
    .trim()
    .replace(/^gs:\/\//, "")
    .replace(/\/+$/, "");
  if (!/^[a-z0-9._-]{3,222}$/.test(stripped) || stripped.includes("..")) {
    throw new FirebaseCredentialError("storageBucket must be a valid Cloud Storage bucket name.");
  }
  return stripped;
}

export function parseFirebaseCredentials(
  input: Readonly<Record<string, unknown>>,
): FirebaseCredentials {
  let merged: Record<string, unknown> = { ...input };
  const serviceAccountJson = asNonEmptyString(input.serviceAccountJson);
  if (serviceAccountJson) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(serviceAccountJson);
    } catch {
      throw new FirebaseCredentialError("serviceAccountJson must be valid JSON.");
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new FirebaseCredentialError("serviceAccountJson must decode to a JSON object.");
    }
    const record = parsedJson as Record<string, unknown>;
    if (record.type !== undefined && record.type !== "service_account") {
      throw new FirebaseCredentialError(
        "serviceAccountJson must describe a Firebase service_account credential.",
      );
    }
    merged = {
      ...record,
      ...merged,
      projectId:
        asNonEmptyString(merged.firebaseProjectId) ??
        asNonEmptyString(record.project_id) ??
        asNonEmptyString(merged.projectId),
      clientEmail: asNonEmptyString(merged.clientEmail) ?? asNonEmptyString(record.client_email),
      privateKey: asNonEmptyString(merged.privateKey) ?? asNonEmptyString(record.private_key),
    };
  }

  const rawProjectId =
    asNonEmptyString(merged.firebaseProjectId) ??
    asNonEmptyString(merged.projectId) ??
    asNonEmptyString(merged.project_id);
  const rawClientEmail =
    asNonEmptyString(merged.clientEmail) ?? asNonEmptyString(merged.client_email);
  const rawPrivateKey = asNonEmptyString(merged.privateKey) ?? asNonEmptyString(merged.private_key);

  if (!rawProjectId) {
    throw new FirebaseCredentialError("Firebase projectId is required.");
  }
  if (!rawClientEmail) {
    throw new FirebaseCredentialError("Firebase service account clientEmail is required.");
  }
  if (!rawPrivateKey) {
    throw new FirebaseCredentialError("Firebase service account privateKey is required.");
  }

  const databaseUrlRaw =
    asNonEmptyString(merged.databaseUrl) ?? asNonEmptyString(merged.database_url);
  const storageBucketRaw =
    asNonEmptyString(merged.storageBucket) ?? asNonEmptyString(merged.storage_bucket);

  return {
    projectId: normalizeProjectId(rawProjectId),
    clientEmail: normalizeClientEmail(rawClientEmail),
    privateKey: normalizePrivateKeyPem(rawPrivateKey),
    ...(databaseUrlRaw ? { databaseUrl: normalizeDatabaseUrl(databaseUrlRaw) } : {}),
    ...(storageBucketRaw ? { storageBucket: normalizeStorageBucket(storageBucketRaw) } : {}),
  };
}

export function serializeFirebaseCredentials(
  credentials: FirebaseCredentials,
): Record<string, string> {
  return {
    projectId: credentials.projectId,
    clientEmail: credentials.clientEmail,
    privateKey: credentials.privateKey,
    ...(credentials.databaseUrl ? { databaseUrl: credentials.databaseUrl } : {}),
    ...(credentials.storageBucket ? { storageBucket: credentials.storageBucket } : {}),
  };
}

function encodeBase64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export function createServiceAccountJwtAssertion(options: {
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly scope?: string;
  readonly nowSeconds?: number;
  readonly lifetimeSeconds?: number;
}): string {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const lifetimeSeconds = Math.min(Math.max(options.lifetimeSeconds ?? 3600, 60), 3600);
  const header = encodeBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = encodeBase64Url(
    JSON.stringify({
      iss: options.clientEmail,
      scope: options.scope ?? DEFAULT_GOOGLE_SCOPE,
      aud: GOOGLE_OAUTH_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + lifetimeSeconds,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(options.privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

export function mapGoogleHttpError(
  status: number,
  operation: string,
  errorText?: string,
): ProviderError {
  const normalized = (errorText ?? "").toLowerCase();
  if (
    status === 401 ||
    normalized.includes("invalid_grant") ||
    normalized.includes("invalid_client") ||
    normalized.includes("unauthorized_client")
  ) {
    return new ProviderError(
      "connection_failed",
      `Firebase credentials are expired or rejected while trying to ${operation}.`,
      { provider: "firebase", operation, retryable: false, cause: "credentials_expired" },
    );
  }
  if (status === 403 || normalized.includes("permission_denied")) {
    return new ProviderError(
      "permission_missing",
      `Service account lacks permission to ${operation}.`,
      { provider: "firebase", operation, retryable: false },
    );
  }
  if (status === 404) {
    return new ProviderError(
      "invalid_configuration",
      `Firebase resource not found when trying to ${operation}.`,
      {
        provider: "firebase",
        operation,
        retryable: false,
      },
    );
  }
  if (status === 409) {
    return new ProviderError(
      "invalid_configuration",
      `Firebase conflict when trying to ${operation}.`,
      {
        provider: "firebase",
        operation,
        retryable: false,
      },
    );
  }
  if (status === 429) {
    return new ProviderError(
      "provider_unavailable",
      `Firebase rate limit reached during ${operation}.`,
      {
        provider: "firebase",
        operation,
        retryable: true,
      },
    );
  }
  if (status >= 500) {
    return new ProviderError(
      "provider_unavailable",
      `Firebase / Google Cloud returned ${status} while trying to ${operation}.`,
      { provider: "firebase", operation, retryable: true },
    );
  }
  return new ProviderError(
    "invalid_configuration",
    `Firebase request failed with HTTP ${status} during ${operation}.`,
    { provider: "firebase", operation, retryable: false },
  );
}

interface CachedToken {
  readonly accessToken: string;
  readonly expiresAtSeconds: number;
}

export class GoogleOAuthTokenManager {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly credentials: FirebaseCredentials;
  private readonly client: FirebaseHttpClient;
  private readonly nowSeconds: () => number;
  private readonly tokenEndpoint: string;

  constructor(
    credentials: FirebaseCredentials,
    client: FirebaseHttpClient,
    nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
    tokenEndpoint: string = GOOGLE_OAUTH_TOKEN_URL,
  ) {
    this.credentials = credentials;
    this.client = client;
    this.nowSeconds = nowSeconds;
    this.tokenEndpoint = tokenEndpoint;
  }

  private cacheKey(scope: string): string {
    const fingerprint = createHash("sha256")
      .update(
        `${this.credentials.projectId}:${this.credentials.clientEmail}:${this.credentials.privateKey}`,
      )
      .digest("hex")
      .slice(0, 16);
    return `${fingerprint}:${scope}`;
  }

  invalidate(scope = DEFAULT_GOOGLE_SCOPE): void {
    this.cache.delete(this.cacheKey(scope));
  }

  async getAccessToken(scope = DEFAULT_GOOGLE_SCOPE): Promise<string> {
    const key = this.cacheKey(scope);
    const current = this.cache.get(key);
    const now = this.nowSeconds();
    if (current && current.expiresAtSeconds - TOKEN_REFRESH_SKEW_SECONDS > now) {
      return current.accessToken;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const exchange = this.exchangeToken(key, scope, now).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, exchange);
    return exchange;
  }

  private async exchangeToken(key: string, scope: string, now: number): Promise<string> {
    const assertion = createServiceAccountJwtAssertion({
      clientEmail: this.credentials.clientEmail,
      privateKey: this.credentials.privateKey,
      scope,
      nowSeconds: now,
    });
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString();

    const response = await this.client.request(this.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form,
    });

    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(
        response.status === 400 ? 401 : response.status,
        "exchange Google service account OAuth token",
        errorText,
      );
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
    const expiresIn =
      typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
        ? payload.expires_in
        : 3600;
    if (!accessToken) {
      throw new ProviderError(
        "connection_failed",
        "Google OAuth token response did not contain an access_token.",
        {
          provider: "firebase",
          operation: "exchange OAuth token",
          retryable: false,
          cause: "credentials_expired",
        },
      );
    }

    this.cache.set(key, {
      accessToken,
      expiresAtSeconds: now + Math.max(60, Math.floor(expiresIn)),
    });
    return accessToken;
  }
}
