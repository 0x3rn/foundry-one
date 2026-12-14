import type {
  NormalizedSecurityFindingInput,
  RlsPolicyMutationInput,
  RlsPolicyPreviewResult,
  SecurityComponentScore,
  SecurityDomain,
  SecurityFindingSeverity,
  SecurityFindingState,
  SecurityScoreSummary,
  StoredSecurityFindingRecord,
} from "@foundry/providers-core";

export class RlsSqlValidationError extends Error {
  readonly code = "INVALID_RLS_MUTATION" as const;

  constructor(message: string) {
    super(message);
    this.name = "RlsSqlValidationError";
  }
}

const SEVERITY_PENALTY: Readonly<Record<SecurityFindingSeverity, number>> = {
  critical: 25,
  high: 12,
  medium: 5,
  low: 2,
  informational: 0,
};

const COMPONENT_DOMAINS: readonly Exclude<SecurityDomain, "general">[] = [
  "database",
  "authentication",
  "storage",
  "functions",
];

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function gradeForScore(score: number): SecurityScoreSummary["grade"] {
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 40) return "D";
  return "F";
}

function isActiveFindingState(state: SecurityFindingState): boolean {
  return state === "open" || state === "acknowledged";
}

export type ScoreableSecurityFinding = Pick<
  StoredSecurityFindingRecord,
  "severity" | "state" | "domain"
> & {
  readonly reintroduced?: boolean;
};

/** Computes deterministic overall and per-component security scores solely from normalized findings. */
export function computeSecurityScore(
  findings: readonly ScoreableSecurityFinding[],
): SecurityScoreSummary {
  const bySeverity: Record<SecurityFindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    informational: 0,
  };

  let openTotal = 0;
  let acknowledgedTotal = 0;
  let resolvedTotal = 0;
  let ignoredTotal = 0;
  let reintroducedTotal = 0;
  let overallPenalty = 0;

  const domainBuckets = new Map<
    Exclude<SecurityDomain, "general">,
    {
      penalty: number;
      openFindings: number;
      criticalCount: number;
      highCount: number;
      mediumCount: number;
      lowCount: number;
      informationalCount: number;
    }
  >();

  for (const domain of COMPONENT_DOMAINS) {
    domainBuckets.set(domain, {
      penalty: 0,
      openFindings: 0,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      informationalCount: 0,
    });
  }

  for (const finding of findings) {
    if (finding.state === "open") openTotal += 1;
    else if (finding.state === "acknowledged") acknowledgedTotal += 1;
    else if (finding.state === "resolved") resolvedTotal += 1;
    else if (finding.state === "ignored") ignoredTotal += 1;

    if (finding.reintroduced && isActiveFindingState(finding.state)) {
      reintroducedTotal += 1;
    }

    if (!isActiveFindingState(finding.state)) {
      continue;
    }

    bySeverity[finding.severity] += 1;
    const penalty = SEVERITY_PENALTY[finding.severity];
    overallPenalty += penalty;

    const bucket = domainBuckets.get(finding.domain === "general" ? "database" : finding.domain);
    if (bucket) {
      bucket.penalty += penalty;
      bucket.openFindings += 1;
      if (finding.severity === "critical") bucket.criticalCount += 1;
      else if (finding.severity === "high") bucket.highCount += 1;
      else if (finding.severity === "medium") bucket.mediumCount += 1;
      else if (finding.severity === "low") bucket.lowCount += 1;
      else bucket.informationalCount += 1;
    }
  }

  const components: SecurityComponentScore[] = COMPONENT_DOMAINS.map((domain) => {
    const bucket = domainBuckets.get(domain)!;
    return {
      domain,
      score: clampScore(100 - bucket.penalty),
      openFindings: bucket.openFindings,
      criticalCount: bucket.criticalCount,
      highCount: bucket.highCount,
      mediumCount: bucket.mediumCount,
      lowCount: bucket.lowCount,
      informationalCount: bucket.informationalCount,
    };
  });

  const overallScore = clampScore(100 - overallPenalty);
  return {
    overallScore,
    grade: gradeForScore(overallScore),
    components,
    openTotal,
    acknowledgedTotal,
    resolvedTotal,
    ignoredTotal,
    reintroducedTotal,
    bySeverity,
  };
}

export interface ReconciledFindingTransition {
  readonly fingerprint: string;
  readonly transition: "new" | "persisted" | "resolved" | "reintroduced" | "unchanged";
  readonly state: SecurityFindingState;
  readonly severity: SecurityFindingSeverity;
  readonly title: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly remediation: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  readonly resolvedAt: Date | null;
}

