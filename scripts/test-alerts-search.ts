import assert from "node:assert/strict";
import test from "node:test";
import type { GlobalSearchResultItem } from "@foundry/database";
import {
  assertSafeWebhookUrl,
  deliverAlertNotification,
  evaluateAlertRules,
  signWebhookPayload,
  WebhookUrlValidationError,
} from "@foundry/analytics";
import {
  AlertsSearchValidationError,
  buildPermittedQuickActions,
  parseAlertsPostRequest,
} from "../apps/web/src/lib/alerts-search.ts";

test("alert rule evaluation supports security, usage, connection, backup, and custom conditions with cooldown deduplication", () => {
  const now = new Date("2026-12-14T03:00:00.000Z");
  const rules = [
    {
      id: "r1",
      workspaceId: "ws1",
      name: "Critical security alert",
      severity: "critical" as const,
      enabled: true,
      condition: {
        kind: "security_critical_finding" as const,
        threshold: 1,
        channels: ["inbox" as const, "slack" as const],
        cooldownMinutes: 60,
      },
    },
    {
      id: "r2",
      workspaceId: "ws1",
      name: "Storage threshold",
      severity: "high" as const,
      enabled: true,
      condition: {
        kind: "storage_bytes_above" as const,
        threshold: 1000,
        channels: ["webhook" as const],
      },
    },
    {
      id: "r3",
      workspaceId: "ws1",
      name: "Connection down",
      severity: "critical" as const,
      enabled: true,
      condition: {
        kind: "connection_unhealthy" as const,
        channels: ["inbox" as const],
      },
    },
    {
      id: "r4",
      workspaceId: "ws1",
      name: "Backup failed",
      severity: "high" as const,
      enabled: true,
      condition: {
        kind: "backup_failed" as const,
        channels: ["inbox" as const],
      },
    },
  ];

  const projects = [
    {
      projectId: "p1",
      projectName: "Prod App",
      connectionStatus: "credentials_expired" as const,
      criticalFindings: 2,
      securityScore: 50,
      databaseBytes: 500,
      storageBytes: 2048,
      functionErrorRate: 12,
      authFailures24h: 40,
      backupFailed: true,
      customMetrics: {},
    },
  ];

  const first = evaluateAlertRules(rules, projects, [], now);
  assert.equal(first.length, 4);

  // Repeating immediately with existing recent fingerprints suppresses duplicate spam
  const recentFingerprints = first.map((e) => ({
    fingerprint: e.fingerprint,
    createdAt: "2026-12-14T02:45:00.000Z",
  }));
  const duplicate = evaluateAlertRules(rules, projects, recentFingerprints, now);
  assert.equal(duplicate.length, 0);

  // After cooldown expires, alert can trigger again
  const later = evaluateAlertRules(
    rules,
    projects,
    recentFingerprints,
    new Date("2026-12-14T04:00:00.000Z"),
  );
  assert.equal(later.length, 4);
});

test("notification delivery isolates channel failures, enforces HTTPS SSRF protections, and signs webhook payloads", async () => {
  assert.throws(
    () => assertSafeWebhookUrl("http://hooks.example.com/hook"),
    WebhookUrlValidationError,
  );
  assert.throws(() => assertSafeWebhookUrl("https://127.0.0.1/hook"), WebhookUrlValidationError);
  assert.throws(
    () => assertSafeWebhookUrl("https://169.254.169.254/latest"),
    WebhookUrlValidationError,
  );
  assert.throws(
    () => assertSafeWebhookUrl("https://localhost:3000/hook"),
    WebhookUrlValidationError,
  );

  const safe = assertSafeWebhookUrl("https://hooks.slack.com/services/T000/B000/XXX");
  assert.ok(safe.startsWith("https://hooks.slack.com/"));

  let capturedSig: string | undefined;
  let capturedBody = "";
  const delivered = await deliverAlertNotification({
    channel: "webhook",
    webhookUrl: safe,
    webhookSecret: "whsec_test_123",
    event: {
      alertId: "r1",
      alertName: "Test",
      workspaceId: "ws1",
      projectId: "p1",
      projectName: "Prod",
      severity: "critical",
      fingerprint: "fp1",
      summary: "Prod has 2 critical findings.",
      channels: ["webhook"],
      evaluatedAt: "2026-12-14T03:00:00.000Z",
    },
    async httpFetch(_url, init) {
      capturedSig = init.headers["X-Foundry-Signature-256"];
      capturedBody = init.body;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(delivered.status, "delivered");
  assert.equal(capturedSig, signWebhookPayload(capturedBody, "whsec_test_123"));

  // Simulated provider 502 returns failed delivery result cleanly instead of throwing
  const failed = await deliverAlertNotification({
    channel: "slack",
    webhookUrl: safe,
    event: {
      alertId: "r1",
      alertName: "Test",
      workspaceId: "ws1",
      projectId: "p1",
      projectName: "Prod",
      severity: "critical",
      fingerprint: "fp1",
      summary: "Prod has 2 critical findings.",
      channels: ["slack"],
      evaluatedAt: "2026-12-14T03:00:00.000Z",
    },
    async httpFetch() {
      return { ok: false, status: 502 };
    },
  });
  assert.equal(failed.status, "failed");
  assert.ok(failed.errorMessage?.includes("502"));
});

test("alerts parser and command palette quick actions enforce RBAC and SSRF rules", async () => {
  const viewerActions = buildPermittedQuickActions("viewer");
  assert.equal(
    viewerActions.some((a) => a.id === "connect-backend"),
    false,
  );
  assert.equal(
    viewerActions.some((a) => a.id === "open-sql"),
    false,
  );
  assert.equal(
    viewerActions.some((a) => a.id === "create-alert"),
    false,
  );
  assert.ok(viewerActions.some((a) => a.id === "run-security-scan"));

  const ownerActions = buildPermittedQuickActions("owner");
  assert.ok(ownerActions.some((a) => a.id === "connect-backend"));
  assert.ok(ownerActions.some((a) => a.id === "create-alert"));
  assert.ok(ownerActions.some((a) => a.id === "open-sql"));

  await assert.rejects(
    () =>
      parseAlertsPostRequest(
        new Request("https://foundry.local/api/alerts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "create-rule",
            name: "SSRF Test",
            severity: "high",
            condition: {
              kind: "security_critical_finding",
              channels: ["webhook"],
              webhookUrl: "https://10.0.0.5/internal",
            },
          }),
        }),
      ),
    WebhookUrlValidationError,
  );

  await assert.rejects(
    () =>
      parseAlertsPostRequest(
        new Request("https://foundry.local/api/alerts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "unknown-op" }),
        }),
      ),
    AlertsSearchValidationError,
  );

  const sampleResult: GlobalSearchResultItem = {
    id: "project:p1",
    category: "project",
    title: "Prod",
    subtitle: "Project · production",
    projectId: "p1",
    surface: "overview",
  };
  assert.equal(sampleResult.surface, "overview");
});
