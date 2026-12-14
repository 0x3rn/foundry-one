"use client";

import { useEffect, useState, type FormEvent } from "react";
import type {
  DatabaseExposureEntry,
  RlsPolicyMutationInput,
  RlsPolicyPattern,
  RlsPolicyPreviewResult,
  SecurityCapabilities,
  SecurityDomain,
  SecurityFindingSeverity,
  SecurityFindingState,
  SecurityRuleDocument,
  SecurityRulePreviewResult,
  SecurityRuleTarget,
  SecurityScoreSummary,
  StoredSecurityFindingRecord,
} from "@foundry/providers-core";
import type { WorkspaceRole } from "@foundry/types";
import { fetchSecurityApi, SecurityApiError } from "@/lib/security-api";
import { filterSecurityFindings } from "@/lib/security-center";

interface SecurityScoreHistoryPoint {
  readonly capturedAt: string;
  readonly overallScore: number;
  readonly openFindings: number | null;
  readonly criticalCount: number | null;
  readonly highCount: number | null;
}

interface SecurityOverviewPayload {
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
    readonly provider: string;
    readonly actorRole: WorkspaceRole;
  };
  readonly capabilities: SecurityCapabilities;
  readonly score: SecurityScoreSummary;
  readonly findings: readonly StoredSecurityFindingRecord[];
  readonly history: readonly SecurityScoreHistoryPoint[];
  readonly exposureStatus: "available" | "unavailable";
  readonly exposureReason?: string;
  readonly exposureMatrix: readonly DatabaseExposureEntry[];
}

interface SecurityScanMutationResponse {
  readonly report: {
    readonly status: "available" | "partial" | "unavailable";
    readonly reason?: string;
    readonly scannedAt: string;
    readonly capabilities: SecurityCapabilities;
    readonly degradedChecks: readonly string[];
  };
  readonly exposureMatrix: readonly DatabaseExposureEntry[];
  readonly findings: readonly StoredSecurityFindingRecord[];
  readonly score: SecurityScoreSummary;
  readonly delta: {
    readonly newCount: number;
    readonly persistedCount: number;
    readonly resolvedCount: number;
    readonly reintroducedCount: number;
  };
  readonly history: readonly SecurityScoreHistoryPoint[];
}

interface SecurityFindingUpdateResponse {
  readonly finding: StoredSecurityFindingRecord;
  readonly findings: readonly StoredSecurityFindingRecord[];
  readonly score: SecurityScoreSummary;
  readonly history: readonly SecurityScoreHistoryPoint[];
}

interface SecurityRlsPrepareResponse {
  readonly preview: RlsPolicyPreviewResult;
  readonly challenge: {
    readonly action: string;
    readonly token: string;
    readonly expiresAt: string;
  };
}

interface SecurityRlsApplyResponse {
  readonly mutation: {
    readonly applied: boolean;
    readonly operation: RlsPolicyMutationInput["operation"];
    readonly schema: string;
    readonly table: string;
    readonly policyName?: string;
    readonly sql: string;
  };
  readonly rescan: {
    readonly status: "available" | "partial" | "unavailable";
    readonly reason?: string;
    readonly scannedAt: string;
    readonly degradedChecks: readonly string[];
  };
  readonly exposureMatrix: readonly DatabaseExposureEntry[];
  readonly findings: readonly StoredSecurityFindingRecord[];
  readonly score: SecurityScoreSummary;
  readonly delta: {
    readonly newCount: number;
    readonly persistedCount: number;
    readonly resolvedCount: number;
    readonly reintroducedCount: number;
  };
  readonly history: readonly SecurityScoreHistoryPoint[];
}

interface SecurityCenterProps {
  readonly projectId: string;
  readonly projectName: string;
}

type SecuritySurfaceTab = "findings" | "exposure" | "rls-builder" | "rules-editor";

