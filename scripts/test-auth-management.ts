import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthorizationError,
  createConfirmationChallenge,
  executeAuthorizedProjectAction,
  FixedWindowRateLimiter,
  InvalidConfirmationError,
  ProjectScopeError,
  RateLimitError,
  type ProjectScopeResolver,
} from "@foundry/security";
import type { AuditLogEntry, AuditLogWriter } from "@foundry/observability";
import type { AuthAnalyticsSummary, AuthConfigSummary } from "@foundry/providers-core";
import { parseAuthApiResponse } from "../apps/web/src/lib/auth-api.ts";
import {
  AuthRequestValidationError,
  parseAuthGetRequest,
  parseAuthMutationBody,
  parseMetadataJsonInput,
  scrubAuthAuditMetadata,
  summarizeAuthPosture,
} from "../apps/web/src/lib/auth-management.ts";

class MemoryAuditLog implements AuditLogWriter {
  readonly entries: AuditLogEntry[] = [];

  async write(entry: AuditLogEntry): Promise<void> {
    this.entries.push(entry);
  }
}

class MemoryProjectScope implements ProjectScopeResolver {
  constructor(private readonly scopedProjects: Readonly<Record<string, readonly string[]>>) {}

  async projectBelongsToWorkspace(projectId: string, workspaceId: string): Promise<boolean> {
    return (this.scopedProjects[workspaceId] ?? []).includes(projectId);
  }
}

test("parseAuthGetRequest validates normal queries and rejects invalid inputs", () => {
  const overview = parseAuthGetRequest(
    "https://foundry.local/api/projects/p1/auth?resource=overview&page=2&perPage=50&status=disabled&verification=unverified&provider=google&search=alice",
  );
  assert.equal(overview.resource, "overview");
  assert.equal(overview.query.page, 2);
  assert.equal(overview.query.perPage, 50);
  assert.equal(overview.query.status, "disabled");
  assert.equal(overview.query.verification, "unverified");
  assert.equal(overview.query.provider, "google");
  assert.equal(overview.query.search, "alice");

  const detail = parseAuthGetRequest(
    "https://foundry.local/api/projects/p1/auth?resource=user&userId=11111111-1111-4111-8111-111111111111",
  );
  assert.equal(detail.resource, "user");
  assert.equal(detail.userId, "11111111-1111-4111-8111-111111111111");

  assert.throws(
    () => parseAuthGetRequest("https://foundry.local/api/projects/p1/auth?resource=user"),
    AuthRequestValidationError,
  );
  assert.throws(
    () =>
      parseAuthGetRequest(
        "https://foundry.local/api/projects/p1/auth?resource=user&userId=../etc/passwd",
      ),
    AuthRequestValidationError,
  );
  assert.throws(
    () => parseAuthGetRequest("https://foundry.local/api/projects/p1/auth?resource=unknown"),
    AuthRequestValidationError,
  );
  assert.throws(
    () => parseAuthGetRequest("https://foundry.local/api/projects/p1/auth?perPage=999"),
    AuthRequestValidationError,
  );
  assert.throws(
    () => parseAuthGetRequest("https://foundry.local/api/projects/p1/auth?status=bogus"),
    AuthRequestValidationError,
  );
});

