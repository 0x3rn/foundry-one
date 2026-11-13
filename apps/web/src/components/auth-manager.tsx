"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  AuthAnalyticsSummary,
  AuthCapabilities,
  AuthConfigSummary,
  AuthRecoveryActionInput,
  AuthUserDetail,
  AuthUserListResult,
  AuthUserStatus,
  NormalizedUser,
} from "@foundry/providers-core";
import type { WorkspaceRole } from "@foundry/types";
import { fetchAuthApi } from "@/lib/auth-api";
import { parseMetadataJsonInput, summarizeAuthPosture } from "@/lib/auth-management";

interface AuthMetricSnapshotView {
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly capturedAt: string;
}

interface AuthOverviewPayload {
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
    readonly provider: string;
    readonly actorRole: WorkspaceRole;
  };
  readonly capabilities: AuthCapabilities;
  readonly users: AuthUserListResult;
  readonly config: AuthConfigSummary;
  readonly analytics?: AuthAnalyticsSummary;
  readonly snapshots: readonly AuthMetricSnapshotView[];
}

interface ConfirmationChallengeView {
  readonly token: string;
  readonly action: string;
  readonly expiresAt: string;
}

interface AuthManagerProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly foundryUserEmail: string;
}

type AuthSurfaceTab = "directory" | "providers" | "analytics";

function formatUtcTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function formatUtcDate(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

function canManageUsers(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin" || role === "developer";
}

function canDeleteUsers(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

function isUserVerified(user: NormalizedUser): boolean {
  return Boolean(
    user.emailVerified || user.emailConfirmedAt || user.phoneVerified || user.phoneConfirmedAt,
  );
}

export function AuthManager({ projectId, projectName, foundryUserEmail }: AuthManagerProps) {
  const [activeTab, setActiveTab] = useState<AuthSurfaceTab>("directory");
  const [overview, setOverview] = useState<AuthOverviewPayload>();
  const [usersResult, setUsersResult] = useState<AuthUserListResult>();
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshingUsers, setIsRefreshingUsers] = useState(false);
  const [error, setError] = useState<string>();
  const [actionNotice, setActionNotice] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  // Filters & pagination
  const [searchDraft, setSearchDraft] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | AuthUserStatus>("all");
  const [verificationFilter, setVerificationFilter] = useState<"all" | "verified" | "unverified">(
    "all",
  );
  const [providerFilter, setProviderFilter] = useState("all");
  const [page, setPage] = useState(1);

  // User detail inspector state
  const [selectedUserId, setSelectedUserId] = useState<string>();
  const [userDetail, setUserDetail] = useState<AuthUserDetail>();
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  // Create user modal/drawer state
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [createEmail, setCreateEmail] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  const [createName, setCreateName] = useState("");
  const [createPhone, setCreatePhone] = useState("");
  const [createRole, setCreateRole] = useState("");
  const [createEmailConfirm, setCreateEmailConfirm] = useState(true);
  const [createUserMetadataRaw, setCreateUserMetadataRaw] = useState("{}");
  const [createAppMetadataRaw, setCreateAppMetadataRaw] = useState("{}");

  // Detail mutation form states
  const [editName, setEditName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editRole, setEditRole] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editEmailConfirm, setEditEmailConfirm] = useState(true);
  const [newPassword, setNewPassword] = useState("");
  const [recoveryType, setRecoveryType] = useState<AuthRecoveryActionInput["type"]>("recovery");
  const [banDuration, setBanDuration] = useState("876000h");
  const [editUserMetadataRaw, setEditUserMetadataRaw] = useState("{}");
  const [editAppMetadataRaw, setEditAppMetadataRaw] = useState("{}");
  const [isMutating, setIsMutating] = useState(false);

  // Delete confirmation challenge state
  const [deleteChallenge, setDeleteChallenge] = useState<{
    readonly userId: string;
    readonly email: string;
    readonly challenge: ConfirmationChallengeView;
    readonly typedEmail: string;
  }>();

  const populateDetailForms = useCallback((detail: AuthUserDetail) => {
    setEditName(detail.name ?? "");
    setEditPhone(detail.phone ?? "");
    setEditRole(detail.role ?? "");
    setEditEmail(detail.email);
    setEditEmailConfirm(true);
    setNewPassword("");
    setEditUserMetadataRaw(JSON.stringify(detail.userMetadata ?? {}, null, 2));
    setEditAppMetadataRaw(JSON.stringify(detail.appMetadata ?? {}, null, 2));
  }, []);

  const loadOverview = useCallback(async () => {
    setIsLoading(true);
    setError(undefined);
    setSelectedUserId(undefined);
    setUserDetail(undefined);
    setDeleteChallenge(undefined);

    try {
      const data = await fetchAuthApi<AuthOverviewPayload>(
        `/api/projects/${encodeURIComponent(projectId)}/auth?resource=overview&page=1&perPage=25`,
      );
      setOverview(data);
      setUsersResult(data.users);
      if (data.users.items[0]) {
        setSelectedUserId(data.users.items[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load authentication manager.");
    } finally {
      setIsLoading(false);
    }
  }, [projectId]);

  const refreshUsersList = useCallback(
    async (nextPage = page) => {
      setIsRefreshingUsers(true);
      setActionError(undefined);
      try {
        const params = new URLSearchParams({
          resource: "users",
          page: String(nextPage),
          perPage: "25",
          status: statusFilter,
          verification: verificationFilter,
          provider: providerFilter,
        });
        if (appliedSearch) params.set("search", appliedSearch);
        const result = await fetchAuthApi<AuthUserListResult>(
          `/api/projects/${encodeURIComponent(projectId)}/auth?${params.toString()}`,
        );
        setUsersResult(result);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Could not filter managed users.");
      } finally {
        setIsRefreshingUsers(false);
      }
    },
    [appliedSearch, page, projectId, providerFilter, statusFilter, verificationFilter],
  );

  const loadUserDetail = useCallback(
    async (userId: string) => {
      setIsLoadingDetail(true);
      setActionError(undefined);
      try {
        const detail = await fetchAuthApi<AuthUserDetail>(
          `/api/projects/${encodeURIComponent(projectId)}/auth?resource=user&userId=${encodeURIComponent(userId)}`,
        );
        setUserDetail(detail);
        populateDetailForms(detail);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Could not load user detail.");
      } finally {
        setIsLoadingDetail(false);
      }
    },
    [populateDetailForms, projectId],
  );

  const hasOverview = Boolean(overview);

  useEffect(() => {
    let active = true;
    fetchAuthApi<AuthOverviewPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/auth?resource=overview&page=1&perPage=25`,
    )
      .then((data) => {
        if (!active) return;
        setOverview(data);
        setUsersResult(data.users);
        setError(undefined);
        if (data.users.items[0]) {
          setSelectedUserId(data.users.items[0].id);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Could not load authentication manager.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  useEffect(() => {
    if (!hasOverview) return;
    let active = true;
    const params = new URLSearchParams({
      resource: "users",
      page: String(page),
      perPage: "25",
      status: statusFilter,
      verification: verificationFilter,
      provider: providerFilter,
    });
    if (appliedSearch) params.set("search", appliedSearch);
    fetchAuthApi<AuthUserListResult>(
      `/api/projects/${encodeURIComponent(projectId)}/auth?${params.toString()}`,
    )
      .then((result) => {
        if (!active) return;
        setUsersResult(result);
        setActionError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setActionError(err instanceof Error ? err.message : "Could not filter managed users.");
      })
      .finally(() => {
        if (active) setIsRefreshingUsers(false);
      });
    return () => {
      active = false;
    };
  }, [
    appliedSearch,
    hasOverview,
    page,
    projectId,
    providerFilter,
    statusFilter,
    verificationFilter,
  ]);

  useEffect(() => {
    if (!selectedUserId) {
      return;
    }
    let active = true;
    fetchAuthApi<AuthUserDetail>(
      `/api/projects/${encodeURIComponent(projectId)}/auth?resource=user&userId=${encodeURIComponent(selectedUserId)}`,
    )
      .then((detail) => {
        if (!active) return;
        setUserDetail(detail);
        populateDetailForms(detail);
        setActionError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setActionError(err instanceof Error ? err.message : "Could not load user detail.");
      })
      .finally(() => {
        if (active) setIsLoadingDetail(false);
      });
    return () => {
      active = false;
    };
  }, [populateDetailForms, projectId, selectedUserId]);

  const handleSelectUser = (userId: string) => {
    setDeleteChallenge(undefined);
    if (userId !== selectedUserId) {
      setIsLoadingDetail(true);
    }
    setSelectedUserId(userId);
  };

  const actorRole = overview?.project.actorRole;
  const actorCanManage = canManageUsers(actorRole);
  const actorCanDelete = canDeleteUsers(actorRole);
  const capabilities = overview?.capabilities;

  const providerOptions = (() => {
    const seen = new Set<string>(["email", "phone", "google", "github"]);
    for (const entry of overview?.config.providers ?? []) {
      if (entry.enabled) seen.add(entry.id);
    }
    for (const user of usersResult?.items ?? []) {
      for (const provider of user.providers ?? []) {
        seen.add(provider);
      }
    }
    return [...seen].sort();
  })();

  const runMutation = async (
    payload: Record<string, unknown>,
    successMessage: string,
    options?: {
      readonly reloadAll?: boolean;
      readonly refreshSelectedId?: string;
    },
  ) => {
    setIsMutating(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const data = await fetchAuthApi<unknown>(
        `/api/projects/${encodeURIComponent(projectId)}/auth`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      );
      setActionNotice(successMessage);
      if (options?.reloadAll) {
        await loadOverview();
      } else {
        await refreshUsersList(page);
        if (options?.refreshSelectedId) {
          await loadUserDetail(options.refreshSelectedId);
        }
      }
      return data;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Authentication mutation failed.");
      return undefined;
    } finally {
      setIsMutating(false);
    }
  };

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    setPage(1);
    setAppliedSearch(searchDraft.trim());
  };

  const handleCreateUser = async (event: FormEvent) => {
    event.preventDefault();
    const userMeta = parseMetadataJsonInput(createUserMetadataRaw);
    if (!userMeta.ok) {
      setActionError(`User metadata: ${userMeta.error}`);
      return;
    }
    const appMeta = parseMetadataJsonInput(createAppMetadataRaw);
    if (!appMeta.ok) {
      setActionError(`App metadata: ${appMeta.error}`);
      return;
    }
    const created = (await runMutation(
      {
        operation: "create-user",
        email: createEmail.trim(),
        ...(createPassword ? { password: createPassword } : {}),
        ...(createName.trim() ? { name: createName.trim() } : {}),
        ...(createPhone.trim() ? { phone: createPhone.trim() } : {}),
        ...(createRole.trim() ? { role: createRole.trim() } : {}),
        emailConfirm: createEmailConfirm,
        ...(Object.keys(userMeta.value).length > 0 ? { userMetadata: userMeta.value } : {}),
        ...(Object.keys(appMeta.value).length > 0 ? { appMetadata: appMeta.value } : {}),
      },
      `Created managed user ${createEmail.trim()}.`,
      { reloadAll: false },
    )) as AuthUserDetail | undefined;

    if (created?.id) {
      setIsCreateOpen(false);
      setCreateEmail("");
      setCreatePassword("");
      setCreateName("");
      setCreatePhone("");
      setCreateRole("");
      setCreateUserMetadataRaw("{}");
      setCreateAppMetadataRaw("{}");
      handleSelectUser(created.id);
    }
  };

  const handleSaveProfile = async (event: FormEvent) => {
    event.preventDefault();
    if (!userDetail) return;
    await runMutation(
      {
        operation: "update-user",
        userId: userDetail.id,
        name: editName,
        phone: editPhone,
        ...(editRole.trim() ? { role: editRole.trim() } : {}),
      },
      `Updated profile fields for ${userDetail.email}.`,
      { refreshSelectedId: userDetail.id },
    );
  };

  const handleChangeEmail = async (event: FormEvent) => {
    event.preventDefault();
    if (!userDetail) return;
    await runMutation(
      {
        operation: "change-email",
        userId: userDetail.id,
        email: editEmail.trim(),
        emailConfirm: editEmailConfirm,
      },
      `Updated login email to ${editEmail.trim()}.`,
      { refreshSelectedId: userDetail.id },
    );
  };

  const handleSetPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!userDetail || !newPassword) return;
    const result = await runMutation(
      {
        operation: "set-password",
        userId: userDetail.id,
        password: newPassword,
      },
      `Password updated server-side for ${userDetail.email}.`,
      { refreshSelectedId: userDetail.id },
    );
    if (result) {
      setNewPassword("");
    }
  };

  const handleSendRecovery = async () => {
    if (!userDetail) return;
    await runMutation(
      {
        operation: "send-recovery",
        userId: userDetail.id,
        email: userDetail.email,
        recoveryType,
      },
      `Dispatched ${recoveryType} flow via Supabase Auth for ${userDetail.email}.`,
    );
  };

  const handleSaveMetadata = async (event: FormEvent) => {
    event.preventDefault();
    if (!userDetail) return;
    const userMeta = parseMetadataJsonInput(editUserMetadataRaw);
    if (!userMeta.ok) {
      setActionError(`user_metadata: ${userMeta.error}`);
      return;
    }
    const appMeta = parseMetadataJsonInput(editAppMetadataRaw);
    if (!appMeta.ok) {
      setActionError(`app_metadata: ${appMeta.error}`);
      return;
    }
    await runMutation(
      {
        operation: "update-metadata",
        userId: userDetail.id,
        userMetadata: userMeta.value,
        appMetadata: appMeta.value,
      },
      `Saved metadata for ${userDetail.email}.`,
      { refreshSelectedId: userDetail.id },
    );
  };

  const handlePrepareDelete = async () => {
    if (!userDetail) return;
    setActionError(undefined);
    setActionNotice(undefined);
    setIsMutating(true);
    try {
      const challenge = await fetchAuthApi<ConfirmationChallengeView>(
        `/api/projects/${encodeURIComponent(projectId)}/auth`,
        {
          method: "POST",
          body: JSON.stringify({
            operation: "prepare-delete",
            userId: userDetail.id,
          }),
        },
      );
      setDeleteChallenge({
        userId: userDetail.id,
        email: userDetail.email,
        challenge,
        typedEmail: "",
      });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Could not prepare deletion confirmation.",
      );
    } finally {
      setIsMutating(false);
    }
  };

  const handleConfirmDelete = async (event: FormEvent) => {
    event.preventDefault();
    if (!deleteChallenge) return;
    if (deleteChallenge.typedEmail.trim().toLowerCase() !== deleteChallenge.email.toLowerCase()) {
      setActionError("Type the managed user's exact email address to confirm deletion.");
      return;
    }
    const deleted = await runMutation(
      {
        operation: "delete-user",
        userId: deleteChallenge.userId,
        confirmationToken: deleteChallenge.challenge.token,
      },
      `Deleted managed user ${deleteChallenge.email}.`,
      { reloadAll: true },
    );
    if (deleted) {
      setDeleteChallenge(undefined);
      setSelectedUserId(undefined);
      setUserDetail(undefined);
    }
  };

  if (isLoading) {
    return (
      <div className="foundry-auth-manager">
        <div className="foundry-auth-header">
          <div>
            <p className="foundry-card-eyebrow">Authentication manager</p>
            <h3>Loading Supabase Auth directory...</h3>
          </div>
        </div>
        <p className="foundry-database-empty">
          Checking service-role admin access, auth configuration, and analytics.
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="foundry-auth-manager">
        <div className="foundry-auth-header">
          <div>
            <p className="foundry-card-eyebrow">Authentication manager</p>
            <h3>Supabase Auth</h3>
          </div>
          <button
            className="foundry-button foundry-button-secondary"
            type="button"
            onClick={() => void loadOverview()}
          >
            Retry
          </button>
        </div>
        <p className="foundry-database-error" role="alert">
          {error}
        </p>
      </div>
    );
  }

  const posture = summarizeAuthPosture(overview?.analytics, overview?.config);
  const users = usersResult?.items ?? [];

  return (
    <div className="foundry-auth-manager">
      <div className="foundry-auth-header">
        <div>
          <p className="foundry-card-eyebrow">Authentication manager</p>
          <h3>Managed app users — {projectName}</h3>
        </div>
        <div className="foundry-auth-tabs" role="tablist" aria-label="Authentication sections">
          {(
            [
              ["directory", "Users & Sessions"],
              ["providers", "Providers & Health"],
              ["analytics", "Analytics & Snapshots"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              className={`foundry-auth-tab ${activeTab === key ? "is-active" : ""}`}
              onClick={() => setActiveTab(key)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="foundry-auth-refresh-btn"
            onClick={() => void loadOverview()}
          >
            Refresh
          </button>
        </div>
      </div>

      <div className="foundry-auth-boundary-note" role="note">
        <strong>Identity boundary:</strong> Signed in to Foundry One as{" "}
        <code>{foundryUserEmail}</code> (workspace role: <code>{actorRole ?? "unknown"}</code>).
        Accounts below belong solely to the connected <code>{projectName}</code> Supabase
        project&apos;s <code>auth.users</code> directory and never grant Foundry workspace access.
      </div>

      {actionNotice ? (
        <p className="foundry-auth-notice" role="status">
          {actionNotice}
        </p>
      ) : null}
      {actionError ? (
        <p className="foundry-database-error" role="alert">
          {actionError}
        </p>
      ) : null}

      {activeTab === "directory" ? (
        <section className="foundry-auth-directory">
          <div className="foundry-auth-toolbar">
            <form className="foundry-auth-search-form" onSubmit={handleSearchSubmit}>
              <input
                value={searchDraft}
                onChange={(event) => setSearchDraft(event.target.value)}
                placeholder="Search email, name, phone, or UID"
                aria-label="Search managed users"
              />
              <button type="submit">Search</button>
              {appliedSearch ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchDraft("");
                    setAppliedSearch("");
                    setPage(1);
                  }}
                >
                  Clear
                </button>
              ) : null}
            </form>

            <div className="foundry-auth-filters">
              <label>
                <span>Status</span>
                <select
                  aria-label="Filter by user status"
                  value={statusFilter}
                  onChange={(event) => {
                    setStatusFilter(event.target.value as "all" | AuthUserStatus);
                    setPage(1);
                  }}
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active</option>
                  <option value="invited">Invited</option>
                  <option value="disabled">Banned / Disabled</option>
                </select>
              </label>

              <label>
                <span>Verification</span>
                <select
                  aria-label="Filter by verification state"
                  value={verificationFilter}
                  onChange={(event) => {
                    setVerificationFilter(event.target.value as "all" | "verified" | "unverified");
                    setPage(1);
                  }}
                >
                  <option value="all">All verification</option>
                  <option value="verified">Verified</option>
                  <option value="unverified">Unverified</option>
                </select>
              </label>

              <label>
                <span>Provider</span>
                <select
                  aria-label="Filter by auth provider"
                  value={providerFilter}
                  onChange={(event) => {
                    setProviderFilter(event.target.value);
                    setPage(1);
                  }}
                >
                  <option value="all">All providers</option>
                  {providerOptions.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="foundry-button foundry-button-primary"
                disabled={!actorCanManage || !capabilities?.createUser}
                title={
                  !actorCanManage
                    ? "Requires Owner, Admin, or Developer workspace role."
                    : !capabilities?.createUser
                      ? "Provider connection does not support creating users."
                      : undefined
                }
                onClick={() => setIsCreateOpen((open) => !open)}
              >
                {isCreateOpen ? "Close form" : "+ Create user"}
              </button>
            </div>
          </div>

          {isCreateOpen ? (
            <form className="foundry-auth-create-panel" onSubmit={handleCreateUser}>
              <div className="foundry-auth-create-header">
                <strong>Create managed application user</strong>
                <small>
                  Executes server-side via Supabase Admin API and writes an audit record.
                </small>
              </div>
              <div className="foundry-auth-form-grid">
                <label>
                  <span>Email *</span>
                  <input
                    type="email"
                    required
                    value={createEmail}
                    onChange={(event) => setCreateEmail(event.target.value)}
                    placeholder="user@company.com"
                  />
                </label>
                <label>
                  <span>Password (optional, min 6 chars)</span>
                  <input
                    type="password"
                    minLength={6}
                    value={createPassword}
                    onChange={(event) => setCreatePassword(event.target.value)}
                    placeholder="Leave blank to send invite later"
                  />
                </label>
                <label>
                  <span>Full name</span>
                  <input
                    value={createName}
                    onChange={(event) => setCreateName(event.target.value)}
                    placeholder="Display name"
                  />
                </label>
                <label>
                  <span>Phone (optional)</span>
                  <input
                    value={createPhone}
                    onChange={(event) => setCreatePhone(event.target.value)}
                    placeholder="+15551234567"
                  />
                </label>
                <label>
                  <span>App role (optional)</span>
                  <input
                    value={createRole}
                    onChange={(event) => setCreateRole(event.target.value)}
                    placeholder="authenticated"
                  />
                </label>
                <label className="foundry-auth-checkbox">
                  <input
                    type="checkbox"
                    checked={createEmailConfirm}
                    onChange={(event) => setCreateEmailConfirm(event.target.checked)}
                  />
                  <span>Mark email verified immediately</span>
                </label>
                <label className="foundry-auth-span-2">
                  <span>user_metadata (JSON)</span>
                  <textarea
                    rows={3}
                    value={createUserMetadataRaw}
                    onChange={(event) => setCreateUserMetadataRaw(event.target.value)}
                  />
                </label>
                <label className="foundry-auth-span-2">
                  <span>app_metadata (JSON)</span>
                  <textarea
                    rows={3}
                    value={createAppMetadataRaw}
                    onChange={(event) => setCreateAppMetadataRaw(event.target.value)}
                  />
                </label>
              </div>
              <div className="foundry-auth-create-actions">
                <button
                  type="button"
                  className="foundry-button foundry-button-secondary"
                  onClick={() => setIsCreateOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="foundry-button foundry-button-primary"
                  disabled={isMutating}
                >
                  {isMutating ? "Creating..." : "Create managed user"}
                </button>
              </div>
            </form>
          ) : null}

          <div className="foundry-auth-split">
            <div className="foundry-auth-table-panel">
              <div className="foundry-database-table-wrap foundry-auth-table-wrap">
                {isRefreshingUsers ? (
                  <p className="foundry-database-empty">Loading users...</p>
                ) : users.length === 0 ? (
                  <p className="foundry-database-empty">
                    No managed users matched the current search and filters.
                  </p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>User</th>
                        <th>Providers</th>
                        <th>Verification</th>
                        <th>Status</th>
                        <th>Created</th>
                        <th>Last sign-in</th>
                      </tr>
                    </thead>
                    <tbody>
                      {users.map((user) => {
                        const verified = isUserVerified(user);
                        const selected = user.id === selectedUserId;
                        return (
                          <tr
                            key={user.id}
                            className={selected ? "is-selected-row" : ""}
                            onClick={() => handleSelectUser(user.id)}
                          >
                            <td>
                              <button
                                type="button"
                                className="foundry-auth-user-btn"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  handleSelectUser(user.id);
                                }}
                              >
                                <strong>{user.email}</strong>
                                <small>{user.name ? `${user.name} · ${user.id}` : user.id}</small>
                              </button>
                            </td>
                            <td>
                              {(user.providers ?? ["email"]).map((prov) => (
                                <span key={prov} className="foundry-auth-chip">
                                  {prov}
                                </span>
                              ))}
                            </td>
                            <td>
                              <span
                                className={`foundry-auth-badge ${verified ? "is-ok" : "is-warn"}`}
                              >
                                {verified ? "Verified" : "Unverified"}
                              </span>
                            </td>
                            <td>
                              <span
                                className={`foundry-auth-badge ${
                                  user.status === "disabled"
                                    ? "is-danger"
                                    : user.status === "invited"
                                      ? "is-warn"
                                      : "is-ok"
                                }`}
                              >
                                {user.status === "disabled"
                                  ? "Banned"
                                  : user.status === "invited"
                                    ? "Invited"
                                    : "Active"}
                              </span>
                            </td>
                            <td>{formatUtcDate(user.createdAt)}</td>
                            <td>{formatUtcTimestamp(user.lastSignInAt)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="foundry-database-footer">
                <span>
                  Page {usersResult?.page ?? page}
                  {usersResult?.total !== undefined ? ` · ${usersResult.total} matching users` : ""}
                </span>
                <div>
                  <button
                    type="button"
                    disabled={page <= 1 || isRefreshingUsers}
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                  >
                    ← Prev
                  </button>
                  <button
                    type="button"
                    disabled={!usersResult?.hasNextPage || isRefreshingUsers}
                    onClick={() => setPage((current) => current + 1)}
                  >
                    Next →
                  </button>
                </div>
              </div>
            </div>

            <aside className="foundry-auth-inspector" aria-label="Managed user details">
              {!selectedUserId ? (
                <p className="foundry-database-empty">
                  Select a managed user to inspect profile metadata, linked providers, sessions, and
                  controls.
                </p>
              ) : isLoadingDetail && !userDetail ? (
                <p className="foundry-database-empty">Loading user detail...</p>
              ) : userDetail ? (
                <div className="foundry-auth-detail-stack">
                  <div className="foundry-auth-detail-head">
                    <div>
                      <h4>{userDetail.email}</h4>
                      <code>{userDetail.id}</code>
                    </div>
                    <span
                      className={`foundry-auth-badge ${
                        userDetail.status === "disabled"
                          ? "is-danger"
                          : userDetail.status === "invited"
                            ? "is-warn"
                            : "is-ok"
                      }`}
                    >
                      {userDetail.status === "disabled" ? "Banned" : userDetail.status}
                    </span>
                  </div>

                  <dl className="foundry-auth-facts">
                    <div>
                      <dt>Created</dt>
                      <dd>{formatUtcTimestamp(userDetail.createdAt)}</dd>
                    </div>
                    <div>
                      <dt>Last sign-in</dt>
                      <dd>{formatUtcTimestamp(userDetail.lastSignInAt)}</dd>
                    </div>
                    <div>
                      <dt>Email confirmed</dt>
                      <dd>{formatUtcTimestamp(userDetail.emailConfirmedAt)}</dd>
                    </div>
                    <div>
                      <dt>Banned until</dt>
                      <dd>{formatUtcTimestamp(userDetail.bannedUntil)}</dd>
                    </div>
                    <div>
                      <dt>App role / context</dt>
                      <dd>
                        {userDetail.permissionsContext?.appRole ??
                          userDetail.role ??
                          "authenticated"}
                        {userDetail.permissionsContext?.isSuperAdmin ? " · super_admin" : ""}
                        {userDetail.permissionsContext?.isAnonymous ? " · anonymous" : ""}
                      </dd>
                    </div>
                    <div>
                      <dt>Foundry permissions</dt>
                      <dd>
                        {actorRole} ({actorCanManage ? "auth.manage" : "read-only"}
                        {actorCanDelete ? ", destructive.execute" : ""})
                      </dd>
                    </div>
                  </dl>

                  <div className="foundry-auth-subcard">
                    <strong>Linked Providers & MFA Factors</strong>
                    {userDetail.identities.length === 0 ? (
                      <p className="foundry-auth-muted">No identity records returned.</p>
                    ) : (
                      <ul className="foundry-auth-list">
                        {userDetail.identities.map((identity) => (
                          <li key={identity.id}>
                            <span className="foundry-auth-chip">{identity.provider}</span>
                            <span>{identity.email ?? identity.providerUserId ?? identity.id}</span>
                            <small>Last sign-in: {formatUtcTimestamp(identity.lastSignInAt)}</small>
                          </li>
                        ))}
                      </ul>
                    )}
                    {userDetail.factors.length > 0 ? (
                      <p className="foundry-auth-muted">
                        MFA factors:{" "}
                        {userDetail.factors
                          .map((factor) => `${factor.factorType} (${factor.status})`)
                          .join(", ")}
                      </p>
                    ) : (
                      <p className="foundry-auth-muted">No enrolled MFA factors.</p>
                    )}
                  </div>

                  <div className="foundry-auth-subcard">
                    <div className="foundry-auth-subcard-row">
                      <strong>Active Sessions</strong>
                      {userDetail.sessions.status === "available" &&
                      userDetail.sessions.items.length > 0 ? (
                        <button
                          type="button"
                          className="foundry-auth-mini-btn is-danger"
                          disabled={isMutating || !actorCanManage || !capabilities?.sessionRevoke}
                          onClick={() =>
                            void runMutation(
                              { operation: "revoke-sessions", userId: userDetail.id },
                              `Revoked all sessions for ${userDetail.email}.`,
                              { refreshSelectedId: userDetail.id },
                            )
                          }
                        >
                          Revoke all sessions
                        </button>
                      ) : null}
                    </div>
                    {userDetail.sessions.status !== "available" ? (
                      <p className="foundry-auth-muted">
                        Unavailable: {userDetail.sessions.reason}
                      </p>
                    ) : userDetail.sessions.items.length === 0 ? (
                      <p className="foundry-auth-muted">No active sessions in auth.sessions.</p>
                    ) : (
                      <ul className="foundry-auth-list">
                        {userDetail.sessions.items.map((sess) => (
                          <li key={sess.id}>
                            <code>{sess.id.slice(0, 8)}...</code>
                            <span>
                              {sess.aal ?? "aal1"} · {sess.ip ?? "no IP"}
                            </span>
                            <small>
                              Refreshed: {formatUtcTimestamp(sess.refreshedAt ?? sess.updatedAt)}
                            </small>
                            <button
                              type="button"
                              className="foundry-auth-mini-btn"
                              disabled={
                                isMutating || !actorCanManage || !capabilities?.sessionRevoke
                              }
                              onClick={() =>
                                void runMutation(
                                  {
                                    operation: "revoke-sessions",
                                    userId: userDetail.id,
                                    sessionId: sess.id,
                                  },
                                  `Revoked session ${sess.id.slice(0, 8)}...`,
                                  { refreshSelectedId: userDetail.id },
                                )
                              }
                            >
                              Revoke
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <form className="foundry-auth-subcard" onSubmit={handleSaveProfile}>
                    <strong>Profile</strong>
                    <div className="foundry-auth-form-grid">
                      <label>
                        <span>Name</span>
                        <input
                          value={editName}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditName(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>Phone</span>
                        <input
                          value={editPhone}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditPhone(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>App role</span>
                        <input
                          value={editRole}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditRole(event.target.value)}
                        />
                      </label>
                    </div>
                    <button
                      type="submit"
                      className="foundry-auth-mini-btn"
                      disabled={!actorCanManage || !capabilities?.updateUser || isMutating}
                    >
                      Save profile
                    </button>
                  </form>

                  <form className="foundry-auth-subcard" onSubmit={handleChangeEmail}>
                    <strong>Email & Verification</strong>
                    <div className="foundry-auth-form-grid">
                      <label className="foundry-auth-span-2">
                        <span>Email address</span>
                        <input
                          type="email"
                          required
                          value={editEmail}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditEmail(event.target.value)}
                        />
                      </label>
                      <label className="foundry-auth-checkbox foundry-auth-span-2">
                        <input
                          type="checkbox"
                          checked={editEmailConfirm}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditEmailConfirm(event.target.checked)}
                        />
                        <span>Confirm changed email immediately</span>
                      </label>
                    </div>
                    <div className="foundry-auth-inline-actions">
                      <button
                        type="submit"
                        className="foundry-auth-mini-btn"
                        disabled={!actorCanManage || !capabilities?.updateUser || isMutating}
                      >
                        Change email
                      </button>
                      {!isUserVerified(userDetail) ? (
                        <button
                          type="button"
                          className="foundry-auth-mini-btn"
                          disabled={!actorCanManage || !capabilities?.verifyUser || isMutating}
                          onClick={() =>
                            void runMutation(
                              {
                                operation: "set-verification",
                                userId: userDetail.id,
                                emailConfirm: true,
                              },
                              `Verified email for ${userDetail.email}.`,
                              { refreshSelectedId: userDetail.id },
                            )
                          }
                        >
                          Mark email verified
                        </button>
                      ) : null}
                    </div>
                  </form>

                  <form className="foundry-auth-subcard" onSubmit={handleSetPassword}>
                    <strong>Password & Admin Reset Flows</strong>
                    <div className="foundry-auth-inline-form">
                      <input
                        type="password"
                        minLength={6}
                        value={newPassword}
                        disabled={!actorCanManage || isMutating}
                        onChange={(event) => setNewPassword(event.target.value)}
                        placeholder="Set new password (min 6 chars)"
                        aria-label="New managed user password"
                      />
                      <button
                        type="submit"
                        className="foundry-auth-mini-btn"
                        disabled={
                          !actorCanManage ||
                          !capabilities?.passwordReset ||
                          isMutating ||
                          newPassword.length < 6
                        }
                      >
                        Set password
                      </button>
                    </div>
                    <div className="foundry-auth-inline-form">
                      <select
                        aria-label="Admin email flow type"
                        value={recoveryType}
                        disabled={!actorCanManage || isMutating}
                        onChange={(event) =>
                          setRecoveryType(event.target.value as AuthRecoveryActionInput["type"])
                        }
                      >
                        <option value="recovery">Password recovery email</option>
                        <option value="magiclink">Magic link / OTP email</option>
                        <option value="verification">Resend verification email</option>
                        <option value="invite">Send invite email</option>
                      </select>
                      <button
                        type="button"
                        className="foundry-auth-mini-btn"
                        disabled={!actorCanManage || !capabilities?.passwordReset || isMutating}
                        onClick={() => void handleSendRecovery()}
                      >
                        Send via Supabase
                      </button>
                    </div>
                  </form>

                  <form className="foundry-auth-subcard" onSubmit={handleSaveMetadata}>
                    <strong>Metadata (JSON)</strong>
                    <div className="foundry-auth-form-grid">
                      <label className="foundry-auth-span-2">
                        <span>user_metadata</span>
                        <textarea
                          rows={4}
                          value={editUserMetadataRaw}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditUserMetadataRaw(event.target.value)}
                        />
                      </label>
                      <label className="foundry-auth-span-2">
                        <span>app_metadata</span>
                        <textarea
                          rows={4}
                          value={editAppMetadataRaw}
                          disabled={!actorCanManage || isMutating}
                          onChange={(event) => setEditAppMetadataRaw(event.target.value)}
                        />
                      </label>
                    </div>
                    <button
                      type="submit"
                      className="foundry-auth-mini-btn"
                      disabled={!actorCanManage || !capabilities?.metadataEdit || isMutating}
                    >
                      Save metadata
                    </button>
                  </form>

                  <div className="foundry-auth-subcard foundry-auth-danger-zone">
                    <strong>Access Restriction & Deletion</strong>
                    <div className="foundry-auth-inline-form">
                      {userDetail.status === "disabled" ? (
                        <button
                          type="button"
                          className="foundry-auth-mini-btn"
                          disabled={!actorCanManage || !capabilities?.banUser || isMutating}
                          onClick={() =>
                            void runMutation(
                              { operation: "unban-user", userId: userDetail.id },
                              `Removed ban for ${userDetail.email}.`,
                              { refreshSelectedId: userDetail.id },
                            )
                          }
                        >
                          Restore / Unban user
                        </button>
                      ) : (
                        <>
                          <select
                            aria-label="Ban duration"
                            value={banDuration}
                            disabled={!actorCanManage || isMutating}
                            onChange={(event) => setBanDuration(event.target.value)}
                          >
                            <option value="24h">Ban 24 hours</option>
                            <option value="168h">Ban 7 days</option>
                            <option value="720h">Ban 30 days</option>
                            <option value="876000h">Ban indefinitely (~100y)</option>
                          </select>
                          <button
                            type="button"
                            className="foundry-auth-mini-btn is-danger"
                            disabled={!actorCanManage || !capabilities?.banUser || isMutating}
                            onClick={() =>
                              void runMutation(
                                {
                                  operation: "ban-user",
                                  userId: userDetail.id,
                                  banDuration,
                                },
                                `Banned ${userDetail.email} (${banDuration}).`,
                                { refreshSelectedId: userDetail.id },
                              )
                            }
                          >
                            Ban user
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        className="foundry-auth-mini-btn is-danger"
                        disabled={!actorCanDelete || !capabilities?.deleteUser || isMutating}
                        title={
                          !actorCanDelete
                            ? "Requires Owner or Admin workspace role (destructive.execute)."
                            : undefined
                        }
                        onClick={() => void handlePrepareDelete()}
                      >
                        Delete user
                      </button>
                    </div>

                    {deleteChallenge && deleteChallenge.userId === userDetail.id ? (
                      <form className="foundry-auth-confirm-box" onSubmit={handleConfirmDelete}>
                        <p>
                          Permanent deletion removes <strong>{deleteChallenge.email}</strong> (
                          <code>{deleteChallenge.userId}</code>) from Supabase Auth. Challenge
                          expires {formatUtcTimestamp(deleteChallenge.challenge.expiresAt)}.
                        </p>
                        <div className="foundry-auth-inline-form">
                          <input
                            required
                            value={deleteChallenge.typedEmail}
                            onChange={(event) =>
                              setDeleteChallenge({
                                ...deleteChallenge,
                                typedEmail: event.target.value,
                              })
                            }
                            placeholder={`Type ${deleteChallenge.email} to confirm`}
                            aria-label="Confirm email to delete managed user"
                          />
                          <button
                            type="submit"
                            className="foundry-auth-mini-btn is-danger"
                            disabled={isMutating}
                          >
                            Confirm delete
                          </button>
                          <button
                            type="button"
                            className="foundry-auth-mini-btn"
                            onClick={() => setDeleteChallenge(undefined)}
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </aside>
          </div>
        </section>
      ) : null}

      {activeTab === "providers" ? (
        <section className="foundry-auth-providers">
          {overview?.config.status !== "available" ? (
            <div className="foundry-auth-unavailable-card">
              <strong>
                Auth provider configuration is {overview?.config.status ?? "unavailable"}
              </strong>
              <p>
                {overview?.config.reason ??
                  "Add a Supabase Management API token to inspect OAuth providers and auth health."}
              </p>
            </div>
          ) : (
            <>
              <div className="foundry-auth-kpi-strip">
                <div>
                  <span>Enabled providers</span>
                  <strong>{posture.availableProviderCount}</strong>
                </div>
                <div>
                  <span>Misconfigured</span>
                  <strong>{posture.misconfiguredProviderCount}</strong>
                </div>
                <div>
                  <span>Site URL</span>
                  <strong>{overview.config.siteUrl ?? "Unset"}</strong>
                </div>
                <div>
                  <span>Mailer confirm</span>
                  <strong>
                    {overview.config.mailerAutoconfirm ? "Auto-confirm" : "Verification required"}
                  </strong>
                </div>
              </div>

              {overview.config.healthIssues.length > 0 ? (
                <div className="foundry-auth-issues">
                  <h4>Configuration health & misconfiguration checks</h4>
                  <ul>
                    {overview.config.healthIssues.map((issue) => (
                      <li key={issue.code} className={`is-${issue.severity}`}>
                        <span className="foundry-auth-badge">{issue.severity}</span>
                        <div>
                          <strong>{issue.title}</strong>
                          <p>{issue.detail}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="foundry-database-table-wrap foundry-auth-config-table">
                <table>
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Category</th>
                      <th>State</th>
                      <th>Configuration notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.config.providers.map((item) => (
                      <tr key={item.id}>
                        <td>{item.name}</td>
                        <td>{item.category}</td>
                        <td>
                          <span
                            className={`foundry-auth-badge ${
                              item.misconfigured ? "is-danger" : item.enabled ? "is-ok" : "is-muted"
                            }`}
                          >
                            {item.misconfigured
                              ? "Misconfigured"
                              : item.enabled
                                ? "Enabled"
                                : "Disabled"}
                          </span>
                        </td>
                        <td>{item.issues[0] ?? item.details ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      ) : null}

      {activeTab === "analytics" ? (
        <section className="foundry-auth-analytics">
          {!overview?.analytics ? (
            <p className="foundry-database-empty">
              Auth analytics are unavailable for this provider.
            </p>
          ) : (
            <>
              <div className="foundry-auth-kpi-strip">
                <div>
                  <span>Total managed users</span>
                  <strong>{overview.analytics.totalUsers ?? "—"}</strong>
                  <small>
                    {overview.analytics.activeUsers ?? 0} active ·{" "}
                    {overview.analytics.disabledUsers ?? 0} banned
                  </small>
                </div>
                <div>
                  <span>Verification rate</span>
                  <strong>
                    {posture.verificationRatePercent !== null
                      ? `${posture.verificationRatePercent}%`
                      : "—"}
                  </strong>
                  <small>{overview.analytics.verifiedUsers ?? 0} verified</small>
                </div>
                <div>
                  <span>Signups (24h / 7d / 30d)</span>
                  <strong>
                    {overview.analytics.signups24h ?? "—"} / {overview.analytics.signups7d ?? "—"} /{" "}
                    {overview.analytics.signups30d ?? "—"}
                  </strong>
                  <small>UTC window</small>
                </div>
                <div>
                  <span>Active sign-ins (24h / 7d / 30d)</span>
                  <strong>
                    {overview.analytics.activeSignIns24h ?? "—"} /{" "}
                    {overview.analytics.activeSignIns7d ?? "—"} /{" "}
                    {overview.analytics.activeSignIns30d ?? "—"}
                  </strong>
                  <small>
                    Sessions:{" "}
                    {overview.analytics.activeSessions !== null &&
                    overview.analytics.activeSessions !== undefined
                      ? overview.analytics.activeSessions
                      : "Unavailable"}
                  </small>
                </div>
              </div>

              <div className="foundry-auth-analytics-grid">
                <div className="foundry-auth-subcard">
                  <strong>Provider distribution</strong>
                  {overview.analytics.providerDistribution.length === 0 ? (
                    <p className="foundry-auth-muted">No provider identity distribution data.</p>
                  ) : (
                    <div className="foundry-auth-bars">
                      {overview.analytics.providerDistribution.map((item) => (
                        <div key={item.provider} className="foundry-auth-bar-row">
                          <span>{item.provider}</span>
                          <div className="foundry-auth-bar-track">
                            <div
                              className="foundry-auth-bar-fill"
                              style={{ width: `${Math.max(2, item.percentage)}%` }}
                            />
                          </div>
                          <small>
                            {item.users} ({item.percentage}%)
                          </small>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="foundry-auth-subcard">
                  <strong>14-day Signup & Login Activity (UTC)</strong>
                  <div className="foundry-database-table-wrap foundry-auth-series-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Signups</th>
                          <th>Sign-ins</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.analytics.dailyActivity.map((point) => (
                          <tr key={point.date}>
                            <td>{point.date}</td>
                            <td>{point.signups}</td>
                            <td>{point.signIns}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <div className="foundry-auth-subcard">
                <strong>Stored Foundry metric snapshots ({overview.snapshots.length})</strong>
                {overview.snapshots.length === 0 ? (
                  <p className="foundry-auth-muted">No historical metric snapshots captured yet.</p>
                ) : (
                  <div className="foundry-database-table-wrap foundry-auth-series-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Metric</th>
                          <th>Value</th>
                          <th>Captured (UTC)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.snapshots.map((snap, index) => (
                          <tr key={`${snap.metricName}-${snap.capturedAt}-${index}`}>
                            <td>{snap.metricName}</td>
                            <td>
                              {snap.value}
                              {snap.unit ? ` ${snap.unit}` : ""}
                            </td>
                            <td>{formatUtcTimestamp(snap.capturedAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {overview.analytics.notes.length > 0 ? (
                <ul className="foundry-auth-notes">
                  {overview.analytics.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
