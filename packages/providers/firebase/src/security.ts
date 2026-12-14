import { createHash } from "node:crypto";
import {
  ProviderError,
  type NormalizedFinding,
  type NormalizedSecurityFindingInput,
  type SecurityCapabilities,
  type SecurityProvider,
  type SecurityRuleDeployResult,
  type SecurityRuleDocument,
  type SecurityRulePreviewResult,
  type SecurityRuleTarget,
  type SecurityRuleValidationIssue,
  type SecurityScanReport,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

function fingerprintRule(target: SecurityRuleTarget, ruleCode: string, resourceId: string): string {
  return createHash("sha256")
    .update(`firebase:${target}:${ruleCode}:${resourceId}`)
    .digest("hex")
    .slice(0, 24);
}

function stripCelComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function validateCelBraces(source: string): SecurityRuleValidationIssue[] {
  const issues: SecurityRuleValidationIssue[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  const cleaned = stripCelComments(source);
  for (let i = 0; i < cleaned.length; i += 1) {
    const char = cleaned[i];
    const prev = cleaned[i - 1];
    if (char === "'" && !inDouble && prev !== "\\") inSingle = !inSingle;
    else if (char === '"' && !inSingle && prev !== "\\") inDouble = !inDouble;
    if (inSingle || inDouble) continue;
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth < 0) {
        issues.push({
          severity: "error",
          message: "Unexpected closing brace '}' in rules source.",
        });
        return issues;
      }
    }
  }
  if (depth !== 0) {
    issues.push({ severity: "error", message: "Unclosed block brace '{' in rules source." });
  }
  return issues;
}

export function validateSecurityRuleSyntax(
  target: SecurityRuleTarget,
  source: string,
): SecurityRuleValidationIssue[] {
  const trimmed = source.trim();
  if (!trimmed) {
    return [{ severity: "error", message: "Security rules source cannot be empty." }];
  }

  if (target === "realtime_database") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [{ severity: "error", message: "Realtime Database rules must be valid JSON." }];
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [
        { severity: "error", message: "Realtime Database rules must decode to a JSON object." },
      ];
    }
    if (!("rules" in parsed)) {
      return [
        {
          severity: "error",
          message: "Realtime Database rules JSON must define a top-level 'rules' object.",
        },
      ];
    }
    return [];
  }

  const issues = validateCelBraces(source);
  const serviceExpectation = target === "firestore" ? "cloud.firestore" : "firebase.storage";
  if (!trimmed.includes(serviceExpectation)) {
    issues.push({
      severity: "error",
      message: `${target === "firestore" ? "Firestore" : "Storage"} rules must declare 'service ${serviceExpectation}'.`,
    });
  }
  if (!/\brules_version\s*=\s*['"]2['"]/.test(trimmed)) {
    issues.push({
      severity: "warning",
      message: "Recommend declaring rules_version = '2'; at the top of the rules file.",
    });
  }
  return issues;
}

export function analyzeFirestoreRules(source: string): NormalizedSecurityFindingInput[] {
  const cleaned = stripCelComments(source);
  const findings: NormalizedSecurityFindingInput[] = [];

  if (/\ballow\s+[^:;]*(?:read|write)[^:]*:\s*if\s+true\s*;/.test(cleaned)) {
    const includesWrite = /\ballow\s+[^:;]*write[^:]*:\s*if\s+true\s*;/.test(cleaned);
    findings.push({
      fingerprint: fingerprintRule("firestore", "firestore_open_rule", "firestore.rules"),
      title: includesWrite
        ? "Firestore rules allow unauthenticated public writes"
        : "Firestore rules allow unauthenticated public reads",
      severity: includesWrite ? "critical" : "high",
      domain: "database",
      ruleCode: "firestore_open_access",
      resourceType: "firestore_rules",
      resourceId: "firestore.rules",
      description:
        "A Firestore allow statement evaluates unconditionally to 'if true', exposing documents without authentication.",
      remediation:
        "Replace 'if true' with explicit authentication and ownership predicates such as 'request.auth != null && request.auth.uid == userId'.",
      evidence: { target: "firestore", openWrite: includesWrite },
    });
  }

  if (/match\s+\/\{document=\*\*\}/.test(cleaned) && !/request\.auth\s*!=\s*null/.test(cleaned)) {
    findings.push({
      fingerprint: fingerprintRule(
        "firestore",
        "firestore_wildcard_unauthenticated",
        "{document=**}",
      ),
      title: "Recursive wildcard Firestore rule lacks authentication guard",
      severity: "critical",
      domain: "database",
      ruleCode: "firestore_wildcard_overexposure",
      resourceType: "firestore_rules",
      resourceId: "{document=**}",
      description:
        "A catch-all recursive wildcard match ({document=**}) does not require request.auth != null.",
      remediation:
        "Scope rules per collection path and enforce 'request.auth != null' on every mutable rule.",
      evidence: { target: "firestore", pattern: "{document=**}" },
    });
  }

  if (
    /request\.time\s*<\s*timestamp\.date\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\)/.test(
      cleaned,
    )
  ) {
    findings.push({
      fingerprint: fingerprintRule("firestore", "firestore_temp_timestamp_rule", "firestore.rules"),
      title: "Firestore test-mode timestamp bypass present",
      severity: "high",
      domain: "database",
      ruleCode: "firestore_test_mode_expiry",
      resourceType: "firestore_rules",
      resourceId: "firestore.rules",
      description:
        "A time-boxed development rule using request.time < timestamp.date(...) grants blanket access before expiry.",
      remediation:
        "Remove temporary test-mode date conditions and enforce per-collection user authorization.",
      evidence: { target: "firestore" },
    });
  }

  return findings;
}