test("parseAuthMutationBody enforces valid shapes, boundaries, and secret-safe audit scrubbing", () => {
  const create = parseAuthMutationBody({
    operation: "create-user",
    email: "  NewUser@Example.COM ",
    password: "super-secret-password",
    name: "New User",
    emailConfirm: true,
    userMetadata: { plan: "pro", team: "core" },
  });
  assert.equal(create.operation, "create-user");
  assert.equal(create.email, "newuser@example.com");
  assert.equal(create.password, "super-secret-password");

  const auditMetadata = scrubAuthAuditMetadata(create);
  assert.equal(auditMetadata.operation, "create-user");
  assert.equal(auditMetadata.emailDomain, "example.com");
  assert.equal(auditMetadata.passwordUpdated, true);
  assert.deepEqual(auditMetadata.userMetadataKeys, ["plan", "team"]);
  assert.equal(JSON.stringify(auditMetadata).includes("super-secret-password"), false);

  const revoke = parseAuthMutationBody({
    operation: "revoke-sessions",
    userId: "11111111-1111-4111-8111-111111111111",
    sessionId: "22222222-2222-4222-8222-222222222222",
  });
  assert.equal(revoke.operation, "revoke-sessions");
  assert.equal(revoke.sessionId, "22222222-2222-4222-8222-222222222222");

  assert.throws(
    () => parseAuthMutationBody({ operation: "create-user", email: "not-an-email" }),
    AuthRequestValidationError,
  );
  assert.throws(
    () => parseAuthMutationBody({ operation: "set-password", userId: "u1", password: "123" }),
    AuthRequestValidationError,
  );
  assert.throws(
    () =>
      parseAuthMutationBody({
        operation: "update-metadata",
        userId: "u1",
        userMetadata: ["not-an-object"],
      }),
    AuthRequestValidationError,
  );
  assert.throws(
    () =>
      parseAuthMutationBody({
        operation: "revoke-sessions",
        userId: "not-a-uuid",
      }),
    AuthRequestValidationError,
  );
  assert.throws(
    () =>
      parseAuthMutationBody({
        operation: "ban-user",
        userId: "u1",
        banDuration: "forever; DROP TABLE users",
      }),
    AuthRequestValidationError,
  );
  assert.throws(
    () =>
      parseAuthMutationBody({
        operation: "delete-user",
        userId: "u1",
        confirmationToken: "   ",
      }),
    AuthRequestValidationError,
  );
});

test("metadata parser, response parser, and analytics posture handle edge and failure states", () => {
  assert.deepEqual(parseMetadataJsonInput("  "), { ok: true, value: {} });
  assert.deepEqual(parseMetadataJsonInput('{"tier":"pro"}'), { ok: true, value: { tier: "pro" } });
  assert.equal(parseMetadataJsonInput("[1, 2]").ok, false);
  assert.equal(parseMetadataJsonInput("{bad-json").ok, false);

  const emptyAnalytics: AuthAnalyticsSummary = {
    provider: "supabase",
    status: "partial",
    source: "admin_api",
    capturedAt: "2026-11-13T00:00:00.000Z",
    totalUsers: 0,
    activeUsers: 0,
    invitedUsers: 0,
    disabledUsers: 0,
    verifiedUsers: 0,
    unverifiedUsers: 0,
    signups24h: 0,
    signups7d: 0,
    signups30d: 0,
    activeSignIns24h: 0,
    activeSignIns7d: 0,
    activeSignIns30d: 0,
    providerDistribution: [],
    dailyActivity: [],
    notes: [],
  };
  const unavailableConfig: AuthConfigSummary = {
    provider: "supabase",
    status: "unavailable",
    reason: "Missing token",
    providers: [],
    healthIssues: [],
  };
  assert.deepEqual(summarizeAuthPosture(emptyAnalytics, unavailableConfig), {
    verificationRatePercent: null,
    disabledRatePercent: null,
    availableProviderCount: 0,
    misconfiguredProviderCount: 0,
  });

  assert.throws(
    () => parseAuthApiResponse(502, "<html>bad gateway</html>"),
    /The authentication request failed\./,
  );
  assert.throws(
    () =>
      parseAuthApiResponse(
        403,
        JSON.stringify({ error: { message: "You do not have permission." } }),
      ),
    /You do not have permission\./,
  );
});

