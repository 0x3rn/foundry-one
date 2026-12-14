import { createHash } from "node:crypto";
import { redactLogMessage, redactSensitiveMetadata } from "@foundry/observability";
import { classifySql, type SqlClassification } from "@foundry/security";
import type { ProviderName } from "@foundry/types";

export const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export interface WorkersAiBindingLike {
  run(
    model: string,
    inputs: Readonly<Record<string, unknown>>,
    options?: { readonly gateway?: { readonly id: string } },
  ): Promise<unknown>;
}

export type AiDiagnosticMode = "sql" | "security" | "logs" | "performance" | "global_health";

export interface AiDiagnosticProposal {
  readonly id: string;
  readonly title: string;
  readonly kind: "sql" | "remediation" | "index" | "investigation";
  readonly content: string;
  readonly rationale: string;
  readonly sqlClassification?: SqlClassification;
  readonly requiresReview: true;
  readonly autoExecuted: false;
}

export interface AiDiagnosticCitation {
  readonly sourceType: "table" | "finding" | "error_group" | "metric" | "project";
  readonly sourceId: string;
  readonly label: string;
}

export interface AiDiagnosticContext {
  readonly mode: AiDiagnosticMode;
  readonly question: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly provider?: ProviderName | "unassigned";
  readonly tables?: readonly {
    readonly schema: string;
    readonly name: string;
    readonly columns?: readonly string[];
  }[];
  readonly findings?: readonly {
    readonly id: string;
    readonly ruleCode: string;
    readonly severity: string;
    readonly state: string;
    readonly title: string;
    readonly resourceId?: string;
  }[];
  readonly securityScore?: number | null;
  readonly errorGroups?: readonly {
    readonly signature: string;
    readonly service: string;
    readonly occurrences: number;
    readonly sampleMessage: string;
  }[];
  readonly slowQueries?: readonly {
    readonly queryPreview: string;
    readonly meanTimeMs: number;
    readonly calls: number;
  }[];
  readonly metrics?: Readonly<Record<string, number | null>>;
  readonly workspaceProjects?: readonly {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
    readonly provider: string;
    readonly connectionStatus: string;
    readonly securityScore: number | null;
    readonly openFindings: number;
    readonly criticalFindings: number;
  }[];
}

export interface AiDiagnosticResult {
  readonly mode: AiDiagnosticMode;
  readonly summary: string;
  readonly keyObservations: readonly string[];
  readonly proposals: readonly AiDiagnosticProposal[];
  readonly citations: readonly AiDiagnosticCitation[];
  readonly proposalOnly: true;
  readonly autoExecuted: false;
  readonly traceability: {
    readonly model: string;
    readonly provider: string;
    readonly promptVersion: string;
    readonly toolVersion: string;
    readonly inputDigest: string;
    readonly redactedCount: number;
    readonly generatedAt: string;
  };
}

export class AiDiagnosticSafetyError extends Error {
  readonly code = "AI_SECRET_LEAK_BLOCKED" as const;

  constructor(message: string) {
    super(message);
    this.name = "AiDiagnosticSafetyError";
  }
}

const PROMPT_VERSION = "foundry-diag-v1.0";
const TOOL_VERSION = "read-only-analyzer-v1";
const PEM_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const LEAK_DETECTION_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/,
  /\bpostgres(?:ql)?:\/\/[^:\s/]+:(?!\[REDACTED\])[^@\s]+@/i,
  /\b(sbp_[A-Za-z0-9]{12,}|sb_secret_[A-Za-z0-9_-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/,
];

function scrubString(value: string): { readonly value: string; readonly count: number } {
  let count = 0;
  let output = value.replace(PEM_BLOCK_REGEX, () => {
    count += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });
  const redacted = redactLogMessage(output);
  output = redacted.message;
  count += redacted.redactedCount;
  return { value: output, count };
}

export function scrubDiagnosticValue(value: unknown): {
  readonly value: unknown;
  readonly redactedCount: number;
} {
  if (typeof value === "string") {
    const scrubbed = scrubString(value);
    return { value: scrubbed.value, redactedCount: scrubbed.count };
  }
  if (Array.isArray(value)) {
    let redactedCount = 0;
    const mapped = value.map((item) => {
      const next = scrubDiagnosticValue(item);
      redactedCount += next.redactedCount;
      return next.value;
    });
    return { value: mapped, redactedCount };
  }
  if (value && typeof value === "object") {
    const keySanitized = redactSensitiveMetadata(value as Readonly<Record<string, unknown>>);
    let redactedCount = 0;
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(keySanitized)) {
      if (v === "[REDACTED]") {
        redactedCount += 1;
        result[k] = v;
      } else {
        const next = scrubDiagnosticValue(v);
        redactedCount += next.redactedCount;
        result[k] = next.value;
      }
    }
    return { value: result, redactedCount };
  }
  return { value, redactedCount: 0 };
}

