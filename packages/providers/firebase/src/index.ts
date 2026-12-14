import type {
  BackendProvider,
  BackendProviderFactory,
  ProviderConnectionResult,
  ProviderFactoryContext,
  ProviderProjectMetadata,
  ProviderServices,
} from "@foundry/providers-core";
import { ProviderError } from "@foundry/providers-core";
import type { ProviderCapabilities } from "@foundry/types";
import { FirebaseAuthService } from "./auth";
import {
  createDefaultFirebaseHttpClient,
  GoogleOAuthTokenManager,
  mapGoogleHttpError,
  parseFirebaseCredentials,
  type FirebaseCredentials,
  type FirebaseHttpClient,
  type FirebaseHttpResponse,
} from "./auth-token";
import { FirebaseFirestoreService } from "./firestore";
import {
  FirebaseFunctionsService,
  FirebaseLogsService,
  FirebaseMetricsService,
} from "./observability";
import { FirebaseRealtimeDatabaseService } from "./realtime-database";
import { FirebaseSecurityService } from "./security";
import { FirebaseSecretsService } from "./secrets";
import { FirebaseStorageService } from "./storage";

interface ProbeResult {
  readonly ok: boolean;
  readonly permissionMissing: boolean;
  readonly credentialsExpired: boolean;
}

function emptyFirebaseCapabilities(): ProviderCapabilities {
  return {
    projectMetadata: false,
    relationalDatabase: false,
    documentDatabase: false,
    realtimeDatabase: false,
    sql: false,
    auth: false,
    storage: false,
    functions: false,
    logs: false,
    metrics: false,
    security: false,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export interface FirebaseProviderOptions {
  readonly client?: FirebaseHttpClient;
  readonly tokenManager?: GoogleOAuthTokenManager;
  readonly nowSeconds?: () => number;
}

export class FirebaseProvider implements BackendProvider {
  readonly name = "firebase" as const;
  readonly services: ProviderServices;
  private readonly credentials: FirebaseCredentials;
  private readonly client: FirebaseHttpClient;
  private readonly tokenManager: GoogleOAuthTokenManager;
  private capabilities: ProviderCapabilities = emptyFirebaseCapabilities();
  private disconnected = false;
  private connectedOnce = false;

  constructor(credentials: FirebaseCredentials, options: FirebaseProviderOptions = {}) {
    this.credentials = credentials;
    this.client = options.client ?? createDefaultFirebaseHttpClient();
    this.tokenManager =
      options.tokenManager ??
      new GoogleOAuthTokenManager(credentials, this.client, options.nowSeconds);
    const serviceContext = {
      credentials: this.credentials,
      client: this.client,
      tokenManager: this.tokenManager,
    };
    const realtimeDatabase = new FirebaseRealtimeDatabaseService(serviceContext);
    this.services = {
      documentDatabase: new FirebaseFirestoreService(serviceContext),
      ...(realtimeDatabase.isConfigured() ? { realtimeDatabase } : {}),
      auth: new FirebaseAuthService(serviceContext),
      storage: new FirebaseStorageService(serviceContext),
      functions: new FirebaseFunctionsService(serviceContext),
      logs: new FirebaseLogsService(serviceContext),
      metrics: new FirebaseMetricsService(serviceContext),
      security: new FirebaseSecurityService(serviceContext),
      secrets: new FirebaseSecretsService(serviceContext),
    };
  }

  private async probe(
    accessToken: string,
    url: string,
    init: { readonly method: "GET" | "POST"; readonly body?: string },
  ): Promise<ProbeResult> {
    try {
      const response: FirebaseHttpResponse = await this.client.request(url, {
        method: init.method,
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
        ...(init.body ? { body: init.body } : {}),
      });
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, permissionMissing: false, credentialsExpired: false };
      }
      return {
        ok: false,
        permissionMissing: response.status === 403,
        credentialsExpired: response.status === 401,
      };
    } catch {
      return { ok: false, permissionMissing: false, credentialsExpired: false };
    }
  }

  async connect(): Promise<ProviderConnectionResult> {
    const checkedAt = new Date().toISOString();
    this.disconnected = false;
    this.connectedOnce = true;
    this.capabilities = emptyFirebaseCapabilities();
    let accessToken: string;
    try {
      accessToken = await this.tokenManager.getAccessToken();
    } catch (error) {
      if (error instanceof ProviderError) {
        if (error.cause === "credentials_expired" || error.code === "connection_failed") {
          return { state: "credentials_expired", checkedAt, reason: "credentials_expired" };
        }
        if (error.code === "permission_missing") {
          return { state: "permission_missing", checkedAt, reason: "permission_missing" };
        }
      }
      return { state: "disconnected", checkedAt, reason: "oauth_exchange_failed" };
    }

    const projectId = encodeURIComponent(this.credentials.projectId);
    const storageProbeUrl = this.credentials.storageBucket
      ? `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.credentials.storageBucket)}?projection=noAcl`
      : `https://storage.googleapis.com/storage/v1/b?project=${projectId}&maxResults=1`;

    const [metadata, firestore, auth, storage, functions, logs, metrics, realtime] =
      await Promise.all([
        this.probe(accessToken, `https://firebase.googleapis.com/v1beta1/projects/${projectId}`, {
          method: "GET",
        }),
        this.probe(
          accessToken,
          `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents?pageSize=1`,
          { method: "GET" },
        ),
        this.probe(
          accessToken,
          `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:query`,
          {
            method: "POST",
            body: JSON.stringify({ returnUserInfo: false, limit: 1 }),
          },
        ),
        this.probe(accessToken, storageProbeUrl, { method: "GET" }),
        this.probe(
          accessToken,
          `https://cloudfunctions.googleapis.com/v2/projects/${projectId}/locations/-/functions?pageSize=1`,
          { method: "GET" },
        ),
        this.probe(accessToken, "https://logging.googleapis.com/v2/entries:list", {
          method: "POST",
          body: JSON.stringify({
            resourceNames: [`projects/${this.credentials.projectId}`],
            pageSize: 1,
          }),
        }),
        this.probe(
          accessToken,
          `https://monitoring.googleapis.com/v3/projects/${projectId}/metricDescriptors?pageSize=1`,
          { method: "GET" },
        ),
        this.credentials.databaseUrl
          ? this.probe(accessToken, `${this.credentials.databaseUrl}/.json?shallow=true`, {
              method: "GET",
            })
          : Promise.resolve({ ok: false, permissionMissing: false, credentialsExpired: false }),
      ]);

    this.connectedOnce = true;
    this.capabilities = {
      projectMetadata: metadata.ok,
      relationalDatabase: false,
      documentDatabase: firestore.ok,
      realtimeDatabase: Boolean(this.credentials.databaseUrl && realtime.ok),
      sql: false,
      auth: auth.ok,
      storage: storage.ok,
      functions: functions.ok,
      logs: logs.ok,
      metrics: metrics.ok,
      security: Boolean(firestore.ok || realtime.ok || storage.ok || metadata.ok),
    };

    const probes = [
      metadata,
      firestore,
      auth,
      storage,
      functions,
      logs,
      metrics,
      ...(this.credentials.databaseUrl ? [realtime] : []),
    ];
    const successfulProbes = probes.filter((item) => item.ok).length;

    if (successfulProbes === 0) {
      if (probes.some((item) => item.credentialsExpired)) {
        return { state: "credentials_expired", checkedAt, reason: "credentials_expired" };
      }
      if (probes.some((item) => item.permissionMissing)) {
        return { state: "permission_missing", checkedAt, reason: "permission_missing" };
      }
      return { state: "disconnected", checkedAt, reason: "unavailable" };
    }

    const healthy = successfulProbes === probes.length;
    return {
      state: healthy ? "healthy" : "degraded",
      checkedAt,
      ...(healthy ? {} : { reason: "partial_capabilities" }),
    };
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.tokenManager.invalidate();
  }

  async testConnection(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const result = await this.connect();
    return result.state === "healthy" || result.state === "degraded"
      ? { ok: true }
      : { ok: false, reason: result.reason ?? result.state };
  }

  async getProjectMetadata(): Promise<ProviderProjectMetadata> {
    const accessToken = await this.tokenManager.getAccessToken();
    const projectId = encodeURIComponent(this.credentials.projectId);
    const response = await this.client.request(
      `https://firebase.googleapis.com/v1beta1/projects/${projectId}`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
      },
    );
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 404) {
        return {
          id: this.credentials.projectId,
          name: this.credentials.projectId,
          provider: "firebase",
          environment: "production",
        };
      }
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, "read Firebase project metadata", errorText);
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const resources =
      payload.resources && typeof payload.resources === "object"
        ? (payload.resources as Record<string, unknown>)
        : undefined;
    const region = asString(resources?.locationId);

    return {
      id: asString(payload.projectId) ?? this.credentials.projectId,
      name: asString(payload.displayName) ?? this.credentials.projectId,
      provider: "firebase",
      ...(region ? { region } : {}),
      environment: "production",
    };
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    if (!this.connectedOnce && !this.disconnected) {
      await this.connect();
    }
    return this.capabilities;
  }
}