export function analyzeRealtimeDatabaseRules(source: string): NormalizedSecurityFindingInput[] {
  const findings: NormalizedSecurityFindingInput[] = [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(source) as Record<string, unknown>;
  } catch {
    findings.push({
      fingerprint: fingerprintRule("realtime_database", "rtdb_invalid_json", "database.rules.json"),
      title: "Realtime Database rules contain invalid JSON",
      severity: "high",
      domain: "database",
      ruleCode: "rtdb_invalid_rules_json",
      resourceType: "realtime_database_rules",
      resourceId: "database.rules.json",
      description: "Active Realtime Database rules could not be parsed as valid JSON.",
      remediation: "Validate and redeploy well-formed Realtime Database rules JSON.",
      evidence: { target: "realtime_database" },
    });
    return findings;
  }

  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if ((key === ".read" || key === ".write") && (value === true || value === "true")) {
        const isWrite = key === ".write";
        findings.push({
          fingerprint: fingerprintRule(
            "realtime_database",
            isWrite ? "rtdb_public_write" : "rtdb_public_read",
            path || "/",
          ),
          title: isWrite
            ? `Realtime Database path ${path || "/"} allows unauthenticated public writes`
            : `Realtime Database path ${path || "/"} allows unauthenticated public reads`,
          severity: isWrite ? "critical" : "high",
          domain: "database",
          ruleCode: isWrite ? "rtdb_open_write" : "rtdb_open_read",
          resourceType: "realtime_database_rules",
          resourceId: path || "/",
          description: `The rule '${key}: true' permits anonymous clients to ${isWrite ? "overwrite" : "read"} ${path || "the entire tree"}.`,
          remediation: "Require 'auth != null' and scope reads/writes to 'auth.uid == $uid'.",
          evidence: { target: "realtime_database", path: path || "/", directive: key },
        });
      } else if (!key.startsWith(".")) {
        walk(value, `${path}/${key}`);
      }
    }
  };

  walk(parsed.rules ?? parsed, "");
  return findings;
}

export function analyzeStorageRules(source: string): NormalizedSecurityFindingInput[] {
  const cleaned = stripCelComments(source);
  const findings: NormalizedSecurityFindingInput[] = [];

  if (/\ballow\s+[^:;]*(?:read|write)[^:]*:\s*if\s+true\s*;/.test(cleaned)) {
    const includesWrite = /\ballow\s+[^:;]*write[^:]*:\s*if\s+true\s*;/.test(cleaned);
    findings.push({
      fingerprint: fingerprintRule("storage", "storage_open_rule", "storage.rules"),
      title: includesWrite
        ? "Firebase Storage rules permit unauthenticated uploads/writes"
        : "Firebase Storage rules permit unrestricted public reads",
      severity: includesWrite ? "critical" : "medium",
      domain: "storage",
      ruleCode: "storage_open_access",
      resourceType: "storage_rules",
      resourceId: "storage.rules",
      description:
        "A Cloud Storage security rule contains 'if true', disabling Firebase Authentication enforcement.",
      remediation:
        "Require 'request.auth != null' and validate request.resource.size and contentType on writes.",
      evidence: { target: "storage", openWrite: includesWrite },
    });
  }

  if (
    /\ballow\s+(?:read,\s*)?write\s*:/.test(cleaned) &&
    !/request\.resource\.size/.test(cleaned)
  ) {
    findings.push({
      fingerprint: fingerprintRule("storage", "storage_unbounded_upload", "storage.rules"),
      title: "Firebase Storage write rule does not enforce file size limits",
      severity: "low",
      domain: "storage",
      ruleCode: "storage_missing_size_guard",
      resourceType: "storage_rules",
      resourceId: "storage.rules",
      description:
        "Storage write rules do not constrain request.resource.size, allowing arbitrarily large object uploads.",
      remediation:
        "Add 'request.resource.size < 10 * 1024 * 1024' (or your app quota) to upload rules.",
      evidence: { target: "storage" },
    });
  }

  return findings;
}