export function assertPromptScrubbed(promptText: string): void {
  for (const pattern of LEAK_DETECTION_PATTERNS) {
    if (pattern.test(promptText)) {
      throw new AiDiagnosticSafetyError(
        "Outbound AI prompt blocked because sensitive credential material remained after scrubbing.",
      );
    }
  }
}

export interface AiLlmFetchLike {
  (
    url: string,
    init: {
      readonly method: "POST";
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    },
  ): Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;
}

function buildSqlProposalFromContext(context: AiDiagnosticContext): {
  readonly summary: string;
  readonly observations: readonly string[];
  readonly proposals: readonly AiDiagnosticProposal[];
  readonly citations: readonly AiDiagnosticCitation[];
} {
  const lowerQ = context.question.toLowerCase();
  const tables = context.tables ?? [];
  const preferredTable = tables.find((t) => lowerQ.includes(t.name.toLowerCase())) ?? tables[0];

  if (context.provider === "firebase") {
    return {
      summary:
        "This project uses Firebase (Firestore / Realtime Database) rather than PostgreSQL SQL. Prepared a read-only Firestore structured query guideline instead of raw SQL.",
      observations: [
        "Firebase connections disable SQL execution intentionally.",
        "Use Firestore collection filter queries or Realtime Database shallow node reads.",
      ],
      proposals: [],
      citations: [
        {
          sourceType: "project",
          sourceId: context.projectId ?? "firebase",
          label: `${context.projectName ?? "Project"} (firebase)`,
        },
      ],
    };
  }

  const targetRef = preferredTable
    ? `"${preferredTable.schema}"."${preferredTable.name}"`
    : `"public"."records"`;
  const selectCols =
    preferredTable?.columns && preferredTable.columns.length > 0
      ? preferredTable.columns
          .slice(0, 5)
          .map((c) => `"${c}"`)
          .join(", ")
      : "*";

  const generatedSql = lowerQ.includes("drop")
    ? `DROP TABLE IF EXISTS ${targetRef};`
    : lowerQ.includes("delete") || lowerQ.includes("remove")
      ? `DELETE FROM ${targetRef} WHERE id = 'replace-with-target-id';`
      : lowerQ.includes("count")
        ? `SELECT COUNT(*) AS total_rows FROM ${targetRef};`
        : `SELECT ${selectCols} FROM ${targetRef} ORDER BY 1 DESC LIMIT 50;`;

  const classification = classifySql(generatedSql);

  return {
    summary: preferredTable
      ? `Drafted a reviewable SQL proposal against ${targetRef} using captured schema metadata (${classification.kind} query).`
      : "No captured schema tables found yet; drafted a placeholder SELECT query. Review before running in SQL Studio.",
    observations: [
      `Classified SQL risk: ${classification.kind} (${classification.statementCount} statement).`,
      classification.requiresConfirmation
        ? "Destructive or critical SQL requires explicit confirmation token and manual review."
        : classification.kind === "mutation"
          ? "Scoped mutation SQL generated as proposal only; verify predicate before running."
          : "Read-only bounded LIMIT query generated; never auto-executed.",
    ],
    proposals: [
      {
        id: "sql-proposal-1",
        title: preferredTable ? `Query ${targetRef}` : "Draft bounded SQL query",
        kind: "sql",
        content: generatedSql,
        rationale: preferredTable
          ? `Grounded in schema table ${targetRef} with columns: ${(preferredTable.columns ?? []).slice(0, 5).join(", ") || "wildcard"}.`
          : "Generated with conservative LIMIT 50 safety bound.",
        sqlClassification: classification,
        requiresReview: true,
        autoExecuted: false,
      },
    ],
    citations: preferredTable
      ? [
          {
            sourceType: "table",
            sourceId: `${preferredTable.schema}.${preferredTable.name}`,
            label: `${preferredTable.schema}.${preferredTable.name}`,
          },
        ]
      : [],
  };
}

