"use client";

import { FormEvent, useState } from "react";
import type { AiDiagnosticMode, AiDiagnosticResult } from "@foundry/analytics";

interface AiDiagnosticsPanelProps {
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
}

export function AiDiagnosticsPanel({
  workspaceId,
  projectId,
  projectName,
}: AiDiagnosticsPanelProps) {
  const [mode, setMode] = useState<AiDiagnosticMode>(projectId ? "security" : "global_health");
  const [question, setQuestion] = useState(
    projectId
      ? "Explain the highest-risk issues and recommend reviewable next steps."
      : "Which projects need attention?",
  );
  const [result, setResult] = useState<AiDiagnosticResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  async function handleRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setIsRunning(true);
    try {
      const useGlobal = mode === "global_health" || !projectId;
      const endpoint = useGlobal
        ? "/api/ai/diagnose"
        : `/api/projects/${encodeURIComponent(projectId)}/ai/diagnose`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          mode,
          question,
        }),
      });
      const body = (await response.json()) as {
        data?: AiDiagnosticResult;
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "AI diagnostic request failed.");
        return;
      }
      setResult(body.data);
    } catch {
      setError("Could not reach the control plane diagnostics engine.");
    } finally {
      setIsRunning(false);
    }
  }

  return (
    <section className="foundry-panel" aria-label="AI operational diagnostics">
      <div className="foundry-panel-header">
        <div>
          <p className="foundry-card-eyebrow">
            AI Diagnostics / {projectName ?? "Workspace overview"}
          </p>
          <h2>Read-only operational assistant</h2>
        </div>
        <span className="foundry-auth-badge">Proposal Only · Never Auto-Executed</span>
      </div>

      <form className="foundry-wizard-form" onSubmit={handleRun}>
        <div className="foundry-filter-pills" role="group" aria-label="Diagnostic mode">
          {(["sql", "security", "logs", "performance", "global_health"] as const).map((m) => (
            <button
              key={m}
              type="button"
              disabled={!projectId && m !== "global_health"}
              className={mode === m ? "is-selected" : ""}
              onClick={() => setMode(m)}
            >
              {m === "global_health" ? "Workspace health" : m.toUpperCase()}
            </button>
          ))}
        </div>

        <label>
          Diagnostic question
          <input
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder="Why is this project slow?"
            required
          />
        </label>

        <div>
          <button
            className="foundry-button foundry-button-primary"
            type="submit"
            disabled={isRunning}
          >
            {isRunning ? "Analyzing scrubbed context…" : "Generate diagnostic proposal"}
          </button>
        </div>
      </form>

      {error ? (
        <p className="foundry-form-error" role="alert">
          {error}
        </p>
      ) : null}

      {result ? (
        <div className="foundry-wizard-form">
          <p>
            <strong>{result.summary}</strong>
          </p>
          {result.keyObservations.length > 0 ? (
            <ul>
              {result.keyObservations.map((obs, idx) => (
                <li key={idx}>{obs}</li>
              ))}
            </ul>
          ) : null}

          {result.proposals.map((prop) => (
            <article className="foundry-security-finding-card" key={prop.id}>
              <div className="foundry-security-finding-top">
                <strong>{prop.title}</strong>
                {prop.sqlClassification ? (
                  <span className="foundry-auth-badge">
                    SQL: {prop.sqlClassification.kind}
                    {prop.sqlClassification.requiresConfirmation ? " · confirmation required" : ""}
                  </span>
                ) : (
                  <span className="foundry-auth-badge">Review required</span>
                )}
              </div>
              <pre>{prop.content}</pre>
              <p>{prop.rationale}</p>
            </article>
          ))}

          {result.citations.length > 0 ? (
            <div className="foundry-filter-pills" aria-label="Citations">
              {result.citations.map((c) => (
                <span
                  className="foundry-security-history-pill"
                  key={`${c.sourceType}:${c.sourceId}`}
                >
                  [{c.sourceType}] {c.label}
                </span>
              ))}
            </div>
          ) : null}

          <p className="foundry-muted-note">
            Model: {result.traceability.model} · Prompt: {result.traceability.promptVersion} · Input
            digest: {result.traceability.inputDigest.slice(0, 12)} · Redacted:{" "}
            {result.traceability.redactedCount} field(s)
          </p>
        </div>
      ) : null}
    </section>
  );
}
