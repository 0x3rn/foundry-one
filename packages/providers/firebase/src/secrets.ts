import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  ProviderError,
  type SecretMetadata,
  type SecretsProvider,
  type SetSecretInput,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

const SECRET_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

function validateSecretName(name: string): string {
  const trimmed = name.trim();
  if (!SECRET_NAME_REGEX.test(trimmed)) {
    throw new ProviderError(
      "invalid_configuration",
      "Secret name must start with a letter and contain only letters, digits, underscores, or hyphens.",
      { provider: "firebase", operation: "validate secret name" },
    );
  }
  return trimmed;
}

export class FirebaseSecretsService implements SecretsProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private get projectSegment(): string {
    return encodeURIComponent(this.context.credentials.projectId);
  }

  async listSecrets(): Promise<readonly SecretMetadata[]> {
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(
      `https://secretmanager.googleapis.com/v1/projects/${this.projectSegment}/secrets?pageSize=100`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, "list Firebase secrets metadata", errorText);
    }
    const payload = (await response.json()) as {
      readonly secrets?: readonly { readonly name?: string; readonly createTime?: string }[];
    };
    return (payload.secrets ?? []).map((entry) => {
      const shortName = entry.name?.split("/").pop() ?? "secret";
      return {
        name: shortName,
        provider: "firebase",
        ...(entry.createTime ? { updatedAt: entry.createTime } : {}),
        writeOnly: true,
      };
    });
  }

  async setSecret(input: SetSecretInput): Promise<SecretMetadata> {
    const name = validateSecretName(input.name);
    if (!input.value) {
      throw new ProviderError("invalid_configuration", "Secret value cannot be empty.", {
        provider: "firebase",
        operation: "set secret",
      });
    }
    const token = await this.context.tokenManager.getAccessToken();
    const createRes = await this.context.client.request(
      `https://secretmanager.googleapis.com/v1/projects/${this.projectSegment}/secrets?secretId=${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ replication: { automatic: {} } }),
      },
    );
    if (createRes.status !== 409 && (createRes.status < 200 || createRes.status >= 300)) {
      const errorText = createRes.text ? await createRes.text() : undefined;
      throw mapGoogleHttpError(createRes.status, `create secret ${name}`, errorText);
    }

    const encodedData = Buffer.from(input.value, "utf8").toString("base64");
    const addVersionRes = await this.context.client.request(
      `https://secretmanager.googleapis.com/v1/projects/${this.projectSegment}/secrets/${encodeURIComponent(name)}:addVersion`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ payload: { data: encodedData } }),
      },
    );
    if (addVersionRes.status < 200 || addVersionRes.status >= 300) {
      const errorText = addVersionRes.text ? await addVersionRes.text() : undefined;
      throw mapGoogleHttpError(addVersionRes.status, `write secret version for ${name}`, errorText);
    }

    return {
      name,
      provider: "firebase",
      digest: createHash("sha256").update(input.value).digest("hex").slice(0, 12),
      updatedAt: new Date().toISOString(),
      writeOnly: true,
    };
  }

  async deleteSecret(name: string): Promise<{ readonly deleted: true; readonly name: string }> {
    const validName = validateSecretName(name);
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(
      `https://secretmanager.googleapis.com/v1/projects/${this.projectSegment}/secrets/${encodeURIComponent(validName)}`,
      { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
    );
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, `delete secret ${validName}`, errorText);
    }
    return { deleted: true, name: validName };
  }
}
