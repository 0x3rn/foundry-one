import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertSafeWebhookUrl, type FoundryWebhookEventType } from "@foundry/analytics";

export type ApiTokenScope =
  | "projects:read"
  | "health:read"
  | "security:read"
  | "security:scan"
  | "secrets:read"
  | "secrets:write"
  | "webhooks:manage";

export const ALL_API_TOKEN_SCOPES: readonly ApiTokenScope[] = [
  "projects:read",
  "health:read",
  "security:read",
  "security:scan",
  "secrets:read",
  "secrets:write",
  "webhooks:manage",
];

export interface PublicApiTokenRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly userId: string;
  readonly name: string;
  readonly tokenPrefix: string;
  readonly scopes: readonly ApiTokenScope[];
  readonly lastUsedAt: string | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export interface VerifiedApiTokenPrincipal {
  readonly tokenId: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly userId: string;
  readonly scopes: readonly ApiTokenScope[];
}

export class ApiTokenAuthError extends Error {
  readonly code:
    "INVALID_API_TOKEN" | "API_TOKEN_EXPIRED" | "API_TOKEN_REVOKED" | "INSUFFICIENT_SCOPE";
  readonly statusCode: 401 | 403;

  constructor(code: ApiTokenAuthError["code"], message: string, statusCode: 401 | 403) {
    super(message);
    this.name = "ApiTokenAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function hashApiToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateApiToken(): {
  readonly rawToken: string;
  readonly tokenPrefix: string;
  readonly tokenHash: string;
} {
  const prefixHex = randomBytes(4).toString("hex");
  const secretHex = randomBytes(24).toString("hex");
  const tokenPrefix = `fnd_${prefixHex}`;
  const rawToken = `${tokenPrefix}_${secretHex}`;
  return {
    rawToken,
    tokenPrefix,
    tokenHash: hashApiToken(rawToken),
  };
}

export function verifyApiTokenHash(rawToken: string, storedHashHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(storedHashHex)) return false;
  const computed = Buffer.from(hashApiToken(rawToken), "hex");
  const expected = Buffer.from(storedHashHex, "hex");
  if (computed.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(computed, expected);
}

function parseScopes(raw: unknown): readonly ApiTokenScope[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<string>(ALL_API_TOKEN_SCOPES);
  return raw.filter((item): item is ApiTokenScope => typeof item === "string" && valid.has(item));
}

export function validateTokenRecord(
  record: {
    readonly id: string;
    readonly workspaceId: string;
    readonly projectId: string | null;
    readonly userId: string;
    readonly tokenHash: string;
    readonly scopes: unknown;
    readonly expiresAt: Date | null;
    readonly revokedAt: Date | null;
  },
  input: {
    readonly rawToken: string;
    readonly requiredScope: ApiTokenScope;
    readonly projectId?: string;
    readonly now?: Date;
  },
): VerifiedApiTokenPrincipal {
  if (!verifyApiTokenHash(input.rawToken, record.tokenHash)) {
    throw new ApiTokenAuthError("INVALID_API_TOKEN", "API token is invalid.", 401);
  }
  if (record.revokedAt) {
    throw new ApiTokenAuthError("API_TOKEN_REVOKED", "API token has been revoked.", 401);
  }
  const now = input.now ?? new Date();
  if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) {
    throw new ApiTokenAuthError("API_TOKEN_EXPIRED", "API token has expired.", 401);
  }
  const scopes = parseScopes(record.scopes);
  if (!scopes.includes(input.requiredScope)) {
    throw new ApiTokenAuthError(
      "INSUFFICIENT_SCOPE",
      `API token lacks required scope '${input.requiredScope}'.`,
      403,
    );
  }
  if (record.projectId && input.projectId && record.projectId !== input.projectId) {
    throw new ApiTokenAuthError(
      "INSUFFICIENT_SCOPE",
      "API token is scoped to a different project.",
      403,
    );
  }
  return {
    tokenId: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    userId: record.userId,
    scopes,
  };
}

