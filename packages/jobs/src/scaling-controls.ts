export type CacheStrategyMode =
  "memory" | "cloudflare_kv" | "workers_cache" | "hybrid" | "upstash_redis";

export interface OperationalScalingPolicy {
  readonly jobConcurrency: {
    readonly metricCollection: number;
    readonly healthChecks: number;
    readonly securityScans: number;
  };
  readonly retentionDays: {
    readonly metricSnapshots: number;
    readonly logEntries: number;
    readonly auditLogs: number;
  };
  readonly cacheStrategy: {
    readonly mode: CacheStrategyMode;
    readonly analyticsTtlSeconds: number;
    readonly metadataTtlSeconds: number;
  };
  readonly providerRateLimits: {
    readonly supabaseRequestsPerMinute: number;
    readonly firebaseRequestsPerMinute: number;
    readonly burstMultiplier: number;
  };
}

export const SCALING_POLICY_BOUNDS = {
  jobConcurrency: { min: 1, max: 20 },
  metricSnapshotsDays: { min: 7, max: 365 },
  logEntriesDays: { min: 1, max: 90 },
  auditLogsDays: { min: 30, max: 2555 },
  cacheTtlSeconds: { min: 10, max: 3600 },
  requestsPerMinute: { min: 10, max: 6000 },
  burstMultiplier: { min: 1, max: 3 },
} as const;

export const DEFAULT_OPERATIONAL_SCALING_POLICY: OperationalScalingPolicy = {
  jobConcurrency: {
    metricCollection: 4,
    healthChecks: 6,
    securityScans: 3,
  },
  retentionDays: {
    metricSnapshots: 90,
    logEntries: 30,
    auditLogs: 365,
  },
  cacheStrategy: {
    mode: "hybrid",
    analyticsTtlSeconds: 120,
    metadataTtlSeconds: 300,
  },
  providerRateLimits: {
    supabaseRequestsPerMinute: 120,
    firebaseRequestsPerMinute: 180,
    burstMultiplier: 2,
  },
};

export class ScalingPolicyValidationError extends Error {
  readonly code = "INVALID_SCALING_POLICY" as const;

  constructor(message: string) {
    super(message);
    this.name = "ScalingPolicyValidationError";
  }
}

