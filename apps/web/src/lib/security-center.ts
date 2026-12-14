import type {
  RlsPolicyMutationInput,
  RlsPolicyPattern,
  SecurityDomain,
  SecurityFindingSeverity,
  SecurityFindingState,
  SecurityRuleTarget,
  StoredSecurityFindingRecord,
} from "@foundry/providers-core";

export type SecurityGetResource = "overview" | "findings" | "exposure" | "history" | "rules";

export type SecurityPostOperation =
  | "run-scan"
  | "update-finding-state"
  | "preview-rls-mutation"
  | "prepare-rls-mutation"
  | "apply-rls-mutation"
  | "preview-rules-deploy"
  | "prepare-rules-deploy"
  | "deploy-rules";

export interface ParsedSecurityGetRequest {
  readonly resource: SecurityGetResource;
  readonly state: SecurityFindingState | "all";
  readonly severity: SecurityFindingSeverity | "all";
  readonly domain: SecurityDomain | "all";
  readonly schema?: string;
}

export type ParsedSecurityPostRequest =
  | { readonly operation: "run-scan" }
  | {
      readonly operation: "update-finding-state";
      readonly findingId: string;
      readonly state: SecurityFindingState;
    }
  | {
      readonly operation: "preview-rls-mutation" | "prepare-rls-mutation";
      readonly mutation: RlsPolicyMutationInput;
    }
  | {
      readonly operation: "apply-rls-mutation";
      readonly mutation: RlsPolicyMutationInput;
      readonly confirmationToken: string;
    }
  | {
      readonly operation: "preview-rules-deploy" | "prepare-rules-deploy";
      readonly target: SecurityRuleTarget;
      readonly source: string;
    }
  | {
      readonly operation: "deploy-rules";
      readonly target: SecurityRuleTarget;
      readonly source: string;
      readonly confirmationToken: string;
    };

export class SecurityRequestValidationError extends Error {
  readonly code = "INVALID_SECURITY_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "SecurityRequestValidationError";
  }
}

const VALID_STATES = new Set<string>(["all", "open", "acknowledged", "resolved", "ignored"]);
const VALID_MUTABLE_STATES = new Set<string>(["open", "acknowledged", "resolved", "ignored"]);
const VALID_SEVERITIES = new Set<string>([
  "all",
  "critical",
  "high",
  "medium",
  "low",
  "informational",
]);
const VALID_DOMAINS = new Set<string>([
  "all",
  "database",
  "authentication",
  "storage",
  "functions",
  "general",
]);
const VALID_RLS_OPS = new Set<string>([
  "enable_rls",
  "disable_rls",
  "create_policy",
  "drop_policy",
]);
const VALID_PATTERNS = new Set<string>([
  "owner_only",
  "authenticated_read",
  "authenticated_crud",
  "public_read_only",
  "tenant_scoped",
  "custom",
]);
const VALID_COMMANDS = new Set<string>(["SELECT", "INSERT", "UPDATE", "DELETE", "ALL"]);

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SecurityRequestValidationError("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredString(value: unknown, field: string): string {
  const parsed = optionalString(value);
  if (!parsed) {
    throw new SecurityRequestValidationError(`${field} is required.`);
  }
  return parsed;
}

function parseRlsMutation(raw: unknown): RlsPolicyMutationInput {
  const body = asRecord(raw);
  const schema = requiredString(body.schema, "schema");
  const table = requiredString(body.table, "table");
  const operation = requiredString(body.operation, "mutation.operation");
  if (!VALID_RLS_OPS.has(operation)) {
    throw new SecurityRequestValidationError(
      "mutation.operation must be enable_rls, disable_rls, create_policy, or drop_policy.",
    );
  }

  const policyName = optionalString(body.policyName);
  const commandRaw = optionalString(body.command)?.toUpperCase();
  if (commandRaw && !VALID_COMMANDS.has(commandRaw)) {
    throw new SecurityRequestValidationError(
      "command must be SELECT, INSERT, UPDATE, DELETE, or ALL.",
    );
  }

  const patternRaw = optionalString(body.pattern);
  if (patternRaw && !VALID_PATTERNS.has(patternRaw)) {
    throw new SecurityRequestValidationError("Unsupported RLS policy pattern.");
  }

  let roles: readonly string[] | undefined;
  if (body.roles !== undefined) {
    if (Array.isArray(body.roles)) {
      roles = body.roles.map((r) => String(r).trim()).filter(Boolean);
    } else if (typeof body.roles === "string") {
      roles = body.roles
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean);
    } else {
      throw new SecurityRequestValidationError("roles must be an array or comma-separated list.");
    }
  }

  return {
    schema,
    table,
    operation: operation as RlsPolicyMutationInput["operation"],
    ...(policyName ? { policyName } : {}),
    ...(commandRaw ? { command: commandRaw as RlsPolicyMutationInput["command"] } : {}),
    ...(roles ? { roles } : {}),
    ...(typeof body.permissive === "boolean" ? { permissive: body.permissive } : {}),
    ...(optionalString(body.usingExpression)
      ? { usingExpression: optionalString(body.usingExpression) }
      : {}),
    ...(optionalString(body.checkExpression)
      ? { checkExpression: optionalString(body.checkExpression) }
      : {}),
    ...(patternRaw ? { pattern: patternRaw as RlsPolicyPattern } : {}),
    ...(optionalString(body.ownerColumn) ? { ownerColumn: optionalString(body.ownerColumn) } : {}),
    ...(optionalString(body.tenantColumn)
      ? { tenantColumn: optionalString(body.tenantColumn) }
      : {}),
  };
}