export class FirebaseProviderFactory implements BackendProviderFactory {
  readonly name = "firebase" as const;
  private readonly options: FirebaseProviderOptions;

  constructor(options: FirebaseProviderOptions = {}) {
    this.options = options;
  }

  async create(context: ProviderFactoryContext): Promise<BackendProvider> {
    void context.connectionId;
    void context.projectId;
    return createFirebaseProvider(context.credentials, this.options);
  }
}

export function createFirebaseProvider(
  credentials: Readonly<Record<string, unknown>>,
  options: FirebaseProviderOptions = {},
): FirebaseProvider {
  return new FirebaseProvider(parseFirebaseCredentials(credentials), options);
}

export {
  createDefaultFirebaseHttpClient,
  createServiceAccountJwtAssertion,
  FirebaseCredentialError,
  GoogleOAuthTokenManager,
  mapGoogleHttpError,
  parseFirebaseCredentials,
  serializeFirebaseCredentials,
  type FirebaseCredentials,
  type FirebaseHttpClient,
  type FirebaseHttpResponse,
} from "./auth-token";
export { FirebaseAuthService } from "./auth";
export {
  decodeFirestoreFields,
  decodeFirestoreValue,
  encodeFirestoreFields,
  encodeFirestoreValue,
  FirebaseFirestoreService,
  normalizeFirestorePath,
  type FirebaseServiceContext,
} from "./firestore";
export { FirebaseRealtimeDatabaseService, normalizeRtdbPath } from "./realtime-database";
export { createGcsV4SignedUrl, FirebaseStorageService, sanitizeStorageObjectPath } from "./storage";
export {
  FirebaseFunctionsService,
  FirebaseLogsService,
  FirebaseMetricsService,
} from "./observability";
export {
  analyzeFirestoreRules,
  analyzeRealtimeDatabaseRules,
  analyzeStorageRules,
  FirebaseSecurityService,
  validateSecurityRuleSyntax,
} from "./security";
export { FirebaseSecretsService } from "./secrets";