export interface FindingReconciliationResult {
  readonly records: readonly ReconciledFindingTransition[];
  readonly newCount: number;
  readonly persistedCount: number;
  readonly resolvedCount: number;
  readonly reintroducedCount: number;
}

export interface ExistingFindingSnapshot {
  readonly fingerprint: string;
  readonly severity: SecurityFindingSeverity;
  readonly state: SecurityFindingState;
  readonly title: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly remediation: string | null;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  readonly resolvedAt: Date | null;
}

function readEvidenceDomain(evidence: Readonly<Record<string, unknown>>): SecurityDomain {
  const raw = evidence.domain;
  if (
    raw === "database" ||
    raw === "authentication" ||
    raw === "storage" ||
    raw === "functions" ||
    raw === "general"
  ) {
    return raw;
  }
  return "general";
}

/** Reconciles stored findings with a new scan while avoiding false resolution on degraded checks. */
export function reconcileSecurityFindings(
  existing: readonly ExistingFindingSnapshot[],
  scanned: readonly NormalizedSecurityFindingInput[],
  degradedDomains: readonly SecurityDomain[],
  now = new Date(),
): FindingReconciliationResult {
  const existingByFingerprint = new Map(existing.map((item) => [item.fingerprint, item]));
  const scannedByFingerprint = new Map<string, NormalizedSecurityFindingInput>();
  for (const item of scanned) {
    if (!scannedByFingerprint.has(item.fingerprint)) {
      scannedByFingerprint.set(item.fingerprint, item);
    }
  }

  const degradedSet = new Set(degradedDomains);
  const records: ReconciledFindingTransition[] = [];
  let newCount = 0;
  let persistedCount = 0;
  let resolvedCount = 0;
  let reintroducedCount = 0;

  for (const [fingerprint, finding] of scannedByFingerprint.entries()) {
    const prior = existingByFingerprint.get(fingerprint);
    const enrichedEvidence: Readonly<Record<string, unknown>> = {
      ...finding.evidence,
      domain: finding.domain,
      ruleCode: finding.ruleCode,
      description: finding.description,
    };

    if (!prior) {
      newCount += 1;
      records.push({
        fingerprint,
        transition: "new",
        state: "open",
        severity: finding.severity,
        title: finding.title,
        resourceType: finding.resourceType,
        resourceId: finding.resourceId,
        remediation: finding.remediation,
        evidence: { ...enrichedEvidence, reintroduced: false },
        firstSeenAt: now,
        lastSeenAt: now,
        resolvedAt: null,
      });
      continue;
    }

    if (prior.state === "resolved") {
      reintroducedCount += 1;
      records.push({
        fingerprint,
        transition: "reintroduced",
        state: "open",
        severity: finding.severity,
        title: finding.title,
        resourceType: finding.resourceType,
        resourceId: finding.resourceId,
        remediation: finding.remediation,
        evidence: {
          ...enrichedEvidence,
          reintroduced: true,
          reintroducedAt: now.toISOString(),
        },
        firstSeenAt: prior.firstSeenAt,
        lastSeenAt: now,
        resolvedAt: null,
      });
      continue;
    }

    persistedCount += 1;
    records.push({
      fingerprint,
      transition: "persisted",
      state: prior.state,
      severity: finding.severity,
      title: finding.title,
      resourceType: finding.resourceType,
      resourceId: finding.resourceId,
      remediation: finding.remediation,
      evidence: {
        ...enrichedEvidence,
        reintroduced: Boolean(prior.evidence.reintroduced),
      },
      firstSeenAt: prior.firstSeenAt,
      lastSeenAt: now,
      resolvedAt: null,
    });
  }

  for (const prior of existing) {
    if (scannedByFingerprint.has(prior.fingerprint)) {
      continue;
    }
    const priorDomain = readEvidenceDomain(prior.evidence);
    if (degradedSet.has(priorDomain)) {
      records.push({
        fingerprint: prior.fingerprint,
        transition: "unchanged",
        state: prior.state,
        severity: prior.severity,
        title: prior.title,
        resourceType: prior.resourceType,
        resourceId: prior.resourceId ?? "",
        remediation: prior.remediation ?? "",
        evidence: prior.evidence,
        firstSeenAt: prior.firstSeenAt,
        lastSeenAt: prior.lastSeenAt,
        resolvedAt: prior.resolvedAt,
      });
      continue;
    }

    if (prior.state === "open" || prior.state === "acknowledged") {
      resolvedCount += 1;
      records.push({
        fingerprint: prior.fingerprint,
        transition: "resolved",
        state: "resolved",
        severity: prior.severity,
        title: prior.title,
        resourceType: prior.resourceType,
        resourceId: prior.resourceId ?? "",
        remediation: prior.remediation ?? "",
        evidence: { ...prior.evidence, reintroduced: false },
        firstSeenAt: prior.firstSeenAt,
        lastSeenAt: prior.lastSeenAt,
        resolvedAt: now,
      });
    }
  }

  return {
    records,
    newCount,
    persistedCount,
    resolvedCount,
    reintroducedCount,
  };
}

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const ALLOWED_ROLES = new Set(["anon", "authenticated", "service_role", "public", "postgres"]);
const ALLOWED_COMMANDS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "ALL"]);