export function parseSecurityGetRequest(url: string): ParsedSecurityGetRequest {
  const parsedUrl = new URL(url);
  const resource = parsedUrl.searchParams.get("resource") ?? "overview";
  if (!["overview", "findings", "exposure", "history"].includes(resource)) {
    throw new SecurityRequestValidationError(
      "resource must be overview, findings, exposure, or history.",
    );
  }

  const state = parsedUrl.searchParams.get("state") ?? "all";
  if (!VALID_STATES.has(state)) {
    throw new SecurityRequestValidationError("Invalid finding state filter.");
  }

  const severity = parsedUrl.searchParams.get("severity") ?? "all";
  if (!VALID_SEVERITIES.has(severity)) {
    throw new SecurityRequestValidationError("Invalid finding severity filter.");
  }

  const domain = parsedUrl.searchParams.get("domain") ?? "all";
  if (!VALID_DOMAINS.has(domain)) {
    throw new SecurityRequestValidationError("Invalid finding domain filter.");
  }

  const schema = optionalString(parsedUrl.searchParams.get("schema"));
  if (schema && !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(schema)) {
    throw new SecurityRequestValidationError("schema must be a valid PostgreSQL identifier.");
  }

  return {
    resource: resource as SecurityGetResource,
    state: state as ParsedSecurityGetRequest["state"],
    severity: severity as ParsedSecurityGetRequest["severity"],
    domain: domain as ParsedSecurityGetRequest["domain"],
    ...(schema ? { schema } : {}),
  };
}

export async function parseSecurityPostRequest(
  request: Request,
): Promise<ParsedSecurityPostRequest> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new SecurityRequestValidationError("Request body must be valid JSON.");
  }

  const body = asRecord(raw);
  const operation = requiredString(body.operation, "operation");

  if (operation === "run-scan") {
    return { operation: "run-scan" };
  }

  if (operation === "update-finding-state") {
    const findingId = requiredString(body.findingId, "findingId");
    const state = requiredString(body.state, "state");
    if (!VALID_MUTABLE_STATES.has(state)) {
      throw new SecurityRequestValidationError(
        "state must be open, acknowledged, resolved, or ignored.",
      );
    }
    return {
      operation: "update-finding-state",
      findingId,
      state: state as SecurityFindingState,
    };
  }

  if (operation === "preview-rls-mutation" || operation === "prepare-rls-mutation") {
    return {
      operation,
      mutation: parseRlsMutation(body.mutation ?? body),
    };
  }

  if (operation === "apply-rls-mutation") {
    const confirmationToken = requiredString(body.confirmationToken, "confirmationToken");
    return {
      operation: "apply-rls-mutation",
      mutation: parseRlsMutation(body.mutation ?? body),
      confirmationToken,
    };
  }

  if (operation === "preview-rules-deploy" || operation === "prepare-rules-deploy") {
    const target = requiredString(body.target, "target");
    if (target !== "firestore" && target !== "realtime_database" && target !== "storage") {
      throw new SecurityRequestValidationError(
        "target must be firestore, realtime_database, or storage.",
      );
    }
    const source = typeof body.source === "string" ? body.source : "";
    if (!source.trim()) {
      throw new SecurityRequestValidationError("source rules content is required.");
    }
    return {
      operation,
      target,
      source,
    };
  }

  if (operation === "deploy-rules") {
    const target = requiredString(body.target, "target");
    if (target !== "firestore" && target !== "realtime_database" && target !== "storage") {
      throw new SecurityRequestValidationError(
        "target must be firestore, realtime_database, or storage.",
      );
    }
    const source = typeof body.source === "string" ? body.source : "";
    if (!source.trim()) {
      throw new SecurityRequestValidationError("source rules content is required.");
    }
    const confirmationToken = requiredString(body.confirmationToken, "confirmationToken");
    return {
      operation: "deploy-rules",
      target,
      source,
      confirmationToken,
    };
  }

  throw new SecurityRequestValidationError("Unsupported security operation.");
}

export function isDestructiveRlsOperation(operation: RlsPolicyMutationInput["operation"]): boolean {
  return operation === "disable_rls" || operation === "drop_policy";
}

export function scrubSecurityAuditMetadata(
  metadata: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const blockedKeys = new Set([
    "confirmationtoken",
    "token",
    "serviceRoleKey",
    "servicerolekey",
    "managementApiToken",
    "managementapitoken",
    "databaseUrl",
    "databaseurl",
  ]);

  return Object.fromEntries(
    Object.entries(metadata)
      .filter(([key]) => !blockedKeys.has(key.toLowerCase()))
      .map(([key, value]) => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          return [key, scrubSecurityAuditMetadata(value as Readonly<Record<string, unknown>>)];
        }
        return [key, value];
      }),
  );
}

export function filterSecurityFindings(
  findings: readonly StoredSecurityFindingRecord[],
  filters: {
    readonly state?: SecurityFindingState | "all";
    readonly severity?: SecurityFindingSeverity | "all";
    readonly domain?: SecurityDomain | "all";
    readonly search?: string;
  },
): readonly StoredSecurityFindingRecord[] {
  const normalizedSearch = filters.search?.trim().toLowerCase() ?? "";
  return findings.filter((finding) => {
    if (filters.state && filters.state !== "all" && finding.state !== filters.state) return false;
    if (filters.severity && filters.severity !== "all" && finding.severity !== filters.severity) {
      return false;
    }
    if (filters.domain && filters.domain !== "all" && finding.domain !== filters.domain) {
      return false;
    }
    if (normalizedSearch) {
      const haystack = [
        finding.title,
        finding.resourceId ?? "",
        finding.resourceType,
        finding.ruleCode,
        finding.description ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(normalizedSearch)) return false;
    }
    return true;
  });
}