function buildHeuristicDiagnosis(context: AiDiagnosticContext): {
  readonly summary: string;
  readonly observations: readonly string[];
  readonly proposals: readonly AiDiagnosticProposal[];
  readonly citations: readonly AiDiagnosticCitation[];
} {
  if (context.mode === "sql") {
    return buildSqlProposalFromContext(context);
  }

  if (context.mode === "security") {
    const findings = context.findings ?? [];
    const critical = findings.filter((f) => f.severity === "critical" || f.severity === "high");
    return {
      summary:
        findings.length === 0
          ? `No open security findings recorded${context.securityScore !== undefined && context.securityScore !== null ? ` (current score ${context.securityScore}/100)` : ""}.`
          : `Detected ${findings.length} security finding(s) (${critical.length} critical/high)${context.securityScore !== undefined && context.securityScore !== null ? ` contributing to score ${context.securityScore}/100` : ""}.`,
      observations: findings
        .slice(0, 5)
        .map((f) => `[${f.severity.toUpperCase()}] ${f.title} (${f.ruleCode})`),
      proposals: critical.slice(0, 3).map((f, index) => ({
        id: `sec-prop-${index + 1}`,
        title: `Remediate ${f.ruleCode} on ${f.resourceId ?? "target resource"}`,
        kind: "remediation",
        content: `Review and apply RLS/security rules update in Security Center for ${f.title}.`,
        rationale: `High/critical finding reduces security score and exposes ${f.resourceId ?? "data surface"}.`,
        requiresReview: true,
        autoExecuted: false,
      })),
      citations: findings.slice(0, 5).map((f) => ({
        sourceType: "finding",
        sourceId: f.id,
        label: `${f.ruleCode} (${f.severity})`,
      })),
    };
  }

  if (context.mode === "logs") {
    const groups = context.errorGroups ?? [];
    return {
      summary:
        groups.length === 0
          ? "No recurring error groups were present in the supplied telemetry window."
          : `Top recurring error cluster spans ${groups.length} distinct sanitized signature(s); highest volume is "${groups[0]?.service}" (${groups[0]?.occurrences} occurrences).`,
      observations: groups
        .slice(0, 5)
        .map((g) => `[${g.service}] ${g.occurrences}x — ${g.sampleMessage}`),
      proposals: groups.slice(0, 2).map((g, idx) => ({
        id: `log-prop-${idx + 1}`,
        title: `Investigate ${g.service} signature ${g.signature.slice(0, 12)}`,
        kind: "investigation",
        content: `Inspect recent ${g.service} logs filtered by signature ${g.signature} and correlate recent deployments.`,
        rationale: `${g.occurrences} occurrences recorded under normalized signature.`,
        requiresReview: true,
        autoExecuted: false,
      })),
      citations: groups.slice(0, 5).map((g) => ({
        sourceType: "error_group",
        sourceId: g.signature,
        label: `${g.service}: ${g.occurrences}x`,
      })),
    };
  }

  if (context.mode === "performance") {
    const slow = context.slowQueries ?? [];
    const metrics = context.metrics ?? {};
    const metricEntries = Object.entries(metrics).filter(([, val]) => val !== null);
    const observations = [
      ...slow
        .slice(0, 3)
        .map((q) => `Slow query (${q.meanTimeMs}ms avg, ${q.calls} calls): ${q.queryPreview}`),
      ...metricEntries.slice(0, 5).map(([k, v]) => `Metric ${k} = ${v}`),
    ];
    const proposals: AiDiagnosticProposal[] = [];
    if (slow.length > 0) {
      const candidateSql = `EXPLAIN ANALYZE ${slow[0]!.queryPreview.replace(/;+$/, "")};`;
      proposals.push({
        id: "perf-prop-1",
        title: "Inspect query plan for top slow query",
        kind: "index",
        content: candidateSql,
        rationale: `Top slow query averages ${slow[0]!.meanTimeMs}ms across ${slow[0]!.calls} executions.`,
        sqlClassification: classifySql(candidateSql),
        requiresReview: true,
        autoExecuted: false,
      });
    }
    return {
      summary:
        observations.length === 0
          ? "Performance telemetry is insufficient in the current window to pinpoint bottlenecks."
          : `Analyzed ${slow.length} slow queries and ${metricEntries.length} performance metric signals.`,
      observations,
      proposals,
      citations: [
        ...slow.slice(0, 3).map((q, idx) => ({
          sourceType: "metric" as const,
          sourceId: `slow_query_${idx}`,
          label: `${q.meanTimeMs}ms avg (${q.calls} calls)`,
        })),
        ...metricEntries.slice(0, 5).map(([k, v]) => ({
          sourceType: "metric" as const,
          sourceId: k,
          label: `${k}: ${v}`,
        })),
      ],
    };
  }

  // global_health mode
  const projects = context.workspaceProjects ?? [];
  const attention = projects.filter(
    (p) =>
      p.connectionStatus !== "healthy" ||
      p.criticalFindings > 0 ||
      (p.securityScore !== null && p.securityScore < 75),
  );
  return {
    summary:
      attention.length === 0
        ? `All ${projects.length} workspace project(s) appear healthy with no critical security blockers.`
        : `${attention.length} of ${projects.length} project(s) need operator attention based on connection health and security posture.`,
    observations: (attention.length > 0 ? attention : projects)
      .slice(0, 6)
      .map(
        (p) =>
          `${p.name} (${p.environment} · ${p.provider}): status=${p.connectionStatus}, critical=${p.criticalFindings}, score=${p.securityScore ?? "unavailable"}`,
      ),
    proposals: attention.slice(0, 3).map((p, idx) => ({
      id: `global-prop-${idx + 1}`,
      title: `Inspect ${p.name} (${p.environment})`,
      kind: "investigation",
      content:
        p.connectionStatus !== "healthy"
          ? `Check ${p.provider} credentials/health probe for ${p.name}.`
          : `Open Security Center on ${p.name} to resolve ${p.criticalFindings} critical / ${p.openFindings} open finding(s).`,
      rationale: `Connection state=${p.connectionStatus}, score=${p.securityScore ?? "unavailable"}.`,
      requiresReview: true,
      autoExecuted: false,
    })),
    citations: (attention.length > 0 ? attention : projects).slice(0, 6).map((p) => ({
      sourceType: "project",
      sourceId: p.id,
      label: `${p.name} (${p.environment})`,
    })),
  };
}

