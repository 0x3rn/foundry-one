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
}

/** Validates required and optional runtime configuration without ever logging or returning secret values. */
export function validateRuntimeEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EnvValidationReport {
  const missing: string[] = [];
  const warnings: string[] = [];

  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  const authSecret = env.BETTER_AUTH_SECRET?.trim() ?? "";
  const encryptionKeys = env.FOUNDRY_ENCRYPTION_KEYS?.trim() ?? "";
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
  if (!upstashUrl && !upstashToken) {
    warnings.push(
      "Upstash Redis is not configured; analytics cache falls back to in-memory cache.",
    );
  }
  if (!sentryDsn) {
    warnings.push("SENTRY_DSN is not configured; error events stay in structured logs only.");
  }
  if (!triggerKey) {
    warnings.push(
      "TRIGGER_SECRET_KEY is not configured; scheduled jobs run via manual API trigger.",
    );
  }

  return {
    valid: missing.length === 0,
    missing,
    warnings,
    configured: {
      database: Boolean(databaseUrl),
      authSecret: authSecret.length >= 32,
      encryptionKeyring: Boolean(encryptionKeys),
      upstashRedis: Boolean(upstashUrl && upstashToken),
      triggerDev: Boolean(triggerKey),
      sentry: Boolean(sentryDsn),
    },
  };
}