test("auth actions enforce workspace scope, role hierarchy, confirmation challenges, rate limits, and audits", async () => {
  const scope = new MemoryProjectScope({ "ws-1": ["project-1"] });
  const audit = new MemoryAuditLog();

  // Viewer cannot mutate managed users.
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "foundry-viewer", workspaceId: "ws-1", role: "viewer" },
          workspaceId: "ws-1",
          projectId: "project-1",
          permission: "auth.manage",
          action: "auth.create-user",
          resourceType: "auth_user",
          requestId: "req-1",
          execute: async () => "blocked",
        },
        scope,
        audit,
      ),
    AuthorizationError,
  );

  // Developer can perform auth.manage mutations, but cannot execute destructive user deletion.
  const banResult = await executeAuthorizedProjectAction(
    {
      principal: { userId: "foundry-dev", workspaceId: "ws-1", role: "developer" },
      workspaceId: "ws-1",
      projectId: "project-1",
      permission: "auth.manage",
      action: "auth.ban-user",
      resourceType: "auth_user",
      resourceId: "managed-user-1",
      requestId: "req-2",
      metadata: scrubAuthAuditMetadata({
        operation: "ban-user",
        userId: "managed-user-1",
        banDuration: "24h",
      }),
      execute: async () => ({ banned: true }),
    },
    scope,
    audit,
  );
  assert.deepEqual(banResult, { banned: true });

  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "foundry-dev", workspaceId: "ws-1", role: "developer" },
          workspaceId: "ws-1",
          projectId: "project-1",
          permission: "destructive.execute",
          action: "user.delete",
          resourceType: "auth_user",
          resourceId: "managed-user-1",
          requestId: "req-3",
          execute: async () => "blocked",
        },
        scope,
        audit,
      ),
    AuthorizationError,
  );

  // Admin deleting a managed user requires a valid confirmation challenge.
  const challenge = createConfirmationChallenge("user.delete");
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "foundry-admin", workspaceId: "ws-1", role: "admin" },
          workspaceId: "ws-1",
          projectId: "project-1",
          permission: "destructive.execute",
          action: "user.delete",
          expectedConfirmation: challenge,
          providedConfirmation: { action: "row.delete", token: challenge.token },
          resourceType: "auth_user",
          resourceId: "managed-user-1",
          requestId: "req-4",
          execute: async () => "blocked",
        },
        scope,
        audit,
      ),
    InvalidConfirmationError,
  );

  const deleted = await executeAuthorizedProjectAction(
    {
      principal: { userId: "foundry-admin", workspaceId: "ws-1", role: "admin" },
      workspaceId: "ws-1",
      projectId: "project-1",
      permission: "destructive.execute",
      action: "user.delete",
      expectedConfirmation: challenge,
      providedConfirmation: challenge,
      resourceType: "auth_user",
      resourceId: "managed-user-1",
      requestId: "req-5",
      execute: async () => ({ deleted: true }),
    },
    scope,
    audit,
  );
  assert.deepEqual(deleted, { deleted: true });

  // Cross-workspace scope is denied.
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "foundry-owner", workspaceId: "ws-2", role: "owner" },
          workspaceId: "ws-2",
          projectId: "project-1",
          permission: "auth.read",
          action: "auth.overview.read",
          resourceType: "auth",
          requestId: "req-6",
          execute: async () => "blocked",
        },
        scope,
        audit,
      ),
    ProjectScopeError,
  );

  // Rate limiting protects against bursts.
  const limiter = new FixedWindowRateLimiter(1, 60_000);
  await executeAuthorizedProjectAction(
    {
      principal: { userId: "foundry-owner", workspaceId: "ws-1", role: "owner" },
      workspaceId: "ws-1",
      projectId: "project-1",
      permission: "auth.read",
      action: "auth.users.read",
      resourceType: "auth",
      requestId: "req-7",
      rateLimiter: limiter,
      rateLimitKey: "ws-1:foundry-owner",
      execute: async () => "ok",
    },
    scope,
    audit,
  );
  await assert.rejects(
    () =>
      executeAuthorizedProjectAction(
        {
          principal: { userId: "foundry-owner", workspaceId: "ws-1", role: "owner" },
          workspaceId: "ws-1",
          projectId: "project-1",
          permission: "auth.read",
          action: "auth.users.read",
          resourceType: "auth",
          requestId: "req-8",
          rateLimiter: limiter,
          rateLimitKey: "ws-1:foundry-owner",
          execute: async () => "rate-limited",
        },
        scope,
        audit,
      ),
    RateLimitError,
  );

  assert.equal(audit.entries.filter((item) => item.result === "denied").length, 5);
  assert.equal(audit.entries.filter((item) => item.result === "success").length, 3);
});
