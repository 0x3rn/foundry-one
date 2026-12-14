import {
  ProviderError,
  ProviderLifecycle,
  ProviderRegistry,
  type BackendProvider,
  type ProviderFactoryContext,
} from "@foundry/providers-core";
import { createFirebaseProvider, FirebaseProviderFactory } from "@foundry/providers-firebase";
import { createSupabaseProvider, SupabaseProviderFactory } from "@foundry/providers-supabase";
import type { ProviderName } from "@foundry/types";

export function createDefaultProviderRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(new SupabaseProviderFactory());
  registry.register(new FirebaseProviderFactory());
  return registry;
}

export const defaultProviderRegistry = createDefaultProviderRegistry();

export async function createProviderFromConnection(input: {
  readonly provider: ProviderName;
  readonly credentials: Readonly<Record<string, string>>;
  readonly connectionId?: string;
  readonly projectId?: string;
}): Promise<BackendProvider> {
  if (input.provider === "supabase") {
    return createSupabaseProvider(input.credentials);
  }
  if (input.provider === "firebase") {
    return createFirebaseProvider(input.credentials);
  }
  throw new ProviderError(
    "provider_not_registered",
    `No provider factory is registered for ${String(input.provider)}.`,
    {
      provider: input.provider,
      operation: "create provider from connection",
    },
  );
}

export async function createLifecycleFromConnection(
  input: ProviderFactoryContext & { readonly provider: ProviderName },
): Promise<ProviderLifecycle> {
  return defaultProviderRegistry.create(input.provider, {
    connectionId: input.connectionId,
    projectId: input.projectId,
    credentials: input.credentials,
  });
}