export class FirebaseSecurityService implements SecurityProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private get projectSegment(): string {
    return encodeURIComponent(this.context.credentials.projectId);
  }

  async getSecurityCapabilities(): Promise<SecurityCapabilities> {
    return {
      databaseScan: true,
      storageScan: true,
      authScan: true,
      functionsScan: false,
      rlsInspect: false,
      rlsMutate: false,
      exposureMatrix: false,
      rulesManage: true,
    };
  }

  private async fetchReleaseSource(
    releaseSuffix: "cloud.firestore" | `firebase.storage/${string}`,
    target: SecurityRuleTarget,
  ): Promise<SecurityRuleDocument | undefined> {
    const token = await this.context.tokenManager.getAccessToken();
    const releaseName = `projects/${this.context.credentials.projectId}/releases/${releaseSuffix}`;
    const releaseRes = await this.context.client.request(
      `https://firebaserules.googleapis.com/v1/${releaseName}`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );
    if (releaseRes.status === 404) return undefined;
    if (releaseRes.status < 200 || releaseRes.status >= 300) {
      const errorText = releaseRes.text ? await releaseRes.text() : undefined;
      throw mapGoogleHttpError(releaseRes.status, `read Firebase ${target} release`, errorText);
    }

    const releaseBody = (await releaseRes.json()) as {
      readonly rulesetName?: string;
      readonly updateTime?: string;
    };
    if (!releaseBody.rulesetName) return undefined;

    const rulesetRes = await this.context.client.request(
      `https://firebaserules.googleapis.com/v1/${releaseBody.rulesetName}`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );
    if (rulesetRes.status < 200 || rulesetRes.status >= 300) {
      const errorText = rulesetRes.text ? await rulesetRes.text() : undefined;
      throw mapGoogleHttpError(rulesetRes.status, `read Firebase ${target} ruleset`, errorText);
    }
    const rulesetBody = (await rulesetRes.json()) as {
      readonly source?: { readonly files?: readonly { readonly content?: string }[] };
    };
    const content = rulesetBody.source?.files?.[0]?.content ?? "";
    return {
      target,
      source: content,
      releaseName,
      rulesetName: releaseBody.rulesetName,
      ...(releaseBody.updateTime ? { updatedAt: releaseBody.updateTime } : {}),
    };
  }

  async listSecurityRules(): Promise<readonly SecurityRuleDocument[]> {
    const results: SecurityRuleDocument[] = [];
    const firestoreDoc = await this.fetchReleaseSource("cloud.firestore", "firestore").catch(
      () => undefined,
    );
    if (firestoreDoc) results.push(firestoreDoc);

    const bucket =
      this.context.credentials.storageBucket ?? `${this.context.credentials.projectId}.appspot.com`;
    const storageDoc = await this.fetchReleaseSource(`firebase.storage/${bucket}`, "storage").catch(
      () => undefined,
    );
    if (storageDoc) results.push(storageDoc);

    if (this.context.credentials.databaseUrl) {
      try {
        const token = await this.context.tokenManager.getAccessToken();
        const rtdbRes = await this.context.client.request(
          `${this.context.credentials.databaseUrl}/.settings/rules.json`,
          { method: "GET", headers: { authorization: `Bearer ${token}` } },
        );
        if (rtdbRes.status >= 200 && rtdbRes.status < 300) {
          const text = rtdbRes.text
            ? await rtdbRes.text()
            : JSON.stringify(await rtdbRes.json(), null, 2);
          results.push({
            target: "realtime_database",
            source: text,
            releaseName: `${this.context.credentials.databaseUrl}/.settings/rules.json`,
          });
        }
      } catch {
        // Ignore when RTDB rules endpoint is unavailable
      }
    }

    return results;
  }

  private analyzeTarget(
    target: SecurityRuleTarget,
    source: string,
  ): NormalizedSecurityFindingInput[] {
    if (target === "firestore") return analyzeFirestoreRules(source);
    if (target === "realtime_database") return analyzeRealtimeDatabaseRules(source);
    return analyzeStorageRules(source);
  }

  async listFindings(): Promise<readonly NormalizedFinding[]> {
    const report = await this.runSecurityScan();
    return report.findings.map((finding) => ({
      id: finding.fingerprint,
      title: finding.title,
      severity: finding.severity === "informational" ? "low" : finding.severity,
      state: "open",
      description: `${finding.resourceType}:${finding.resourceId} — ${finding.description}`,
    }));
  }

  async runSecurityScan(): Promise<SecurityScanReport> {
    const capabilities = await this.getSecurityCapabilities();
    const rules = await this.listSecurityRules();
    const findings: NormalizedSecurityFindingInput[] = [];
    const degradedChecks: string[] = [];

    if (rules.length === 0) {
      degradedChecks.push(
        "No active Firebase security rulesets were readable with current permissions.",
      );
    }
    for (const ruleDoc of rules) {
      findings.push(...this.analyzeTarget(ruleDoc.target, ruleDoc.source));
    }

    return {
      provider: "firebase",
      status: degradedChecks.length > 0 && findings.length === 0 ? "partial" : "available",
      scannedAt: new Date().toISOString(),
      capabilities,
      findings,
      exposureMatrix: [],
      degradedChecks,
      degradedDomains: [],
    };
  }

  async previewRulesDeployment(input: {
    readonly target: SecurityRuleTarget;
    readonly source: string;
  }): Promise<SecurityRulePreviewResult> {
    const issues = validateSecurityRuleSyntax(input.target, input.source);
    const valid = !issues.some((issue) => issue.severity === "error");
    const findings = valid ? this.analyzeTarget(input.target, input.source) : [];
    const lineCount = input.source.trim().split(/\r?\n/).length;

    return {
      target: input.target,
      valid,
      issues,
      findings,
      diffSummary: `Prepared ${lineCount} line(s) for ${input.target} rules; ${findings.length} static rule finding(s) detected prior to release.`,
      requiresConfirmation: true,
    };
  }

  async deploySecurityRules(input: {
    readonly target: SecurityRuleTarget;
    readonly source: string;
  }): Promise<SecurityRuleDeployResult> {
    const preview = await this.previewRulesDeployment(input);
    if (!preview.valid) {
      throw new ProviderError(
        "invalid_configuration",
        preview.issues.map((issue) => issue.message).join(" "),
        { provider: "firebase", operation: `deploy ${input.target} security rules` },
      );
    }

    const token = await this.context.tokenManager.getAccessToken();
    if (input.target === "realtime_database") {
      if (!this.context.credentials.databaseUrl) {
        throw new ProviderError(
          "capability_unsupported",
          "Realtime Database URL is not configured for deploying RTDB rules.",
          { provider: "firebase", operation: "deploy realtime_database rules" },
        );
      }
      const rtdbRes = await this.context.client.request(
        `${this.context.credentials.databaseUrl}/.settings/rules.json`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: input.source,
        },
      );
      if (rtdbRes.status < 200 || rtdbRes.status >= 300) {
        const errorText = rtdbRes.text ? await rtdbRes.text() : undefined;
        throw mapGoogleHttpError(rtdbRes.status, "deploy Realtime Database rules", errorText);
      }
      return {
        applied: true,
        target: "realtime_database",
        releaseName: `${this.context.credentials.databaseUrl}/.settings/rules.json`,
        findings: preview.findings,
      };
    }

    const filename = input.target === "firestore" ? "firestore.rules" : "storage.rules";
    const createRes = await this.context.client.request(
      `https://firebaserules.googleapis.com/v1/projects/${this.projectSegment}/rulesets`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: {
            files: [{ name: filename, content: input.source }],
          },
        }),
      },
    );
    if (createRes.status < 200 || createRes.status >= 300) {
      const errorText = createRes.text ? await createRes.text() : undefined;
      throw mapGoogleHttpError(
        createRes.status,
        `create Firebase ${input.target} ruleset`,
        errorText,
      );
    }
    const ruleset = (await createRes.json()) as { readonly name?: string };
    const rulesetName = ruleset.name;

    const bucket =
      this.context.credentials.storageBucket ?? `${this.context.credentials.projectId}.appspot.com`;
    const releaseId =
      input.target === "firestore" ? "cloud.firestore" : `firebase.storage/${bucket}`;
    const releaseName = `projects/${this.context.credentials.projectId}/releases/${releaseId}`;

    const releaseRes = await this.context.client.request(
      `https://firebaserules.googleapis.com/v1/${releaseName}`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          release: {
            name: releaseName,
            rulesetName,
          },
        }),
      },
    );
    if (releaseRes.status < 200 || releaseRes.status >= 300) {
      const errorText = releaseRes.text ? await releaseRes.text() : undefined;
      throw mapGoogleHttpError(
        releaseRes.status,
        `release Firebase ${input.target} ruleset`,
        errorText,
      );
    }

    return {
      applied: true,
      target: input.target,
      releaseName,
      ...(rulesetName ? { rulesetName } : {}),
      findings: preview.findings,
    };
  }
}