function assertBoundedInteger(
  value: unknown,
  field: string,
  bounds: { readonly min: number; readonly max: number },
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    throw new ScalingPolicyValidationError(
      `${field} must be an integer between ${bounds.min} and ${bounds.max}.`,
    );
  }
  return value;
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ScalingPolicyValidationError(`${field} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

export function validateOperationalScalingPolicy(input: unknown): OperationalScalingPolicy {
  const root = asObject(input, "scalingPolicy");
  const jobConcurrency = asObject(root.jobConcurrency, "jobConcurrency");
  const retentionDays = asObject(root.retentionDays, "retentionDays");
  const cacheStrategy = asObject(root.cacheStrategy, "cacheStrategy");
  const providerRateLimits = asObject(root.providerRateLimits, "providerRateLimits");

  const mode = cacheStrategy.mode;
  if (
    mode !== "memory" &&
    mode !== "cloudflare_kv" &&
    mode !== "workers_cache" &&
    mode !== "hybrid" &&
    mode !== "upstash_redis"
  ) {
    throw new ScalingPolicyValidationError(
      "cacheStrategy.mode must be memory, cloudflare_kv, workers_cache, or hybrid.",
    );
  }

  return {
    jobConcurrency: {
      metricCollection: assertBoundedInteger(
        jobConcurrency.metricCollection,
        "jobConcurrency.metricCollection",
        SCALING_POLICY_BOUNDS.jobConcurrency,
      ),
      healthChecks: assertBoundedInteger(
        jobConcurrency.healthChecks,
        "jobConcurrency.healthChecks",
        SCALING_POLICY_BOUNDS.jobConcurrency,
      ),
      securityScans: assertBoundedInteger(
        jobConcurrency.securityScans,
        "jobConcurrency.securityScans",
        SCALING_POLICY_BOUNDS.jobConcurrency,
      ),
    },
    retentionDays: {
      metricSnapshots: assertBoundedInteger(
        retentionDays.metricSnapshots,
        "retentionDays.metricSnapshots",
        SCALING_POLICY_BOUNDS.metricSnapshotsDays,
      ),
      logEntries: assertBoundedInteger(
        retentionDays.logEntries,
        "retentionDays.logEntries",
        SCALING_POLICY_BOUNDS.logEntriesDays,
      ),
      auditLogs: assertBoundedInteger(
        retentionDays.auditLogs,
        "retentionDays.auditLogs",
        SCALING_POLICY_BOUNDS.auditLogsDays,
      ),
    },
    cacheStrategy: {
      mode,
      analyticsTtlSeconds: assertBoundedInteger(
        cacheStrategy.analyticsTtlSeconds,
        "cacheStrategy.analyticsTtlSeconds",
        SCALING_POLICY_BOUNDS.cacheTtlSeconds,
      ),
      metadataTtlSeconds: assertBoundedInteger(
        cacheStrategy.metadataTtlSeconds,
        "cacheStrategy.metadataTtlSeconds",
        SCALING_POLICY_BOUNDS.cacheTtlSeconds,
      ),
    },
    providerRateLimits: {
      supabaseRequestsPerMinute: assertBoundedInteger(
        providerRateLimits.supabaseRequestsPerMinute,
        "providerRateLimits.supabaseRequestsPerMinute",
        SCALING_POLICY_BOUNDS.requestsPerMinute,
      ),
      firebaseRequestsPerMinute: assertBoundedInteger(
        providerRateLimits.firebaseRequestsPerMinute,
        "providerRateLimits.firebaseRequestsPerMinute",
        SCALING_POLICY_BOUNDS.requestsPerMinute,
      ),
      burstMultiplier: assertBoundedInteger(
        providerRateLimits.burstMultiplier,
        "providerRateLimits.burstMultiplier",
        SCALING_POLICY_BOUNDS.burstMultiplier,
      ),
    },
  };
}

export interface ScalingPlanEvaluation {
  readonly peakConcurrentProviderCalls: number;
  readonly storageFootprintTier: "compact" | "standard" | "extended";
  readonly warnings: readonly string[];
}

export function evaluateScalingPlan(
  policy: OperationalScalingPolicy,
  workload: {
    readonly projectCount: number;
    readonly activeProviders: readonly string[];
  },
): ScalingPlanEvaluation {
  const validated = validateOperationalScalingPolicy(policy);
  const projectCount = Math.max(0, Math.floor(workload.projectCount));
  const peakConcurrentProviderCalls =
    validated.jobConcurrency.metricCollection +
    validated.jobConcurrency.healthChecks +
    validated.jobConcurrency.securityScans;

  const warnings: string[] = [];

  if (projectCount > 10 && validated.cacheStrategy.mode === "memory") {
    warnings.push(
      "In-memory caching with more than 10 projects risks cold-worker cache misses; switch cacheStrategy.mode to hybrid or cloudflare_kv.",
    );
  }

  const lowestRpm = Math.min(
    validated.providerRateLimits.supabaseRequestsPerMinute,
    validated.providerRateLimits.firebaseRequestsPerMinute,
  );
  if (peakConcurrentProviderCalls * 4 > lowestRpm) {
    warnings.push(
      `Combined job concurrency (${peakConcurrentProviderCalls}) may saturate the configured provider rate limit (${lowestRpm} req/min).`,
    );
  }

  const storageFootprintTier =
    validated.retentionDays.metricSnapshots <= 30 && validated.retentionDays.logEntries <= 14
      ? "compact"
      : validated.retentionDays.metricSnapshots >= 180 || validated.retentionDays.logEntries >= 60
        ? "extended"
        : "standard";

  return {
    peakConcurrentProviderCalls,
    storageFootprintTier,
    warnings,
  };
}