function validateSqlIdentifier(value: string | undefined, label: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || !IDENTIFIER_PATTERN.test(trimmed)) {
    throw new RlsSqlValidationError(
      `${label} must be a valid PostgreSQL identifier (letters, numbers, underscore, max 63 chars).`,
    );
  }
  return trimmed;
}

function quotePgIdentifier(value: string): string {
  return `"${value}"`;
}

function validatePredicateExpression(expr: string | undefined, label: string): string {
  const trimmed = expr?.trim() ?? "";
  if (!trimmed || trimmed.length > 500) {
    throw new RlsSqlValidationError(`${label} must be between 1 and 500 characters.`);
  }
  if (/;|--|\/\*|\*\/|\\/.test(trimmed)) {
    throw new RlsSqlValidationError(
      `${label} cannot contain statement separators, comments, or backslashes.`,
    );
  }
  if (/\b(DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|COPY|EXECUTE|DO)\b/i.test(trimmed)) {
    throw new RlsSqlValidationError(`${label} cannot contain DDL or administrative SQL keywords.`);
  }
  return trimmed;
}

function normalizeRoles(
  roles: readonly string[] | undefined,
  fallback: readonly string[],
): string[] {
  const list = roles && roles.length > 0 ? roles : fallback;
  const cleaned: string[] = [];
  for (const role of list) {
    const normalized = role.trim().toLowerCase();
    if (!ALLOWED_ROLES.has(normalized)) {
      throw new RlsSqlValidationError(
        `Role "${role}" is not allowed in the visual RLS policy builder.`,
      );
    }
    if (!cleaned.includes(normalized)) {
      cleaned.push(normalized);
    }
  }
  return cleaned;
}

