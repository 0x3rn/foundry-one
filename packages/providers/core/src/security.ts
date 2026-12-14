import type { ProviderName } from "@foundry/types";

export type SecurityFindingSeverity = "critical" | "high" | "medium" | "low" | "informational";

export type SecurityFindingState = "open" | "acknowledged" | "resolved" | "ignored";

export type SecurityDomain = "database" | "authentication" | "storage" | "functions" | "general";

export type RlsPolicyPattern =
  | "owner_only"
  | "authenticated_read"
  | "authenticated_crud"
  | "public_read_only"
  | "tenant_scoped"
  | "custom";

export interface SecurityTablePolicySummary {
  readonly name: string;
  readonly command: string;
  readonly roles: readonly string[];
  readonly usingExpression?: string;
  readonly checkExpression?: string;
  readonly permissive?: boolean;
}

export interface DatabaseExposureEntry {
  readonly schema: string;
  readonly table: string;
  readonly apiExposed: boolean;
  readonly rlsEnabled: boolean;
  readonly rlsForced: boolean;
  readonly policyCount: number;
  readonly anonReadable: boolean;
  readonly anonWritable: boolean;
  readonly authenticatedReadable: boolean;
  readonly authenticatedWritable: boolean;
  readonly sensitiveColumns: readonly string[];
  readonly riskLevel: SecurityFindingSeverity | "safe";
  readonly policies: readonly SecurityTablePolicySummary[];
}

export interface NormalizedSecurityFindingInput {
  readonly fingerprint: string;
  readonly title: string;
  readonly severity: SecurityFindingSeverity;
  readonly domain: SecurityDomain;
  readonly ruleCode: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly description: string;
  readonly remediation: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface StoredSecurityFindingRecord {
  readonly id: string;
  readonly projectId: string;
  readonly fingerprint: string;
  readonly severity: SecurityFindingSeverity;
  readonly state: SecurityFindingState;
  readonly domain: SecurityDomain;
  readonly ruleCode: string;
  readonly title: string;
  readonly resourceType: string;
  readonly resourceId?: string;
  readonly description?: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly remediation?: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly resolvedAt?: string;
  readonly reintroduced?: boolean;
}

export interface SecurityComponentScore {
  readonly domain: Exclude<SecurityDomain, "general">;
  readonly score: number;
  readonly openFindings: number;
  readonly criticalCount: number;
  readonly highCount: number;
  readonly mediumCount: number;
  readonly lowCount: number;
  readonly informationalCount: number;
}

export interface SecurityScoreSummary {
  readonly overallScore: number;
  readonly grade: "A" | "B" | "C" | "D" | "F";
  readonly components: readonly SecurityComponentScore[];
  readonly openTotal: number;
  readonly acknowledgedTotal: number;
  readonly resolvedTotal: number;
  readonly ignoredTotal: number;
  readonly reintroducedTotal: number;
  readonly bySeverity: Readonly<Record<SecurityFindingSeverity, number>>;
}

export interface SecurityCapabilities {
  readonly databaseScan: boolean;
  readonly storageScan: boolean;
  readonly authScan: boolean;
  readonly functionsScan: boolean;
  readonly rlsInspect: boolean;
  readonly rlsMutate: boolean;
  readonly exposureMatrix: boolean;
  readonly rulesManage?: boolean;
}

export type SecurityRuleTarget = "firestore" | "realtime_database" | "storage";

export interface SecurityRuleDocument {
  readonly target: SecurityRuleTarget;
  readonly source: string;
  readonly releaseName?: string;
  readonly rulesetName?: string;
  readonly updatedAt?: string;
}

export interface SecurityRuleValidationIssue {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly line?: number;
}

export interface SecurityRulePreviewResult {
  readonly target: SecurityRuleTarget;
  readonly valid: boolean;
  readonly issues: readonly SecurityRuleValidationIssue[];
  readonly findings: readonly NormalizedSecurityFindingInput[];
  readonly diffSummary: string;
  readonly requiresConfirmation: boolean;
}

export interface SecurityRuleDeployResult {
  readonly applied: boolean;
  readonly target: SecurityRuleTarget;
  readonly releaseName?: string;
  readonly rulesetName?: string;
  readonly findings: readonly NormalizedSecurityFindingInput[];
}

export interface SecurityScanReport {
  readonly provider: ProviderName;
  readonly status: "available" | "partial" | "unavailable";
  readonly reason?: string;
  readonly scannedAt: string;
  readonly capabilities: SecurityCapabilities;
  readonly findings: readonly NormalizedSecurityFindingInput[];
  readonly exposureMatrix: readonly DatabaseExposureEntry[];
  readonly degradedChecks: readonly string[];
  readonly degradedDomains: readonly SecurityDomain[];
}

export interface RlsPolicyMutationInput {
  readonly schema: string;
  readonly table: string;
  readonly operation: "enable_rls" | "disable_rls" | "create_policy" | "drop_policy";
  readonly policyName?: string;
  readonly command?: "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ALL";
  readonly roles?: readonly string[];
  readonly permissive?: boolean;
  readonly usingExpression?: string;
  readonly checkExpression?: string;
  readonly pattern?: RlsPolicyPattern;
  readonly ownerColumn?: string;
  readonly tenantColumn?: string;
}

export interface RlsPolicyPreviewResult {
  readonly operation: RlsPolicyMutationInput["operation"];
  readonly schema: string;
  readonly table: string;
  readonly policyName?: string;
  readonly sql: string;
  readonly summary: string;
  readonly requiresConfirmation: boolean;
  readonly destructive: boolean;
  readonly riskLevel: SecurityFindingSeverity | "low";
}

export interface RlsPolicyMutationResult {
  readonly applied: boolean;
  readonly operation: RlsPolicyMutationInput["operation"];
  readonly schema: string;
  readonly table: string;
  readonly policyName?: string;
  readonly sql: string;
}