export async function runAiDiagnostic(
  context: AiDiagnosticContext,
  options: {
    readonly llmConfig?: {
      readonly apiUrl?: string;
      readonly apiKey?: string;
      readonly model?: string;
    };
    readonly workersAi?: WorkersAiBindingLike;
    readonly workersAiModel?: string;
    readonly aiGatewayId?: string;
    readonly httpFetch?: AiLlmFetchLike;
  } = {},
): Promise<AiDiagnosticResult> {
  const { value: scrubbedRaw, redactedCount } = scrubDiagnosticValue(context);
  const scrubbedContext = scrubbedRaw as AiDiagnosticContext;
  const serialized = JSON.stringify(scrubbedContext);
  const promptText = `Mode: ${scrubbedContext.mode}\nQuestion: ${scrubbedContext.question}\nContext: ${serialized}`;
  assertPromptScrubbed(promptText);

  const inputDigest = createHash("sha256").update(serialized).digest("hex");
  const heuristic = buildHeuristicDiagnosis(scrubbedContext);

  const apiUrl = options.llmConfig?.apiUrl ?? process.env.FOUNDRY_AI_API_URL;
  const apiKey = options.llmConfig?.apiKey ?? process.env.FOUNDRY_AI_API_KEY;
  const configuredModel =
    options.llmConfig?.model ?? process.env.FOUNDRY_AI_MODEL ?? "foundry-llm-compatible";
  const workersAiModel =
    options.workersAiModel?.trim() ||
    process.env.CLOUDFLARE_AI_MODEL?.trim() ||
    DEFAULT_WORKERS_AI_MODEL;
  const gatewayId = options.aiGatewayId?.trim() || process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim();

  let model = "foundry-deterministic-v1";
  let provider = "local-heuristic";
  let summary = heuristic.summary;
  let keyObservations = heuristic.observations;
  let proposals = heuristic.proposals;

  const systemPrompt =
    "You are Foundry One's read-only operations diagnostician. Never assume credentials. Return JSON with summary, keyObservations (string[]), and optional sqlProposal (string).";

  const applyModelOutput = (content: string, resolvedModel: string, resolvedProvider: string) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    model = resolvedModel;
    provider = resolvedProvider;
    try {
      const parsed = JSON.parse(trimmed) as {
        readonly summary?: string;
        readonly keyObservations?: readonly string[];
        readonly sqlProposal?: string;
      };
      if (parsed.summary) summary = parsed.summary;
      if (Array.isArray(parsed.keyObservations) && parsed.keyObservations.length > 0) {
        keyObservations = parsed.keyObservations;
      }
      if (
        scrubbedContext.mode === "sql" &&
        typeof parsed.sqlProposal === "string" &&
        parsed.sqlProposal.trim()
      ) {
        proposals = [
          {
            id: "sql-llm-1",
            title: "AI-generated SQL proposal",
            kind: "sql",
            content: parsed.sqlProposal.trim(),
            rationale: "Generated from schema context with safety classification attached.",
            sqlClassification: classifySql(parsed.sqlProposal.trim()),
            requiresReview: true,
            autoExecuted: false,
          },
        ];
      }
    } catch {
      summary = trimmed.slice(0, 600);
    }
  };

  if (options.workersAi) {
    try {
      const aiResult = (await options.workersAi.run(
        workersAiModel,
        {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: promptText },
          ],
          temperature: 0.1,
        },
        gatewayId ? { gateway: { id: gatewayId } } : undefined,
      )) as {
        readonly response?: string;
        readonly choices?: readonly { readonly message?: { readonly content?: string } }[];
      } | null;

      const content =
        typeof aiResult?.response === "string"
          ? aiResult.response
          : aiResult?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) {
        applyModelOutput(content, workersAiModel, "cloudflare-workers-ai");
      }
    } catch {
      // Fall back gracefully to configured HTTP LLM or deterministic heuristic analysis.
    }
  }

  if (provider === "local-heuristic" && apiUrl && apiKey) {
    const fetchFn: AiLlmFetchLike =
      options.httpFetch ??
      ((url, init) =>
        globalThis.fetch(url, init).then((r) => ({
          ok: r.ok,
          status: r.status,
          json: () => r.json(),
        })));
    try {
      const response = await fetchFn(apiUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: configuredModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: promptText },
          ],
          temperature: 0.1,
        }),
      });
      if (response.ok) {
        const body = (await response.json()) as {
          readonly choices?: readonly { readonly message?: { readonly content?: string } }[];
        };
        const content = body.choices?.[0]?.message?.content;
        if (typeof content === "string" && content.trim()) {
          applyModelOutput(content, configuredModel, "configured-http-llm");
        }
      }
    } catch {
      // Fall back gracefully to deterministic heuristic analysis when LLM HTTP fails.
    }
  }

  return {
    mode: scrubbedContext.mode,
    summary,
    keyObservations,
    proposals: proposals.map((p) => ({
      ...p,
      requiresReview: true,
      autoExecuted: false,
    })),
    citations: heuristic.citations,
    proposalOnly: true,
    autoExecuted: false,
    traceability: {
      model,
      provider,
      promptVersion: PROMPT_VERSION,
      toolVersion: TOOL_VERSION,
      inputDigest,
      redactedCount,
      generatedAt: new Date().toISOString(),
    },
  };
}
