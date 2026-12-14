export interface EnvValidationReport {
  readonly valid: boolean;
  readonly missing: readonly string[];
  readonly warnings: readonly string[];
  readonly configured: {
    readonly database: boolean;
    readonly authSecret: boolean;
    readonly encryptionKeyring: boolean;
    readonly upstashRedis: boolean;
    readonly triggerDev: boolean;
    readonly sentry: boolean;
  };
  readonly cloudflare: {
    readonly hyperdrive: boolean;
    readonly kvCache: boolean;
    readonly workersAi: boolean;
    readonly emailService: boolean;
    readonly queues: boolean;
    readonly workflows: boolean;
    readonly rateLimiting: boolean;
  };
}

export interface CloudflareValidationBindings {
  readonly HYPERDRIVE?: { readonly connectionString?: string };
  readonly FOUNDRY_CACHE?: unknown;
  readonly AI?: unknown;
  readonly EMAIL?: unknown;
  readonly FOUNDRY_EVENTS_QUEUE?: unknown;
  readonly FOUNDRY_JOBS_WORKFLOW?: unknown;
  readonly API_RATE_LIMITER?: unknown;
  readonly SQL_RATE_LIMITER?: unknown;
  readonly DATABASE_URL?: string;
  readonly BETTER_AUTH_SECRET?: string;
  readonly FOUNDRY_ENCRYPTION_KEYS?: string;
  readonly FOUNDRY_CREDENTIAL_KEY?: string;
}

/** Validates required and optional runtime configuration without ever logging or returning secret values. */
export function validateRuntimeEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cfEnv?: CloudflareValidationBindings,
): EnvValidationReport {
  const missing: string[] = [];
  const warnings: string[] = [];

  const hyperdriveUrl = cfEnv?.HYPERDRIVE?.connectionString?.trim() ?? "";
  const databaseUrl =
    hyperdriveUrl || (env.DATABASE_URL?.trim() ?? cfEnv?.DATABASE_URL?.trim() ?? "");
  const authSecret = env.BETTER_AUTH_SECRET?.trim() ?? cfEnv?.BETTER_AUTH_SECRET?.trim() ?? "";
  const encryptionKeys =
    env.FOUNDRY_ENCRYPTION_KEYS?.trim() ??
    cfEnv?.FOUNDRY_ENCRYPTION_KEYS?.trim() ??
    env.FOUNDRY_CREDENTIAL_KEY?.trim() ??
    cfEnv?.FOUNDRY_CREDENTIAL_KEY?.trim() ??
    "";
  const upstashUrl = env.UPSTASH_REDIS_REST_URL?.trim() ?? "";
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? "";
  const triggerKey = env.TRIGGER_SECRET_KEY?.trim() ?? "";
  const sentryDsn = env.SENTRY_DSN?.trim() ?? "";

  if (!databaseUrl) missing.push("DATABASE_URL");
  if (!authSecret) {
    missing.push("BETTER_AUTH_SECRET");
  } else if (authSecret.length < 32) {
    missing.push("BETTER_AUTH_SECRET (must be at least 32 characters)");
  }

  if (!encryptionKeys) {
    missing.push("FOUNDRY_ENCRYPTION_KEYS");
  }

  if ((upstashUrl && !upstashToken) || (!upstashUrl && upstashToken)) {
    warnings.push("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN should both be set.");
  }

  const kvCache = Boolean(cfEnv?.FOUNDRY_CACHE);
  const upstashRedis = Boolean(upstashUrl && upstashToken);
  if (!kvCache && !upstashRedis) {
    warnings.push(
      "Cloudflare KV cache binding (FOUNDRY_CACHE) is not attached; analytics cache falls back to in-memory cache.",
    );
  }

  const workflows = Boolean(cfEnv?.FOUNDRY_JOBS_WORKFLOW);
  const triggerDev = Boolean(triggerKey);
  if (!workflows && !triggerDev) {
    warnings.push(
      "FOUNDRY_JOBS_WORKFLOW binding is not attached; background jobs run via Cron handler fallback or manual API trigger.",
    );
  }

  const emailService = Boolean(cfEnv?.EMAIL);
  if (!emailService && !sentryDsn && !cfEnv) {
    warnings.push("SENTRY_DSN is not configured; error events stay in structured logs only.");
  }

  return {
    valid: missing.length === 0,
    missing,
    warnings,
    configured: {
      database: Boolean(databaseUrl),
      authSecret: authSecret.length >= 32,
      encryptionKeyring: Boolean(encryptionKeys),
      upstashRedis: upstashRedis || kvCache,
      triggerDev: triggerDev || workflows,
      sentry: Boolean(sentryDsn) || Boolean(cfEnv),
    },
    cloudflare: {
      hyperdrive: Boolean(hyperdriveUrl),
      kvCache,
      workersAi: Boolean(cfEnv?.AI),
      emailService,
      queues: Boolean(cfEnv?.FOUNDRY_EVENTS_QUEUE),
      workflows,
      rateLimiting: Boolean(cfEnv?.API_RATE_LIMITER || cfEnv?.SQL_RATE_LIMITER),
    },
  };
}