/** Validates an RLS mutation request and produces deterministic, injection-safe PostgreSQL DDL. */
export function buildRlsPolicySql(input: RlsPolicyMutationInput): RlsPolicyPreviewResult {
  const schema = validateSqlIdentifier(input.schema, "schema");
  const table = validateSqlIdentifier(input.table, "table");
  const qualifiedTable = `${quotePgIdentifier(schema)}.${quotePgIdentifier(table)}`;

  if (input.operation === "enable_rls") {
    const sql = `ALTER TABLE ${qualifiedTable} ENABLE ROW LEVEL SECURITY;`;
    return {
      operation: "enable_rls",
      schema,
      table,
      sql,
      summary: `Enable Row-Level Security on ${schema}.${table}.`,
      requiresConfirmation: true,
      destructive: false,
      riskLevel: "medium",
    };
  }

  if (input.operation === "disable_rls") {
    const sql = `ALTER TABLE ${qualifiedTable} DISABLE ROW LEVEL SECURITY;`;
    return {
      operation: "disable_rls",
      schema,
      table,
      sql,
      summary: `Disable Row-Level Security on ${schema}.${table}. This removes row-level access enforcement.`,
      requiresConfirmation: true,
      destructive: true,
      riskLevel: "critical",
    };
  }

  const policyName = validateSqlIdentifier(input.policyName, "policyName");

  if (input.operation === "drop_policy") {
    const sql = `DROP POLICY IF EXISTS ${quotePgIdentifier(policyName)} ON ${qualifiedTable};`;
    return {
      operation: "drop_policy",
      schema,
      table,
      policyName,
      sql,
      summary: `Drop RLS policy "${policyName}" from ${schema}.${table}.`,
      requiresConfirmation: true,
      destructive: true,
      riskLevel: "high",
    };
  }

  if (input.operation !== "create_policy") {
    throw new RlsSqlValidationError("Unsupported RLS operation.");
  }

  const pattern = input.pattern ?? "custom";
  let command = (input.command ?? "SELECT").toUpperCase();
  let roles = normalizeRoles(input.roles, ["authenticated"]);
  let usingExpr: string | undefined;
  let checkExpr: string | undefined;

  if (pattern === "owner_only") {
    const ownerCol = validateSqlIdentifier(input.ownerColumn ?? "user_id", "ownerColumn");
    const expr = `auth.uid() = ${quotePgIdentifier(ownerCol)}`;
    command = input.command && ALLOWED_COMMANDS.has(input.command) ? input.command : "ALL";
    roles = normalizeRoles(input.roles, ["authenticated"]);
    if (command !== "INSERT") usingExpr = expr;
    if (command === "INSERT" || command === "UPDATE" || command === "ALL") checkExpr = expr;
  } else if (pattern === "tenant_scoped") {
    const tenantCol = validateSqlIdentifier(input.tenantColumn ?? "tenant_id", "tenantColumn");
    const expr = `(auth.jwt() ->> 'tenant_id') = ${quotePgIdentifier(tenantCol)}::text`;
    command = input.command && ALLOWED_COMMANDS.has(input.command) ? input.command : "ALL";
    roles = normalizeRoles(input.roles, ["authenticated"]);
    if (command !== "INSERT") usingExpr = expr;
    if (command === "INSERT" || command === "UPDATE" || command === "ALL") checkExpr = expr;
  } else if (pattern === "authenticated_read") {
    command = "SELECT";
    roles = ["authenticated"];
    usingExpr = "auth.role() = 'authenticated'";
  } else if (pattern === "authenticated_crud") {
    command = "ALL";
    roles = ["authenticated"];
    usingExpr = "auth.role() = 'authenticated'";
    checkExpr = "auth.role() = 'authenticated'";
  } else if (pattern === "public_read_only") {
    command = "SELECT";
    roles = ["anon", "authenticated"];
    usingExpr = "true";
  } else {
    if (!ALLOWED_COMMANDS.has(command)) {
      throw new RlsSqlValidationError("command must be SELECT, INSERT, UPDATE, DELETE, or ALL.");
    }
    if (command === "INSERT") {
      checkExpr = validatePredicateExpression(
        input.checkExpression ?? input.usingExpression,
        "checkExpression",
      );
    } else if (command === "SELECT" || command === "DELETE") {
      usingExpr = validatePredicateExpression(input.usingExpression, "usingExpression");
    } else {
      usingExpr = validatePredicateExpression(input.usingExpression, "usingExpression");
      checkExpr = input.checkExpression
        ? validatePredicateExpression(input.checkExpression, "checkExpression")
        : usingExpr;
    }
  }

  const permissiveKeyword = input.permissive === false ? "AS RESTRICTIVE" : "AS PERMISSIVE";
  const rolesSql = roles.map((r) => (r === "public" ? "PUBLIC" : quotePgIdentifier(r))).join(", ");
  const clauses = [
    `CREATE POLICY ${quotePgIdentifier(policyName)}`,
    `ON ${qualifiedTable}`,
    permissiveKeyword,
    `FOR ${command}`,
    `TO ${rolesSql}`,
    ...(usingExpr ? [`USING (${usingExpr})`] : []),
    ...(checkExpr ? [`WITH CHECK (${checkExpr})`] : []),
  ];
  const sql = `${clauses.join("\n  ")};`;

  const targetsAnonWrite =
    (roles.includes("anon") || roles.includes("public")) && command !== "SELECT";
  const broadTrue =
    usingExpr?.trim().toLowerCase() === "true" || checkExpr?.trim().toLowerCase() === "true";

  const riskLevel: RlsPolicyPreviewResult["riskLevel"] =
    targetsAnonWrite && broadTrue
      ? "critical"
      : targetsAnonWrite || (broadTrue && command !== "SELECT")
        ? "high"
        : "medium";

  return {
    operation: "create_policy",
    schema,
    table,
    policyName,
    sql,
    summary: `Create ${input.permissive === false ? "restrictive" : "permissive"} ${command} policy "${policyName}" on ${schema}.${table} for ${roles.join(", ")}.`,
    requiresConfirmation: true,
    destructive: false,
    riskLevel,
  };
}
