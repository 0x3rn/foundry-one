import { getAuth } from "@foundry/auth";
import { createDatabaseClient, type PrismaClient } from "@foundry/database";
import { createEnvironmentCache, type CachePort } from "@foundry/jobs";
import {
  CloudflareBindingRateLimiter,
  type FixedWindowRateLimiter,
  type RateLimiterPort,
} from "@foundry/security";
import { getCloudflareContext } from "@opennextjs/cloudflare";

export interface FoundryCloudflareRuntime {
  readonly env: Partial<CloudflareEnv>;
  readonly ctx?: ExecutionContext;
  readonly isCloudflareRuntime: boolean;
}

/**
 * Resolves the active Cloudflare Workers request context inside `@opennextjs/cloudflare`
 * and degrades cleanly to empty bindings in standard Node.js / terminal test environments.
 */
export async function getFoundryCloudflareContext(): Promise<FoundryCloudflareRuntime> {
  try {
    const context = await getCloudflareContext({ async: true });
    return {
      env: (context?.env ?? {}) as Partial<CloudflareEnv>,
      ctx: context?.ctx,
      isCloudflareRuntime: true,
    };
  } catch {
    return {
      env: {},
      ctx: undefined,
      isCloudflareRuntime: false,
    };
  }
}

export function createRequestDatabaseClient(env?: Partial<CloudflareEnv>): PrismaClient {
  return createDatabaseClient(env?.HYPERDRIVE ? { hyperdrive: env.HYPERDRIVE } : undefined);
}

export function createRequestAuth(env?: Partial<CloudflareEnv>) {
  const database = createRequestDatabaseClient(env);
  const auth = getAuth({ database });
  return {
    auth,
    database,
    dispose: () => database.$disconnect().catch(() => undefined),
  };
}

export function createRequestCache(env?: Partial<CloudflareEnv>, fallback?: CachePort): CachePort {
  return createEnvironmentCache({
    kv: env?.FOUNDRY_CACHE,
    fallback,
  });
}

export function createRequestRateLimiter(
  env: Partial<CloudflareEnv> | undefined,
  kind: "api" | "sql",
  fallback: FixedWindowRateLimiter,
): RateLimiterPort {
  const binding = kind === "sql" ? env?.SQL_RATE_LIMITER : env?.API_RATE_LIMITER;
  if (binding) {
    return new CloudflareBindingRateLimiter(binding, 60);
  }
  return fallback;
}
