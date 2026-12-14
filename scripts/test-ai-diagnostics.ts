import assert from "node:assert/strict";
import test from "node:test";
import { AiDiagnosticSafetyError, assertPromptScrubbed, runAiDiagnostic } from "@foundry/analytics";

test("AI diagnostics scrub all secret keys, Bearer tokens, JWTs, Postgres URIs, API keys, and PEM keys before any LLM call", async () => {
  let capturedPromptBody = "";

  const result = await runAiDiagnostic(
    {
      mode: "logs",
      question: "Why did requests fail with Bearer super_secret_token_99999?",
      projectId: "proj_1",
      projectName: "Core API",
      provider: "supabase",
      errorGroups: [
        {
          signature: "sig_auth_fail",
          service: "auth",
          occurrences: 14,
          sampleMessage:
            "Failed connecting postgres://admin:TopSecretPass@db.internal:5432/app using AIzaSyRealLookingKey1234567890abcd",
        },
      ],
      metrics: {
        // Simulated dirty metadata that should be redacted
        apiKey: "sb_secret_never_pass_to_ai",
        privateKey: "-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BYTES\n-----END PRIVATE KEY-----",
      } as unknown as Record<string, number | null>,
    },
    {
      llmConfig: {
        apiUrl: "https://llm.example.com/v1/chat/completions",
        apiKey: "llm_test_key",
        model: "test-diag-model",
      },
      httpFetch: async (_url, init) => {
        capturedPromptBody = init.body;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Auth service failed repeatedly due to database connection rejection.",
                    keyObservations: ["14 auth errors under sig_auth_fail."],
                  }),
                },
              },
            ],
          }),
        };
      },
    },
  );

  assert.equal(capturedPromptBody.includes("super_secret_token_99999"), false);
  assert.equal(capturedPromptBody.includes("TopSecretPass"), false);
  assert.equal(capturedPromptBody.includes("AIzaSyRealLookingKey"), false);
  assert.equal(capturedPromptBody.includes("sb_secret_never_pass_to_ai"), false);
  assert.equal(capturedPromptBody.includes("SECRET_KEY_BYTES"), false);
  assert.ok(result.traceability.redactedCount >= 4);
  assert.equal(result.traceability.model, "test-diag-model");
  assert.equal(result.proposalOnly, true);
  assert.equal(result.autoExecuted, false);

  assert.throws(
    () => assertPromptScrubbed("Leak: Bearer abcdefghijklmnop12345"),
    AiDiagnosticSafetyError,
  );
  assert.throws(
    () => assertPromptScrubbed("postgres://user:secretpw@db.example.com/prod"),
    AiDiagnosticSafetyError,
  );
});

test("AI SQL generation grounds in schema context, classifies destructive vs read SQL, and never auto-executes", async () => {
  const readSql = await runAiDiagnostic({
    mode: "sql",
    question: "Show recent orders",
    projectId: "proj_supa",
    projectName: "Storefront",
    provider: "supabase",
    tables: [{ schema: "public", name: "orders", columns: ["id", "status", "total_cents"] }],
  });

  assert.equal(readSql.proposalOnly, true);
  assert.equal(readSql.autoExecuted, false);
  assert.equal(readSql.proposals.length, 1);
  assert.ok(readSql.proposals[0]?.content.includes('"public"."orders"'));
  assert.equal(readSql.proposals[0]?.sqlClassification?.kind, "read_only");
  assert.equal(readSql.proposals[0]?.sqlClassification?.requiresConfirmation, false);
  assert.equal(readSql.citations[0]?.sourceType, "table");

  const mutationSql = await runAiDiagnostic({
    mode: "sql",
    question: "Delete old orders row",
    projectId: "proj_supa",
    projectName: "Storefront",
    provider: "supabase",
    tables: [{ schema: "public", name: "orders", columns: ["id", "status"] }],
  });
  assert.equal(mutationSql.proposals[0]?.sqlClassification?.kind, "mutation");
  assert.equal(mutationSql.proposals[0]?.autoExecuted, false);

  const criticalSql = await runAiDiagnostic({
    mode: "sql",
    question: "Drop old orders table",
    projectId: "proj_supa",
    projectName: "Storefront",
    provider: "supabase",
    tables: [{ schema: "public", name: "orders", columns: ["id", "status"] }],
  });
  assert.equal(criticalSql.proposals[0]?.sqlClassification?.kind, "critical");
  assert.equal(criticalSql.proposals[0]?.sqlClassification?.requiresConfirmation, true);
  assert.equal(criticalSql.proposals[0]?.autoExecuted, false);

  const firebaseSql = await runAiDiagnostic({
    mode: "sql",
    question: "Query users table",
    projectId: "proj_fb",
    projectName: "Mobile App",
    provider: "firebase",
  });
  assert.equal(firebaseSql.proposals.length, 0);
  assert.ok(firebaseSql.summary.includes("Firebase"));
});

test("AI diagnostics cover security, performance, and global workspace attention modes with traceability", async () => {
  const secDiag = await runAiDiagnostic({
    mode: "security",
    question: "Why did our score drop?",
    projectId: "proj_1",
    provider: "firebase",
    securityScore: 62,
    findings: [
      {
        id: "f_crit",
        ruleCode: "firestore_open_access",
        severity: "critical",
        state: "open",
        title: "Firestore rules allow unauthenticated public writes",
        resourceId: "firestore.rules",
      },
    ],
  });
  assert.equal(secDiag.citations[0]?.sourceId, "f_crit");
  assert.ok(secDiag.traceability.inputDigest.length === 64);

  const perfDiag = await runAiDiagnostic({
    mode: "performance",
    question: "Why is this project slow?",
    projectId: "proj_supa",
    provider: "supabase",
    slowQueries: [{ queryPreview: "SELECT * FROM orders", meanTimeMs: 840, calls: 320 }],
    metrics: { "performance.cache_hit_ratio": 0.72 },
  });
  assert.ok(perfDiag.proposals[0]?.content.startsWith("EXPLAIN ANALYZE"));
  assert.ok(perfDiag.citations.length >= 2);

  const globalDiag = await runAiDiagnostic({
    mode: "global_health",
    question: "Which projects need attention?",
    workspaceProjects: [
      {
        id: "p_ok",
        name: "Marketing Site",
        environment: "production",
        provider: "supabase",
        connectionStatus: "healthy",
        securityScore: 98,
        openFindings: 0,
        criticalFindings: 0,
      },
      {
        id: "p_bad",
        name: "Checkout API",
        environment: "production",
        provider: "firebase",
        connectionStatus: "degraded",
        securityScore: 55,
        openFindings: 4,
        criticalFindings: 2,
      },
    ],
  });
  assert.ok(globalDiag.summary.includes("1 of 2"));
  assert.equal(globalDiag.citations[0]?.sourceId, "p_bad");
});