function canManageSecurity(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

function formatUtcTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function severityToneClass(severity: SecurityFindingSeverity | "safe" | "low"): string {
  if (severity === "critical") return "is-danger";
  if (severity === "high" || severity === "medium") return "is-warn";
  if (severity === "safe") return "is-ok";
  return "is-muted";
}

function stateToneClass(state: SecurityFindingState): string {
  if (state === "resolved") return "is-ok";
  if (state === "acknowledged") return "is-warn";
  if (state === "ignored") return "is-muted";
  return "is-danger";
}

export function SecurityCenter({ projectId, projectName }: SecurityCenterProps) {
  const [activeTab, setActiveTab] = useState<SecuritySurfaceTab>("findings");
  const [overview, setOverview] = useState<SecurityOverviewPayload>();
  const [isLoading, setIsLoading] = useState(true);
  const [isScanning, setIsScanning] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [actionNotice, setActionNotice] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const [stateFilter, setStateFilter] = useState<SecurityFindingState | "all">("open");
  const [severityFilter, setSeverityFilter] = useState<SecurityFindingSeverity | "all">("all");
  const [domainFilter, setDomainFilter] = useState<SecurityDomain | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedFindingId, setExpandedFindingId] = useState<string>();

  // RLS policy builder state
  const [rlsSchema, setRlsSchema] = useState("public");
  const [rlsTable, setRlsTable] = useState("");
  const [rlsOperation, setRlsOperation] =
    useState<RlsPolicyMutationInput["operation"]>("create_policy");
  const [rlsPattern, setRlsPattern] = useState<RlsPolicyPattern>("owner_only");
  const [rlsPolicyName, setRlsPolicyName] = useState("owner_access_policy");
  const [rlsCommand, setRlsCommand] =
    useState<NonNullable<RlsPolicyMutationInput["command"]>>("ALL");
  const [rlsRoles, setRlsRoles] = useState("authenticated");
  const [rlsOwnerColumn, setRlsOwnerColumn] = useState("user_id");
  const [rlsTenantColumn, setRlsTenantColumn] = useState("tenant_id");
  const [rlsUsingExpr, setRlsUsingExpr] = useState("auth.uid() = user_id");
  const [rlsCheckExpr, setRlsCheckExpr] = useState("auth.uid() = user_id");
  const [rlsPreview, setRlsPreview] = useState<RlsPolicyPreviewResult>();
  const [pendingChallenge, setPendingChallenge] = useState<{
    readonly token: string;
    readonly expiresAt: string;
    readonly mutation: RlsPolicyMutationInput;
  }>();
  const [confirmTableInput, setConfirmTableInput] = useState("");
  // Firebase rules editor state
  const [rulesList, setRulesList] = useState<readonly SecurityRuleDocument[]>([]);
  const [selectedRuleTarget, setSelectedRuleTarget] = useState<SecurityRuleTarget>("firestore");
  const [rulesSource, setRulesSource] = useState(
    "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /users/{userId} {\n      allow read, write: if request.auth != null && request.auth.uid == userId;\n    }\n  }\n}\n",
  );
  const [rulesPreview, setRulesPreview] = useState<SecurityRulePreviewResult>();
  const [pendingRulesToken, setPendingRulesToken] = useState<string>();

  useEffect(() => {
    let active = true;
    fetchSecurityApi<SecurityOverviewPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/security?resource=overview`,
    )
      .then((response) => {
        if (!active) return;
        setOverview(response.data);
        setError(undefined);
        if (response.data.exposureMatrix.length > 0) {
          const first = response.data.exposureMatrix[0]!;
          setRlsSchema(first.schema);
          setRlsTable((prev) => prev || first.table);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(
          err instanceof SecurityApiError
            ? err.message
            : "Failed to load project security posture.",
        );
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId]);

  async function handleRunScan() {
    setIsScanning(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const response = await fetchSecurityApi<SecurityScanMutationResponse>(
        `/api/projects/${projectId}/security`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "run-scan" }),
        },
      );
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              capabilities: response.data.report.capabilities,
              score: response.data.score,
              findings: response.data.findings,
              history: response.data.history,
              exposureMatrix: response.data.exposureMatrix,
              exposureStatus:
                response.data.exposureMatrix.length > 0 ||
                response.data.report.capabilities.exposureMatrix
                  ? "available"
                  : prev.exposureStatus,
            }
          : prev,
      );
      const { newCount, resolvedCount, reintroducedCount } = response.data.delta;
      setActionNotice(
        `Scan completed (${response.data.report.status}): ${newCount} new, ${resolvedCount} resolved, ${reintroducedCount} reintroduced. Score: ${response.data.score.overallScore}/100 (${response.data.score.grade}).`,
      );
    } catch (err) {
      setActionError(err instanceof SecurityApiError ? err.message : "Security scan failed.");
    } finally {
      setIsScanning(false);
    }
  }

  async function handleUpdateFindingState(findingId: string, nextState: SecurityFindingState) {
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const response = await fetchSecurityApi<SecurityFindingUpdateResponse>(
        `/api/projects/${projectId}/security`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "update-finding-state",
            findingId,
            state: nextState,
          }),
        },
      );
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              findings: response.data.findings,
              score: response.data.score,
              history: response.data.history,
            }
          : prev,
      );
      setActionNotice(
        `Finding marked as ${nextState}. Updated score: ${response.data.score.overallScore}/100.`,
      );
    } catch (err) {
      setActionError(err instanceof SecurityApiError ? err.message : "Unable to update finding.");
    } finally {
      setIsBusy(false);
    }
  }

  function buildCurrentMutation(): RlsPolicyMutationInput {
    return {
      schema: rlsSchema.trim() || "public",
      table: rlsTable.trim(),
      operation: rlsOperation,
      ...(rlsOperation === "create_policy" || rlsOperation === "drop_policy"
        ? { policyName: rlsPolicyName.trim() }
        : {}),
      ...(rlsOperation === "create_policy"
        ? {
            pattern: rlsPattern,
            command: rlsCommand,
            roles: rlsRoles
              .split(",")
              .map((r) => r.trim())
              .filter(Boolean),
            ...(rlsPattern === "owner_only" ? { ownerColumn: rlsOwnerColumn.trim() } : {}),
            ...(rlsPattern === "tenant_scoped" ? { tenantColumn: rlsTenantColumn.trim() } : {}),
            ...(rlsPattern === "custom"
              ? {
                  usingExpression: rlsUsingExpr.trim(),
                  checkExpression: rlsCheckExpr.trim(),
                }
              : {}),
          }
        : {}),
    };
  }

  async function handlePreviewRls(event: FormEvent) {
    event.preventDefault();
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    setPendingChallenge(undefined);
    setConfirmTableInput("");
    try {
      const mutation = buildCurrentMutation();
      const response = await fetchSecurityApi<SecurityRlsPrepareResponse>(
        `/api/projects/${projectId}/security`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "prepare-rls-mutation",
            mutation,
          }),
        },
      );
      setRlsPreview(response.data.preview);
      setPendingChallenge({
        token: response.data.challenge.token,
        expiresAt: response.data.challenge.expiresAt,
        mutation,
      });
    } catch (err) {
      setActionError(
        err instanceof SecurityApiError ? err.message : "Failed to preview RLS policy SQL.",
      );
    } finally {
      setIsBusy(false);
    }
  }

  async function handleConfirmAndApplyRls() {
    if (!pendingChallenge) return;
    if (
      confirmTableInput.trim() !==
      `${pendingChallenge.mutation.schema}.${pendingChallenge.mutation.table}`
    ) {
      setActionError(
        `Type "${pendingChallenge.mutation.schema}.${pendingChallenge.mutation.table}" exactly to confirm this RLS change.`,
      );
      return;
    }

    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const response = await fetchSecurityApi<SecurityRlsApplyResponse>(
        `/api/projects/${projectId}/security`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "apply-rls-mutation",
            mutation: pendingChallenge.mutation,
            confirmationToken: pendingChallenge.token,
          }),
        },
      );
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              exposureMatrix: response.data.exposureMatrix,
              findings: response.data.findings,
              score: response.data.score,
              history: response.data.history,
            }
          : prev,
      );
      setPendingChallenge(undefined);
      setRlsPreview(undefined);
      setConfirmTableInput("");
      setActionNotice(
        `Applied ${response.data.mutation.operation} on ${response.data.mutation.schema}.${response.data.mutation.table} and re-scanned (${response.data.delta.resolvedCount} resolved, ${response.data.delta.newCount} new). Score: ${response.data.score.overallScore}/100.`,
      );
    } catch (err) {
      setActionError(err instanceof SecurityApiError ? err.message : "Failed to apply RLS change.");
    } finally {
      setIsBusy(false);
    }
  }

  async function loadFirebaseRules() {
    setIsBusy(true);
    setActionError(undefined);
    try {
      const response = await fetchSecurityApi<{ readonly rules: readonly SecurityRuleDocument[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/security?resource=rules`,
      );
      setRulesList(response.data.rules);
      const match =
        response.data.rules.find((rule) => rule.target === selectedRuleTarget) ??
        response.data.rules[0];
      if (match) {
        setSelectedRuleTarget(match.target);
        setRulesSource(match.source);
      }
      setActionNotice(`Loaded ${response.data.rules.length} active Firebase security ruleset(s).`);
    } catch (err) {
      setActionError(
        err instanceof SecurityApiError ? err.message : "Failed to load Firebase security rules.",
      );
    } finally {
      setIsBusy(false);
    }
  }

  async function handlePreviewRules(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const response = await fetchSecurityApi<{
        readonly preview: SecurityRulePreviewResult;
        readonly challenge?: { readonly token: string };
      }>(`/api/projects/${encodeURIComponent(projectId)}/security`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: canManageSecurity(overview?.project.actorRole)
            ? "prepare-rules-deploy"
            : "preview-rules-deploy",
          target: selectedRuleTarget,
          source: rulesSource,
        }),
      });
      setRulesPreview(response.data.preview);
      setPendingRulesToken(response.data.challenge?.token);
    } catch (err) {
      setActionError(
        err instanceof SecurityApiError ? err.message : "Failed to validate rules preview.",
      );
    } finally {
      setIsBusy(false);
    }
  }

  async function handleDeployRules() {
    if (!pendingRulesToken) return;
    setIsBusy(true);
    setActionError(undefined);
    try {
      const response = await fetchSecurityApi<{
        readonly findings: readonly StoredSecurityFindingRecord[];
        readonly score: SecurityScoreSummary;
        readonly history: readonly SecurityScoreHistoryPoint[];
      }>(`/api/projects/${encodeURIComponent(projectId)}/security`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "deploy-rules",
          target: selectedRuleTarget,
          source: rulesSource,
          confirmationToken: pendingRulesToken,
        }),
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              findings: response.data.findings,
              score: response.data.score,
              history: response.data.history,
            }
          : prev,
      );
      setPendingRulesToken(undefined);
      setRulesPreview(undefined);
      setActionNotice(
        `Deployed ${selectedRuleTarget} security rules and re-scanned. Score: ${response.data.score.overallScore}/100.`,
      );
    } catch (err) {
      setActionError(
        err instanceof SecurityApiError ? err.message : "Failed to deploy Firebase rules.",
      );
    } finally {
      setIsBusy(false);
    }
  }

  const findings = overview?.findings ?? [];
  const filteredFindings = filterSecurityFindings(findings, {
    state: stateFilter,
    severity: severityFilter,
    domain: domainFilter,
    search: searchQuery,
  });
  const canMutate = canManageSecurity(overview?.project.actorRole);

  if (isLoading) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-empty foundry-database-empty-inset">
          Loading Security Center for {projectName}...
        </div>
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="foundry-security-shell">
        <div className="foundry-database-alert is-error" role="alert">
          <strong>Security Center unavailable</strong>
          <span>{error ?? "Unable to load security posture."}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="foundry-security-shell">
      <div className="foundry-security-header">
        <div>
          <p className="foundry-card-eyebrow">Security Center · {overview.project.provider}</p>
          <h3>{projectName} security posture</h3>
          <p className="foundry-security-subtitle">
            Findings are derived from real catalog, RLS, storage, and auth checks with persisted
            history.
          </p>
        </div>
        <div className="foundry-security-header-actions">
          <button
            className="foundry-button foundry-button-primary"
            type="button"
            disabled={isScanning || isBusy}
            onClick={() => void handleRunScan()}
          >
            {isScanning ? "Scanning..." : "Run security scan"}
          </button>
        </div>
      </div>

      {actionNotice ? (
        <div className="foundry-database-alert is-success" role="status">
          <span>{actionNotice}</span>
        </div>
      ) : null}

      {actionError ? (
        <div className="foundry-database-alert is-error" role="alert">
          <span>{actionError}</span>
        </div>
      ) : null}

      <div className="foundry-security-score-grid">
        <div className="foundry-security-overall-card">
          <span>Overall security score</span>
          <div className="foundry-security-score-value">
            <strong>{overview.score.overallScore}</strong>
            <small>/ 100 · Grade {overview.score.grade}</small>
          </div>
          <p>
            {overview.score.openTotal} open · {overview.score.acknowledgedTotal} acknowledged ·{" "}
            {overview.score.resolvedTotal} resolved
            {overview.score.reintroducedTotal > 0
              ? ` · ${overview.score.reintroducedTotal} reintroduced`
              : ""}
          </p>
        </div>

        {overview.score.components.map((component) => (
          <div className="foundry-security-component-card" key={component.domain}>
            <span>{component.domain}</span>
            <strong>{component.score}/100</strong>
            <small>
              {component.openFindings} active · {component.criticalCount} crit /{" "}
              {component.highCount} high
            </small>
          </div>
        ))}
      </div>

      {overview.history.length > 0 ? (
        <div className="foundry-security-history-strip" aria-label="Score history">
          <span>Recent score history:</span>
          {overview.history.slice(0, 6).map((point) => (
            <span className="foundry-security-history-pill" key={point.capturedAt}>
              {point.overallScore}/100 · {formatUtcTimestamp(point.capturedAt)}
            </span>
          ))}
        </div>
      ) : null}

      <div className="foundry-project-surface-tabs" role="tablist" aria-label="Security views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "findings"}
          className={activeTab === "findings" ? "is-active" : ""}
          onClick={() => setActiveTab("findings")}
        >
          Findings ({findings.length})
        </button>
        {overview.capabilities.rulesManage || overview.project.provider === "firebase" ? (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "rules-editor"}
            className={activeTab === "rules-editor" ? "is-active" : ""}
            onClick={() => setActiveTab("rules-editor")}
          >
            Rules Editor &amp; Deploy
          </button>
        ) : (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "exposure"}
              className={activeTab === "exposure" ? "is-active" : ""}
              onClick={() => setActiveTab("exposure")}
            >
              Exposure &amp; RLS Matrix ({overview.exposureMatrix.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "rls-builder"}
              className={activeTab === "rls-builder" ? "is-active" : ""}
              onClick={() => setActiveTab("rls-builder")}
            >
              RLS Policy Builder
            </button>
          </>
        )}
      </div>

      {activeTab === "findings" ? (
        <div className="foundry-security-findings-panel">
          <div className="foundry-security-filters">
            <input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search resource, rule, or title..."
              aria-label="Search security findings"
            />
            <select
              aria-label="Filter by state"
              value={stateFilter}
              onChange={(event) =>
                setStateFilter(event.target.value as SecurityFindingState | "all")
              }
            >
              <option value="all">All states</option>
              <option value="open">Open</option>
              <option value="acknowledged">Acknowledged</option>
              <option value="resolved">Resolved</option>
              <option value="ignored">Ignored</option>
            </select>
            <select
              aria-label="Filter by severity"
              value={severityFilter}
              onChange={(event) =>
                setSeverityFilter(event.target.value as SecurityFindingSeverity | "all")
              }
            >
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
              <option value="informational">Informational</option>
            </select>
            <select
              aria-label="Filter by domain"
              value={domainFilter}
              onChange={(event) => setDomainFilter(event.target.value as SecurityDomain | "all")}
            >
              <option value="all">All domains</option>
              <option value="database">Database</option>
              <option value="storage">Storage</option>
              <option value="authentication">Authentication</option>
              <option value="functions">Functions</option>
            </select>
          </div>

          {filteredFindings.length === 0 ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              No findings match the current filter. Run a security scan to refresh checks against
              live provider configuration.
            </div>
          ) : (
            <div className="foundry-security-findings-list">
              {filteredFindings.map((finding) => {
                const isExpanded = expandedFindingId === finding.id;
                return (
                  <article className="foundry-security-finding-card" key={finding.id}>
                    <div className="foundry-security-finding-top">
                      <div className="foundry-security-finding-badges">
                        <span
                          className={`foundry-auth-badge ${severityToneClass(finding.severity)}`}
                        >
                          {finding.severity}
                        </span>
                        <span className={`foundry-auth-badge ${stateToneClass(finding.state)}`}>
                          {finding.state}
                        </span>
                        <span className="foundry-auth-badge is-muted">{finding.domain}</span>
                        {finding.reintroduced ? (
                          <span className="foundry-auth-badge is-danger">reintroduced</span>
                        ) : null}
                      </div>
                      <div className="foundry-security-finding-actions">
                        <button
                          type="button"
                          className="foundry-text-button"
                          onClick={() => setExpandedFindingId(isExpanded ? undefined : finding.id)}
                        >
                          {isExpanded ? "Hide details" : "Inspect evidence"}
                        </button>
                        {canMutate ? (
                          <>
                            {finding.state !== "acknowledged" && finding.state !== "resolved" ? (
                              <button
                                type="button"
                                className="foundry-text-button"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleUpdateFindingState(finding.id, "acknowledged")
                                }
                              >
                                Acknowledge
                              </button>
                            ) : null}
                            {finding.state !== "ignored" && finding.state !== "resolved" ? (
                              <button
                                type="button"
                                className="foundry-text-button"
                                disabled={isBusy}
                                onClick={() => void handleUpdateFindingState(finding.id, "ignored")}
                              >
                                Ignore
                              </button>
                            ) : null}
                            {finding.state !== "open" ? (
                              <button
                                type="button"
                                className="foundry-text-button"
                                disabled={isBusy}
                                onClick={() => void handleUpdateFindingState(finding.id, "open")}
                              >
                                Reopen
                              </button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    </div>
                    <h4>{finding.title}</h4>
                    <p className="foundry-security-finding-meta">
                      Resource: <code>{finding.resourceId ?? finding.resourceType}</code> · Rule:{" "}
                      <code>{finding.ruleCode}</code> · First seen:{" "}
                      {formatUtcTimestamp(finding.firstSeenAt)} · Last seen:{" "}
                      {formatUtcTimestamp(finding.lastSeenAt)}
                    </p>
                    {finding.description ? <p>{finding.description}</p> : null}
                    {finding.remediation ? (
                      <p className="foundry-security-remediation">
                        <strong>Remediation:</strong> {finding.remediation}
                      </p>
                    ) : null}
                    {isExpanded ? (
                      <pre className="foundry-storage-text-preview">
                        {JSON.stringify(finding.evidence, null, 2)}
                      </pre>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {activeTab === "exposure" ? (
        <div className="foundry-security-matrix-panel">
          {overview.exposureStatus !== "available" ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              {overview.exposureReason ??
                "Database exposure matrix is unavailable without a PostgreSQL connection."}
            </div>
          ) : overview.exposureMatrix.length === 0 ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              No user tables discovered in inspected schemas.
            </div>
          ) : (
            <div className="foundry-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Table</th>
                    <th>API exposed</th>
                    <th>RLS</th>
                    <th>Anon access</th>
                    <th>Auth access</th>
                    <th>Sensitive columns</th>
                    <th>Policies</th>
                    <th>Risk</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.exposureMatrix.map((row) => (
                    <tr key={`${row.schema}.${row.table}`}>
                      <td>
                        <code>
                          {row.schema}.{row.table}
                        </code>
                      </td>
                      <td>{row.apiExposed ? "YES" : "No"}</td>
                      <td>
                        <span
                          className={`foundry-auth-badge ${row.rlsEnabled ? "is-ok" : "is-danger"}`}
                        >
                          {row.rlsEnabled ? (row.rlsForced ? "FORCED" : "ENABLED") : "DISABLED"}
                        </span>
                      </td>
                      <td>
                        {[row.anonReadable ? "R" : null, row.anonWritable ? "W" : null]
                          .filter(Boolean)
                          .join("/") || "None"}
                      </td>
                      <td>
                        {[
                          row.authenticatedReadable ? "R" : null,
                          row.authenticatedWritable ? "W" : null,
                        ]
                          .filter(Boolean)
                          .join("/") || "None"}
                      </td>
                      <td>
                        {row.sensitiveColumns.length > 0 ? row.sensitiveColumns.join(", ") : "—"}
                      </td>
                      <td>{row.policyCount}</td>
                      <td>
                        <span className={`foundry-auth-badge ${severityToneClass(row.riskLevel)}`}>
                          {row.riskLevel}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="foundry-text-button"
                          onClick={() => {
                            setRlsSchema(row.schema);
                            setRlsTable(row.table);
                            setRlsOperation(row.rlsEnabled ? "create_policy" : "enable_rls");
                            setPendingChallenge(undefined);
                            setRlsPreview(undefined);
                            setActiveTab("rls-builder");
                          }}
                        >
                          Configure RLS →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {activeTab === "rules-editor" ? (
        <div className="foundry-security-builder-panel">
          <div className="foundry-heading-actions">
            <button
              type="button"
              className="foundry-button foundry-button-secondary"
              disabled={isBusy}
              onClick={() => void loadFirebaseRules()}
            >
              Load active rulesets
            </button>
          </div>
          <form className="foundry-security-builder-form" onSubmit={handlePreviewRules}>
            <label>
              Rules target
              <select
                value={selectedRuleTarget}
                onChange={(event) => {
                  const nextTarget = event.target.value as SecurityRuleTarget;
                  setSelectedRuleTarget(nextTarget);
                  const found = rulesList.find((item) => item.target === nextTarget);
                  if (found) setRulesSource(found.source);
                  setRulesPreview(undefined);
                  setPendingRulesToken(undefined);
                }}
              >
                <option value="firestore">Cloud Firestore Rules</option>
                <option value="realtime_database">Realtime Database Rules (JSON)</option>
                <option value="storage">Cloud Storage Rules</option>
              </select>
            </label>
            <label>
              Rules source
              <textarea
                rows={12}
                value={rulesSource}
                onChange={(event) => {
                  setRulesSource(event.target.value);
                  setPendingRulesToken(undefined);
                }}
                spellCheck={false}
                required
              />
            </label>
            <button
              type="submit"
              className="foundry-button foundry-button-primary"
              disabled={isBusy}
            >
              Validate &amp; preview findings
            </button>
          </form>
          {rulesPreview ? (
            <div className="foundry-security-builder-panel">
              <p>
                <strong>{rulesPreview.diffSummary}</strong>
              </p>
              {rulesPreview.issues.map((issue, idx) => (
                <p
                  key={`${issue.message}-${idx}`}
                  className={issue.severity === "error" ? "foundry-form-error" : ""}
                >
                  [{issue.severity}] {issue.message}
                </p>
              ))}
              {rulesPreview.valid && pendingRulesToken && canMutate ? (
                <button
                  type="button"
                  className="foundry-button foundry-button-primary"
                  disabled={isBusy}
                  onClick={() => void handleDeployRules()}
                >
                  Confirm &amp; deploy {rulesPreview.target} rules
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTab === "rls-builder" ? (
        <div className="foundry-security-builder-panel">
          {!overview.capabilities.rlsMutate ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              RLS policy mutations require a connected PostgreSQL database URL on this project.
            </div>
          ) : !canMutate ? (
            <div className="foundry-database-empty foundry-database-empty-inset">
              Your role ({overview.project.actorRole}) has read-only security access. Workspace
              owners and admins can preview and apply RLS policy changes.
            </div>
          ) : (
            <form className="foundry-security-builder-form" onSubmit={handlePreviewRls}>
              <div className="foundry-security-builder-grid">
                <label>
                  Schema
                  <input
                    value={rlsSchema}
                    onChange={(event) => setRlsSchema(event.target.value)}
                    required
                  />
                </label>
                <label>
                  Table
                  <input
                    value={rlsTable}
                    onChange={(event) => setRlsTable(event.target.value)}
                    placeholder="orders"
                    required
                  />
                </label>
                <label>
                  Operation
                  <select
                    value={rlsOperation}
                    onChange={(event) =>
                      setRlsOperation(event.target.value as RlsPolicyMutationInput["operation"])
                    }
                  >
                    <option value="enable_rls">Enable RLS</option>
                    <option value="create_policy">Create Policy</option>
                    <option value="drop_policy">Drop Policy</option>
                    <option value="disable_rls">Disable RLS</option>
                  </select>
                </label>
              </div>

              {rlsOperation === "create_policy" || rlsOperation === "drop_policy" ? (
                <div className="foundry-security-builder-grid">
                  <label>
                    Policy name
                    <input
                      value={rlsPolicyName}
                      onChange={(event) => setRlsPolicyName(event.target.value)}
                      required
                    />
                  </label>
                  {rlsOperation === "create_policy" ? (
                    <>
                      <label>
                        Pattern
                        <select
                          value={rlsPattern}
                          onChange={(event) =>
                            setRlsPattern(event.target.value as RlsPolicyPattern)
                          }
                        >
                          <option value="owner_only">Owner-only (auth.uid())</option>
                          <option value="tenant_scoped">Tenant-scoped (JWT claim)</option>
                          <option value="authenticated_read">Authenticated read-only</option>
                          <option value="authenticated_crud">Authenticated full access</option>
                          <option value="public_read_only">Public read-only</option>
                          <option value="custom">Custom SQL predicate</option>
                        </select>
                      </label>
                      <label>
                        Command
                        <select
                          value={rlsCommand}
                          onChange={(event) =>
                            setRlsCommand(
                              event.target.value as NonNullable<RlsPolicyMutationInput["command"]>,
                            )
                          }
                        >
                          <option value="ALL">ALL</option>
                          <option value="SELECT">SELECT</option>
                          <option value="INSERT">INSERT</option>
                          <option value="UPDATE">UPDATE</option>
                          <option value="DELETE">DELETE</option>
                        </select>
                      </label>
                      <label>
                        Target roles
                        <input
                          value={rlsRoles}
                          onChange={(event) => setRlsRoles(event.target.value)}
                          placeholder="authenticated"
                        />
                      </label>
                    </>
                  ) : null}
                </div>
              ) : null}

              {rlsOperation === "create_policy" && rlsPattern === "owner_only" ? (
                <label className="foundry-security-inline-field">
                  Owner column
                  <input
                    value={rlsOwnerColumn}
                    onChange={(event) => setRlsOwnerColumn(event.target.value)}
                    placeholder="user_id"
                  />
                </label>
              ) : null}

              {rlsOperation === "create_policy" && rlsPattern === "tenant_scoped" ? (
                <label className="foundry-security-inline-field">
                  Tenant column
                  <input
                    value={rlsTenantColumn}
                    onChange={(event) => setRlsTenantColumn(event.target.value)}
                    placeholder="tenant_id"
                  />
                </label>
              ) : null}

              {rlsOperation === "create_policy" && rlsPattern === "custom" ? (
                <div className="foundry-security-builder-grid">
                  <label>
                    USING expression
                    <input
                      value={rlsUsingExpr}
                      onChange={(event) => setRlsUsingExpr(event.target.value)}
                    />
                  </label>
                  <label>
                    WITH CHECK expression
                    <input
                      value={rlsCheckExpr}
                      onChange={(event) => setRlsCheckExpr(event.target.value)}
                    />
                  </label>
                </div>
              ) : null}

              <div className="foundry-security-builder-actions">
                <button
                  className="foundry-button foundry-button-secondary"
                  type="submit"
                  disabled={isBusy || !rlsTable.trim()}
                >
                  Preview SQL &amp; prepare confirmation
                </button>
              </div>
            </form>
          )}

          {rlsPreview && pendingChallenge ? (
            <div className="foundry-storage-danger-box">
              <div className="foundry-security-preview-head">
                <strong>{rlsPreview.summary}</strong>
                <span className={`foundry-auth-badge ${severityToneClass(rlsPreview.riskLevel)}`}>
                  risk: {rlsPreview.riskLevel}
                </span>
              </div>
              <pre className="foundry-storage-text-preview">{rlsPreview.sql}</pre>
              <div className="foundry-storage-confirm-row">
                <input
                  value={confirmTableInput}
                  onChange={(event) => setConfirmTableInput(event.target.value)}
                  placeholder={`Type ${pendingChallenge.mutation.schema}.${pendingChallenge.mutation.table} to confirm`}
                  aria-label="Confirm target table"
                />
                <button
                  type="button"
                  className="foundry-button foundry-button-primary"
                  disabled={isBusy}
                  onClick={() => void handleConfirmAndApplyRls()}
                >
                  {isBusy ? "Applying & re-scanning..." : "Confirm, apply & re-scan"}
                </button>
                <button
                  type="button"
                  className="foundry-button foundry-button-secondary"
                  onClick={() => {
                    setPendingChallenge(undefined);
                    setRlsPreview(undefined);
                    setConfirmTableInput("");
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
