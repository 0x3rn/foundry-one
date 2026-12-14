import { createHash } from "node:crypto";
import {
  ProviderError,
  type SecretMetadata,
  type SecretsProvider,
  type SetSecretInput,
} from "@foundry/providers-core";

const SUPABASE_MANAGEMENT_API = "https://api.supabase.com";
const SECRET_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

interface SupabaseSecretsHttpClient {
  request(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "DELETE";
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
    },
  ): Promise<{ readonly status: number; json(): Promise<unknown>; text?(): Promise<string> }>;
}

function validateSecretName(name: string): string {
  const trimmed = name.trim();
  if (!SECRET_NAME_REGEX.test(trimmed)) {
    throw new ProviderError(
      "invalid_configuration",
      "Secret name must start with a letter and contain only letters, digits, or underscores.",
      { provider: "supabase", operation: "validate secret name" },
    );
  }
  return trimmed;
}

export class SupabaseSecretsService implements SecretsProvider {
  constructor(
    private readonly context: {
      readonly projectReference: string;
      readonly managementApiToken?: string;
      readonly client: SupabaseSecretsHttpClient;
    },
  ) {}

  private requireManagementHeaders(): Readonly<Record<string, string>> {
    if (!this.context.managementApiToken) {
      throw new ProviderError(
        "capability_unsupported",
        "Supabase runtime secret management requires a management API token.",
        { provider: "supabase", operation: "manage Supabase secrets" },
      );
    }
    return {
      authorization: `Bearer ${this.context.managementApiToken}`,
      "content-type": "application/json",
    };
  }

  async listSecrets(): Promise<readonly SecretMetadata[]> {
    const headers = this.requireManagementHeaders();
    const response = await this.context.client.request(
      `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/secrets`,
      { method: "GET", headers },
    );
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(
        "permission_missing",
        "Management token does not permit listing Supabase secret metadata.",
        { provider: "supabase", operation: "list Supabase secrets" },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderError(
        "provider_unavailable",
        `Supabase Management API returned ${response.status} listing secrets.`,
        { provider: "supabase", operation: "list Supabase secrets", retryable: true },
      );
    }
    const entries = (await response.json()) as readonly {
      readonly name?: string;
      readonly value?: string;
    }[];
    // Never forward upstream secret values past this adapter boundary.
    return entries.map((entry) => ({
      name: entry.name ?? "SECRET",
      provider: "supabase",
      ...(typeof entry.value === "string"
        ? { digest: createHash("sha256").update(entry.value).digest("hex").slice(0, 12) }
        : {}),
      writeOnly: true,
    }));
  }

  async setSecret(input: SetSecretInput): Promise<SecretMetadata> {
    const headers = this.requireManagementHeaders();
    const name = validateSecretName(input.name);
    if (!input.value) {
      throw new ProviderError("invalid_configuration", "Secret value cannot be empty.", {
        provider: "supabase",
        operation: "set Supabase secret",
      });
    }

    const response = await this.context.client.request(
      `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/secrets`,
      {
        method: "POST",
        headers,
        body: JSON.stringify([{ name, value: input.value }]),
      },
    );
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(
        "permission_missing",
        "Management token does not permit setting Supabase secrets.",
        { provider: "supabase", operation: "set Supabase secret" },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderError(
        "provider_unavailable",
        `Supabase Management API returned ${response.status} writing secret.`,
        { provider: "supabase", operation: "set Supabase secret", retryable: true },
      );
    }

    return {
      name,
      provider: "supabase",
      digest: createHash("sha256").update(input.value).digest("hex").slice(0, 12),
      updatedAt: new Date().toISOString(),
      writeOnly: true,
    };
  }

  async deleteSecret(name: string): Promise<{ readonly deleted: true; readonly name: string }> {
    const headers = this.requireManagementHeaders();
    const validName = validateSecretName(name);
    const response = await this.context.client.request(
      `${SUPABASE_MANAGEMENT_API}/v1/projects/${this.context.projectReference}/secrets`,
      {
        method: "DELETE",
        headers,
        body: JSON.stringify([validName]),
      },
    );
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError(
        "permission_missing",
        "Management token does not permit deleting Supabase secrets.",
        { provider: "supabase", operation: "delete Supabase secret" },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderError(
        "provider_unavailable",
        `Supabase Management API returned ${response.status} deleting secret.`,
        { provider: "supabase", operation: "delete Supabase secret", retryable: true },
      );
    }
    return { deleted: true, name: validName };
  }
}
