import type { ProviderName } from "@foundry/types";

export interface SecretMetadata {
  readonly name: string;
  readonly provider: ProviderName;
  readonly digest?: string;
  readonly updatedAt?: string;
  readonly writeOnly: true;
}

export interface SetSecretInput {
  readonly name: string;
  readonly value: string;
}

export interface SecretsProvider {
  listSecrets(): Promise<readonly SecretMetadata[]>;
  setSecret(input: SetSecretInput): Promise<SecretMetadata>;
  deleteSecret(name: string): Promise<{ readonly deleted: true; readonly name: string }>;
}