function toPublicTokenRecord(row: {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly userId: string;
  readonly name: string;
  readonly tokenPrefix: string;
  readonly scopes: unknown;
  readonly lastUsedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}): PublicApiTokenRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    userId: row.userId,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    scopes: parseScopes(row.scopes),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PrismaApiTokenStore {
  constructor(private readonly database: PrismaClient) {}

  async createToken(input: {
    readonly workspaceId: string;
    readonly projectId?: string;
    readonly userId: string;
    readonly name: string;
    readonly scopes: readonly ApiTokenScope[];
    readonly expiresAt?: Date;
  }): Promise<{ readonly token: PublicApiTokenRecord; readonly plaintextToken: string }> {
    const generated = generateApiToken();
    const created = await this.database.apiToken.create({
      data: {
        workspaceId: input.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        userId: input.userId,
        name: input.name.trim(),
        tokenHash: generated.tokenHash,
        tokenPrefix: generated.tokenPrefix,
        scopes: [...new Set(input.scopes)] as Prisma.InputJsonValue,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      },
    });
    return {
      token: toPublicTokenRecord(created),
      plaintextToken: generated.rawToken,
    };
  }

  async listTokens(workspaceId: string): Promise<readonly PublicApiTokenRecord[]> {
    const rows = await this.database.apiToken.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((row) => toPublicTokenRecord(row));
  }

  async revokeToken(workspaceId: string, tokenId: string): Promise<PublicApiTokenRecord | null> {
    const existing = await this.database.apiToken.findFirst({
      where: { id: tokenId, workspaceId },
    });
    if (!existing) return null;
    const updated = await this.database.apiToken.update({
      where: { id: existing.id },
      data: { revokedAt: new Date() },
    });
    return toPublicTokenRecord(updated);
  }

  async verifyBearerToken(input: {
    readonly rawToken: string;
    readonly requiredScope: ApiTokenScope;
    readonly projectId?: string;
  }): Promise<VerifiedApiTokenPrincipal> {
    const tokenHash = hashApiToken(input.rawToken);
    const record = await this.database.apiToken.findUnique({
      where: { tokenHash },
    });
    if (!record) {
      throw new ApiTokenAuthError("INVALID_API_TOKEN", "API token was not recognized.", 401);
    }
    const verified = validateTokenRecord(record, input);
    await this.database.apiToken.update({
      where: { id: record.id },
      data: { lastUsedAt: new Date() },
    });
    return verified;
  }
}

export interface StoredWebhookSubscription {
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly url: string;
  readonly events: readonly FoundryWebhookEventType[];
  readonly status: "active" | "disabled";
  readonly createdAt: string;
}

const WEBHOOK_PROVIDER_KEY = "foundry_webhook";

export class PrismaWebhookStore {
  constructor(private readonly database: PrismaClient) {}

  async listWebhooks(workspaceId: string): Promise<readonly StoredWebhookSubscription[]> {
    const rows = await this.database.integration.findMany({
      where: { workspaceId, provider: WEBHOOK_PROVIDER_KEY },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((row) => {
      const config =
        row.config && typeof row.config === "object" && !Array.isArray(row.config)
          ? (row.config as Record<string, unknown>)
          : {};
      const events = Array.isArray(config.events)
        ? config.events.filter((e): e is FoundryWebhookEventType => typeof e === "string")
        : [];
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        projectId: row.projectId,
        name: row.name.replace(/^foundry:webhook:/, ""),
        url: typeof config.url === "string" ? config.url : "",
        events,
        status: row.status === "active" ? "active" : "disabled",
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  async createWebhook(input: {
    readonly workspaceId: string;
    readonly projectId?: string;
    readonly name: string;
    readonly url: string;
    readonly events: readonly FoundryWebhookEventType[];
    readonly signingSecretDigest: string;
  }): Promise<StoredWebhookSubscription> {
    const safeUrl = assertSafeWebhookUrl(input.url);
    const created = await this.database.integration.create({
      data: {
        workspaceId: input.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        name: `foundry:webhook:${input.name.trim()}-${Date.now()}`,
        provider: WEBHOOK_PROVIDER_KEY,
        status: "active",
        config: {
          url: safeUrl,
          events: [...new Set(input.events)],
          signingSecretDigest: input.signingSecretDigest,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      id: created.id,
      workspaceId: created.workspaceId,
      projectId: created.projectId,
      name: input.name.trim(),
      url: safeUrl,
      events: [...new Set(input.events)],
      status: "active",
      createdAt: created.createdAt.toISOString(),
    };
  }

  async deleteWebhook(workspaceId: string, webhookId: string): Promise<boolean> {
    const existing = await this.database.integration.findFirst({
      where: { id: webhookId, workspaceId, provider: WEBHOOK_PROVIDER_KEY },
      select: { id: true },
    });
    if (!existing) return false;
    await this.database.integration.delete({ where: { id: existing.id } });
    return true;
  }
}
