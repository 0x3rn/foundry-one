"use client";

import { useEffect, useMemo, useState } from "react";
import { capabilityIsAvailable, filterItems, paginateItems, type CapabilityKey } from "@foundry/ui";
import { SupabaseConnectionWizard } from "@/components/supabase-connection-wizard";
import { FirebaseConnectionWizard } from "@/components/firebase-connection-wizard";
import { AuthManager } from "@/components/auth-manager";
import { AlertsCenter } from "@/components/alerts-center";
import { AnalyticsCenter } from "@/components/analytics-center";
import { EnvironmentComparison } from "@/components/environment-comparison";
import { AutomationSettings } from "@/components/automation-settings";
import { AiDiagnosticsPanel } from "@/components/ai-diagnostics-panel";
import { DatabaseExplorer } from "@/components/database-explorer";
import { FirestoreExplorer } from "@/components/firestore-explorer";
import { RealtimeDatabaseExplorer } from "@/components/realtime-database-explorer";
import type { CommandPaletteAction } from "@/lib/alerts-search";
import { ObservabilityCenter } from "@/components/observability-center";
import { SecurityCenter } from "@/components/security-center";
import { StorageManager } from "@/components/storage-manager";
import {
  buildControlCenterSummary,
  formatBytes,
  formatConnectionState,
  formatCount,
  formatMetricForProject,
  getProjectCapabilities,
  getProjectConnectionState,
  type ControlCenterData,
} from "@/lib/control-center";

interface DashboardShellProps {
  user: { name: string; email: string };
  workspaceId?: string;
  projectId?: string;
  controlCenter: ControlCenterData;
}

interface NavigationItem {
  label: string;
  key: string;
  capability?: CapabilityKey;
  status?: string;
}

interface ProjectRow {
  id: string;
  name: string;
  provider: string;
  environment: string;
  status: string;
}

const navigationGroups: Array<{ label: string; items: NavigationItem[] }> = [
  { label: "Command", items: [{ label: "Overview", key: "overview" }] },
  {
    label: "Estate",
    items: [
      { label: "Projects", key: "projects", status: "Empty" },
      { label: "Environments", key: "environments" },
    ],
  },
  {
    label: "Surface",
    items: [
      { label: "Database", key: "database", capability: "database" },
      { label: "Authentication", key: "authentication", capability: "authentication" },
      { label: "Storage", key: "storage", capability: "storage" },
      { label: "Functions", key: "functions", capability: "functions" },
    ],
  },
  {
    label: "Signals",
    items: [
      { label: "Observability", key: "observability", capability: "observability" },
      { label: "Security", key: "security", capability: "security" },
      { label: "Analytics", key: "analytics", capability: "analytics" },
      { label: "Alerts", key: "alerts", capability: "alerts" },
      { label: "AI Assistant", key: "ai" },
    ],
  },
  { label: "System", items: [{ label: "Settings", key: "settings" }] },
];

const featureCards: Array<{
  eyebrow: string;
  title: string;
  detail: string;
  capability: CapabilityKey;
  accent: string;
}> = [
  {
    eyebrow: "01 / relational",
    title: "Database",
    detail: "Tables, SQL Studio, schema changes",
    capability: "database",
    accent: "teal",
  },
  {
    eyebrow: "02 / identity",
    title: "Authentication",
    detail: "Users, sessions, policies",
    capability: "authentication",
    accent: "violet",
  },
  {
    eyebrow: "03 / files",
    title: "Storage",
    detail: "Buckets, files, signed access",
    capability: "storage",
    accent: "orange",
  },
  {
    eyebrow: "04 / runtime",
    title: "Functions",
    detail: "Deployments, logs, runtime health",
    capability: "functions",
    accent: "blue",
  },
];

function initials(name: string): string {
  return name
    .split(" ")
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

function formatDateOnly(value: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(value);
}

export function DashboardShell({
  user,
  workspaceId,
  projectId,
  controlCenter,
}: DashboardShellProps) {
  const [isNavOpen, setIsNavOpen] = useState(false);
  const [isCommandOpen, setIsCommandOpen] = useState(false);
  const [isDark, setIsDark] = useState(false);
  const [now, setNow] = useState(0);
  const [projectQuery, setProjectQuery] = useState("");
  const [projectPage, setProjectPage] = useState(1);
  const [projectFilter, setProjectFilter] = useState<"all" | "ready">("all");
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [wizardProvider, setWizardProvider] = useState<"supabase" | "firebase">("supabase");
  const [renewalConnectionId, setRenewalConnectionId] = useState<string | undefined>();
  const [selectedProjectId, setSelectedProjectId] = useState(projectId);
  const [firebaseDataMode, setFirebaseDataMode] = useState<"firestore" | "realtime">("firestore");
  const [activeNav, setActiveNav] = useState<
    | "overview"
    | "database"
    | "authentication"
    | "storage"
    | "functions"
    | "observability"
    | "security"
    | "analytics"
    | "alerts"
    | "environments"
    | "settings"
    | "ai"
  >("overview");
  const [commandQuery, setCommandQuery] = useState("");
  const [searchResults, setSearchResults] = useState<
    readonly {
      readonly id: string;
      readonly category: string;
      readonly title: string;
      readonly subtitle: string;
      readonly projectId?: string;
      readonly surface: "overview" | "database" | "security" | "alerts";
    }[]
  >([]);
  const [commandActions, setCommandActions] = useState<readonly CommandPaletteAction[]>([]);
  const [activeProjectSurface, setActiveProjectSurface] = useState<
    "database" | "authentication" | "storage" | "functions" | "observability" | "security"
  >("database");

  const summary = useMemo(() => buildControlCenterSummary(controlCenter), [controlCenter]);
  const selectedProject = useMemo(
    () =>
      controlCenter.projects.find((project) => project.id === selectedProjectId) ??
      controlCenter.projects[0],
    [controlCenter.projects, selectedProjectId],
  );
  const capabilities = useMemo(() => getProjectCapabilities(selectedProject), [selectedProject]);
  const projectRows = useMemo<ProjectRow[]>(
    () =>
      controlCenter.projects.map((project) => {
        const connection = project.connections[0];
        return {
          id: project.id,
          name: project.name,
          provider: connection?.provider === "supabase" ? "Supabase" : "Firebase",
          environment: project.environment,
          status: formatConnectionState(getProjectConnectionState(project)),
        };
      }),
    [controlCenter.projects],
  );
  const capabilityRows: Array<[string, boolean | undefined]> = [
    [
      "Database",
      Boolean(capabilities.database || capabilities.relationalDatabase || capabilities.sql),
    ],
    ["Auth", Boolean(capabilities.authentication || capabilities.auth)],
    ["Storage", capabilities.storage],
    ["Functions", capabilities.functions],
    [
      "Observability",
      Boolean(capabilities.observability || capabilities.logs || capabilities.metrics),
    ],
    ["Security", capabilities.security],
  ];
  const selectedConnection = selectedProject?.connections[0];
  const tokenExpiry = selectedConnection?.managementApiTokenExpiresAt
    ? new Date(selectedConnection.managementApiTokenExpiresAt)
    : undefined;
  const tokenDaysRemaining =
    tokenExpiry && now > 0 ? Math.ceil((tokenExpiry.getTime() - now) / 86_400_000) : undefined;
  const tokenNeedsAttention =
    tokenDaysRemaining !== undefined && (tokenDaysRemaining <= 7 || tokenDaysRemaining < 0);

  useEffect(() => {
    const storedTheme = window.localStorage.getItem("foundry-theme");
    const nextIsDark = storedTheme
      ? storedTheme === "dark"
      : window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = nextIsDark ? "dark" : "light";

    const timeoutId = window.setTimeout(() => {
      setIsDark(nextIsDark);
      setNow(Date.now());
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, []);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setIsCommandOpen(true);
      }
      if (event.key === "Escape") {
        setIsCommandOpen(false);
        setIsNavOpen(false);
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  useEffect(() => {
    if (!isCommandOpen) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: commandQuery });
      if (workspaceId) params.set("workspaceId", workspaceId);
      fetch(`/api/search?${params.toString()}`)
        .then(async (res) => {
          const json = (await res.json()) as {
            readonly data?: {
              readonly results?: typeof searchResults;
              readonly actions?: readonly CommandPaletteAction[];
            };
          };
          if (!active || !res.ok || !json.data) return;
          setSearchResults(json.data.results ?? []);
          setCommandActions(json.data.actions ?? []);
        })
        .catch(() => {
          // Keep static fallback controls if search request fails.
        });
    }, 120);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [commandQuery, isCommandOpen, workspaceId]);

  function toggleTheme() {
    const nextIsDark = !isDark;
    setIsDark(nextIsDark);
    document.documentElement.dataset.theme = nextIsDark ? "dark" : "light";
    window.localStorage.setItem("foundry-theme", nextIsDark ? "dark" : "light");
  }

  const filteredProjects = useMemo(() => {
    const searched = filterItems(
      projectRows,
      projectQuery,
      (project) => `${project.name} ${project.provider}`,
    );
    return projectFilter === "ready"
      ? searched.filter((project) => project.status === "Healthy")
      : searched;
  }, [projectFilter, projectQuery, projectRows]);
  const paginatedProjects = useMemo(
    () => paginateItems(filteredProjects, projectPage, 5),
    [filteredProjects, projectPage],
  );

  function changeProjectQuery(query: string) {
    setProjectQuery(query);
    setProjectPage(1);
  }

  return (
    <div className="foundry-app">
      <div
        className={`foundry-scrim ${isNavOpen ? "is-visible" : ""}`}
        onClick={() => setIsNavOpen(false)}
      />
      <aside className={`foundry-sidebar ${isNavOpen ? "is-open" : ""}`}>
        <div className="foundry-brand">
          <div className="foundry-mark" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div>
            <p className="foundry-brand-name">Foundry One</p>
            <p className="foundry-brand-kicker">Control plane</p>
          </div>
          <button
            className="foundry-icon-button foundry-mobile-close"
            type="button"
            onClick={() => setIsNavOpen(false)}
            aria-label="Close navigation"
          >
            ×
          </button>
        </div>

        <button
          className="foundry-workspace-switcher"
          type="button"
          onClick={() => setIsCommandOpen(true)}
        >
          <span className="foundry-workspace-symbol">F</span>
          <span className="foundry-switcher-copy">
            <span className="foundry-switcher-label">Workspace</span>
            <strong>{controlCenter.workspace.name}</strong>
          </span>
          <span className="foundry-chevron">⌄</span>
        </button>

        <nav className="foundry-nav" aria-label="Main navigation">
          {navigationGroups.map((group) => (
            <div className="foundry-nav-group" key={group.label}>
              <p className="foundry-nav-label">{group.label}</p>
              {group.items.map((item) => {
                const securityReady =
                  item.key === "security" &&
                  Boolean(
                    capabilities.security ||
                    capabilities.database ||
                    capabilities.storage ||
                    capabilities.authentication,
                  );
                const obsReady =
                  (item.key === "functions" || item.key === "observability") &&
                  Boolean(
                    capabilities.functions ||
                    capabilities.observability ||
                    capabilities.logs ||
                    capabilities.metrics ||
                    capabilities.database,
                  );
                const analyticsReady =
                  item.key === "analytics" &&
                  Boolean(capabilities.analytics || summary.totalProjects > 0);
                const alertsReady = item.key === "alerts" && Boolean(workspaceId);
                const isUnsupported =
                  item.capability &&
                  !securityReady &&
                  !obsReady &&
                  !analyticsReady &&
                  !alertsReady &&
                  !capabilityIsAvailable(capabilities, item.capability);
                const isActive = item.key === activeNav;
                return (
                  <button
                    className={`foundry-nav-item ${isActive ? "is-active" : ""} ${isUnsupported ? "is-disabled" : ""}`}
                    key={item.key}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    aria-disabled={isUnsupported}
                    onClick={() => {
                      if (isUnsupported) return;
                      if (item.key === "overview") {
                        setActiveNav("overview");
                      } else if (item.key === "database") {
                        setActiveNav("database");
                        setActiveProjectSurface("database");
                      } else if (item.key === "authentication") {
                        setActiveNav("authentication");
                        setActiveProjectSurface("authentication");
                      } else if (item.key === "storage") {
                        setActiveNav("storage");
                        setActiveProjectSurface("storage");
                      } else if (item.key === "functions") {
                        setActiveNav("functions");
                        setActiveProjectSurface("functions");
                      } else if (item.key === "observability") {
                        setActiveNav("observability");
                        setActiveProjectSurface("observability");
                      } else if (item.key === "security") {
                        setActiveNav("security");
                        setActiveProjectSurface("security");
                      } else if (item.key === "analytics") {
                        setActiveNav("analytics");
                      } else if (item.key === "alerts") {
                        setActiveNav("alerts");
                      } else if (item.key === "environments") {
                        setActiveNav("environments");
                      } else if (item.key === "settings") {
                        setActiveNav("settings");
                      } else if (item.key === "ai") {
                        setActiveNav("ai");
                      }
                      setIsNavOpen(false);
                    }}
                  >
                    <span className={`foundry-nav-glyph glyph-${item.key}`} aria-hidden="true" />
                    <span>{item.label}</span>
                    {item.status || item.key === "projects" ? (
                      <span className="foundry-nav-status">
                        {item.key === "projects" ? summary.totalProjects : item.status}
                      </span>
                    ) : null}
                    {isUnsupported ? (
                      <span
                        className="foundry-nav-lock"
                        aria-label="Unavailable until a project is connected"
                      >
                        ·
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="foundry-sidebar-footer">
          <div className="foundry-connection-status">
            <span className="foundry-status-dot" />
            <span>
              <strong>Control plane online</strong>
              <small>
                {summary.totalProjects === 0
                  ? "Awaiting first project"
                  : `${summary.connectedProjects} of ${summary.totalProjects} connected`}
              </small>
            </span>
          </div>
          <p className="foundry-version">Foundry One / 0.1.0</p>
        </div>
      </aside>

      <main className="foundry-main">
        <header className="foundry-topbar">
          <button
            className="foundry-menu-button foundry-icon-button"
            type="button"
            onClick={() => setIsNavOpen(true)}
            aria-label="Open navigation"
          >
            <span />
            <span />
            <span />
          </button>
          <div className="foundry-breadcrumbs" aria-label="Breadcrumb">
            <span>{controlCenter.workspace.name}</span>
            <span>/</span>
            <strong>Overview</strong>
          </div>
          <div className="foundry-topbar-actions">
            <button
              className="foundry-search-trigger"
              type="button"
              onClick={() => setIsCommandOpen(true)}
            >
              <span className="foundry-search-icon" aria-hidden="true" />
              <span>Search anything</span>
              <kbd>⌘ K</kbd>
            </button>
            <button
              className="foundry-icon-button"
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
            >
              <span
                className={`foundry-theme-icon ${isDark ? "is-moon" : "is-sun"}`}
                aria-hidden="true"
              />
            </button>
            <button
              className="foundry-avatar"
              type="button"
              onClick={() => setIsCommandOpen(true)}
              aria-label={`Open ${user.name} account menu`}
            >
              {initials(user.name)}
            </button>
          </div>
        </header>

        <div className="foundry-content">
          {activeNav === "analytics" ? (
            <section className="foundry-panel" aria-label="Workspace analytics">
              <AnalyticsCenter
                workspaceId={workspaceId}
                onSelectProject={(id) => {
                  setSelectedProjectId(id);
                  setActiveNav("overview");
                }}
              />
            </section>
          ) : null}
          {activeNav === "alerts" ? (
            <section className="foundry-panel" aria-label="Workspace alerts">
              <AlertsCenter workspaceId={workspaceId} />
            </section>
          ) : null}
          {activeNav === "environments" ? (
            <section className="foundry-panel" aria-label="Cross-provider environments">
              <EnvironmentComparison workspaceId={workspaceId} />
            </section>
          ) : null}
          {activeNav === "settings" ? (
            <section className="foundry-panel" aria-label="Workspace automation settings">
              <AutomationSettings workspaceId={workspaceId} />
            </section>
          ) : null}
          {activeNav === "ai" ? (
            <section className="foundry-panel" aria-label="AI diagnostics assistant">
              <AiDiagnosticsPanel
                workspaceId={workspaceId}
                projectId={selectedProject?.id}
                projectName={selectedProject?.name}
              />
            </section>
          ) : null}
          <section className="foundry-page-heading">
            <div>
              <p className="foundry-overline">Control center / workspace overview</p>
              <h1>One view of your backend estate.</h1>
              <p className="foundry-lede">
                A calm control room for the systems that keep your products moving.
              </p>
            </div>
            <div className="foundry-heading-actions">
              <button
                className="foundry-button foundry-button-secondary"
                type="button"
                onClick={() => setIsWizardOpen(true)}
              >
                <span className="foundry-button-plus">+</span> Connect backend
              </button>
              <button
                className="foundry-button foundry-button-primary"
                type="button"
                onClick={() => setIsCommandOpen(true)}
              >
                Open command palette <span className="foundry-button-arrow">↗</span>
              </button>
            </div>
          </section>

          <section className="foundry-readiness-grid" aria-label="Control plane status">
            <div className="foundry-readiness-card">
              <div className="foundry-readiness-orbit" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <div className="foundry-readiness-copy">
                <p className="foundry-card-eyebrow">
                  Control plane / {summary.health === "attention" ? "attention" : "ready"}
                </p>
                <h2>
                  {summary.totalProjects === 0
                    ? "Your workspace is clear."
                    : `${summary.connectedProjects} project${summary.connectedProjects === 1 ? " is" : "s are"} in view.`}
                </h2>
                <p>
                  {summary.totalProjects === 0
                    ? "Connect a Supabase or Firebase project to bring its operational surfaces into this room."
                    : "Connection health, capability gaps, findings, and stored metrics stay visible from one calm control room."}
                </p>
                <button
                  className="foundry-inline-link"
                  type="button"
                  onClick={() => setIsWizardOpen(true)}
                >
                  See what you can connect <span>→</span>
                </button>
              </div>
              <div className="foundry-readiness-index">01</div>
            </div>
            <div className="foundry-signal-card">
              <div className="foundry-signal-header">
                <span className="foundry-card-eyebrow">System signal</span>
                <span className="foundry-signal-live">
                  <i /> LIVE
                </span>
              </div>
              <div className="foundry-signal-line" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
                <span />
                <span />
                <span />
              </div>
              <div className="foundry-signal-footer">
                <strong>{summary.connectedProjects}</strong>
                <span>
                  projects connected
                  <br />
                  <em>
                    {summary.totalProjects === 0
                      ? "no signal to measure yet"
                      : `${summary.providerCounts.supabase} Supabase / ${summary.providerCounts.firebase} Firebase`}
                  </em>
                </span>
              </div>
            </div>
          </section>

          <section className="foundry-stat-grid" aria-label="Workspace summary">
            {[
              [
                "Connected projects",
                formatCount(summary.connectedProjects),
                `${summary.totalProjects} total in workspace`,
              ],
              [
                "Open findings",
                formatCount(summary.openFindings),
                summary.openFindings ? "Needs a closer look" : "Security checks appear here",
              ],
              [
                "Recent events",
                formatCount(controlCenter.activity.length),
                summary.recentErrors
                  ? `${summary.recentErrors} need attention`
                  : "No failed actions recorded",
              ],
              [
                "Workspace health",
                summary.health === "awaiting" ? "—" : summary.health,
                summary.health === "awaiting"
                  ? "Connect a project to score it"
                  : "Based on connection state and activity",
              ],
            ].map(([label, value, detail], index) => (
              <div className={`foundry-stat-card stat-accent-${index + 1}`} key={label}>
                <p>{label}</p>
                <strong>{value}</strong>
                <span>{detail}</span>
              </div>
            ))}
          </section>

          <div className="foundry-section-grid">
            <section className="foundry-panel foundry-projects-panel">
              <div className="foundry-panel-header">
                <div>
                  <p className="foundry-card-eyebrow">Your estate</p>
                  <h2>Projects</h2>
                </div>
                <button
                  className="foundry-text-button"
                  type="button"
                  onClick={() => setIsCommandOpen(true)}
                >
                  View all <span>↗</span>
                </button>
              </div>
              <div className="foundry-table-toolbar">
                <label className="foundry-table-search">
                  <span className="foundry-search-icon" aria-hidden="true" />
                  <input
                    value={projectQuery}
                    onChange={(event) => changeProjectQuery(event.target.value)}
                    placeholder="Filter projects"
                    aria-label="Filter projects"
                  />
                </label>
                <div className="foundry-filter-pills" role="group" aria-label="Project filters">
                  <button
                    className={projectFilter === "all" ? "is-selected" : ""}
                    type="button"
                    onClick={() => setProjectFilter("all")}
                  >
                    All
                  </button>
                  <button
                    className={projectFilter === "ready" ? "is-selected" : ""}
                    type="button"
                    onClick={() => setProjectFilter("ready")}
                  >
                    Ready
                  </button>
                </div>
              </div>
              {paginatedProjects.items.length === 0 ? (
                <div className="foundry-empty-state">
                  <div className="foundry-empty-icon" aria-hidden="true">
                    <span />
                    <span />
                  </div>
                  <h3>No projects in this workspace.</h3>
                  <p>
                    Your connected backends will appear here with health, provider, and environment
                    context.
                  </p>
                  <button
                    className="foundry-button foundry-button-secondary"
                    type="button"
                    onClick={() => setIsWizardOpen(true)}
                  >
                    Connect your first project <span>→</span>
                  </button>
                </div>
              ) : (
                <div className="foundry-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Project</th>
                        <th>Provider</th>
                        <th>Environment</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paginatedProjects.items.map((project) => (
                        <tr key={project.id}>
                          <td>
                            <button
                              className="foundry-project-row-button"
                              type="button"
                              onClick={() => setSelectedProjectId(project.id)}
                            >
                              {project.name}
                            </button>
                          </td>
                          <td>{project.provider}</td>
                          <td>{project.environment}</td>
                          <td>{project.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="foundry-pagination">
                <span>{paginatedProjects.state.total} projects</span>
                <div>
                  <button
                    type="button"
                    disabled={paginatedProjects.state.page === 1}
                    onClick={() => setProjectPage((page) => Math.max(1, page - 1))}
                    aria-label="Previous page"
                  >
                    ←
                  </button>
                  <span>
                    Page {paginatedProjects.state.page} / {paginatedProjects.state.pageCount}
                  </span>
                  <button
                    type="button"
                    disabled={paginatedProjects.state.page === paginatedProjects.state.pageCount}
                    onClick={() =>
                      setProjectPage((page) =>
                        Math.min(paginatedProjects.state.pageCount, page + 1),
                      )
                    }
                    aria-label="Next page"
                  >
                    →
                  </button>
                </div>
              </div>
            </section>
            <section className="foundry-panel foundry-activity-panel">
              <div className="foundry-panel-header">
                <div>
                  <p className="foundry-card-eyebrow">Workspace pulse</p>
                  <h2>Activity</h2>
                </div>
                <span className="foundry-panel-more">•••</span>
              </div>
              {controlCenter.activity.length === 0 ? (
                <div className="foundry-activity-empty">
                  <div className="foundry-activity-line" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                  <h3>Nothing has moved yet.</h3>
                  <p>
                    Actions, connections, and security events will collect here as your estate comes
                    online.
                  </p>
                  <button
                    className="foundry-inline-link"
                    type="button"
                    onClick={() => setIsWizardOpen(true)}
                  >
                    Connect a backend <span>→</span>
                  </button>
                </div>
              ) : (
                <div className="foundry-activity-list">
                  {controlCenter.activity.slice(0, 5).map((event) => (
                    <div className="foundry-activity-item" key={event.id}>
                      <span
                        className={`foundry-activity-dot ${event.result.toLowerCase() === "success" ? "is-success" : "is-warning"}`}
                      />
                      <div>
                        <strong>{event.action.replaceAll("_", " ")}</strong>
                        <span>
                          {event.resourceType} · {event.result}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {selectedProject ? (
            <section
              className="foundry-panel foundry-project-focus"
              aria-label="Selected project control center"
            >
              <div className="foundry-panel-header">
                <div>
                  <p className="foundry-card-eyebrow">Project control center</p>
                  <h2>{selectedProject.name}</h2>
                </div>
                <span className="foundry-project-tag">{selectedProject.environment}</span>
              </div>
              <div className="foundry-project-focus-grid">
                <div className="foundry-project-health">
                  <span className="foundry-card-eyebrow">Connection health</span>
                  <strong>
                    {formatConnectionState(getProjectConnectionState(selectedProject))}
                  </strong>
                  <p>
                    {selectedProject.connections[0]?.lastCheckedAt
                      ? `Last checked ${formatDateTime(selectedProject.connections[0].lastCheckedAt)}`
                      : "This connection has not completed a health check yet."}
                  </p>
                </div>
                <div className="foundry-project-metric">
                  <span>Users</span>
                  <strong>
                    {formatCount(
                      formatMetricForProject(selectedProject, [
                        "auth.users",
                        "users",
                        "total_users",
                      ]),
                    )}
                  </strong>
                  <small>stored snapshot</small>
                </div>
                <div className="foundry-project-metric">
                  <span>Database</span>
                  <strong>
                    {formatBytes(
                      formatMetricForProject(selectedProject, [
                        "database.storage_bytes",
                        "database.bytes",
                      ]),
                    )}
                  </strong>
                  <small>stored snapshot</small>
                </div>
                <div className="foundry-project-metric">
                  <span>Findings</span>
                  <strong>
                    {formatCount(
                      selectedProject.findings.filter((finding) =>
                        ["open", "acknowledged"].includes(finding.state),
                      ).length,
                    )}
                  </strong>
                  <small>open or acknowledged</small>
                </div>
              </div>
              {tokenNeedsAttention && tokenExpiry ? (
                <div className="foundry-token-alert" role="status">
                  <div>
                    <span className="foundry-card-eyebrow">
                      {tokenDaysRemaining !== undefined && tokenDaysRemaining < 0
                        ? "Management token / expired"
                        : "Management token / renewal soon"}
                    </span>
                    <strong>
                      {tokenDaysRemaining !== undefined && tokenDaysRemaining < 0
                        ? "Generate a new Supabase token to restore metadata checks."
                        : `This token expires ${formatDateOnly(tokenExpiry)}.`}
                    </strong>
                    <p>
                      Foundry keeps the connection encrypted, but it cannot refresh a Supabase
                      personal access token for you. Generate a replacement in Supabase, then paste
                      it into the renewal form.
                    </p>
                  </div>
                  <button
                    className="foundry-button foundry-button-secondary"
                    type="button"
                    onClick={() => {
                      setRenewalConnectionId(selectedConnection?.id);
                      setIsWizardOpen(true);
                    }}
                  >
                    Renew token <span className="foundry-button-arrow">↗</span>
                  </button>
                </div>
              ) : null}
              <div className="foundry-capability-strip">
                {capabilityRows.map(([label, available]) => (
                  <span className={available ? "is-available" : "is-unavailable"} key={label}>
                    <i /> {label} · {available ? "available" : "not captured"}
                  </span>
                ))}
              </div>
              {(() => {
                const isFirebaseDatabase =
                  selectedConnection?.provider === "firebase" ||
                  (!capabilities.relationalDatabase &&
                    !capabilities.sql &&
                    Boolean(capabilities.documentDatabase || capabilities.realtimeDatabase));
                const databaseAvailable = Boolean(
                  capabilities.database ||
                  capabilities.relationalDatabase ||
                  capabilities.sql ||
                  capabilities.documentDatabase ||
                  capabilities.realtimeDatabase,
                );
                const authAvailable = Boolean(capabilities.authentication || capabilities.auth);
                const storageAvailable = Boolean(capabilities.storage);
                const functionsAvailable = Boolean(
                  capabilities.functions || capabilities.logs || capabilities.metrics,
                );
                const observabilityAvailable = Boolean(
                  capabilities.observability ||
                  capabilities.logs ||
                  capabilities.metrics ||
                  databaseAvailable,
                );
                const securityAvailable = Boolean(
                  capabilities.security || databaseAvailable || authAvailable || storageAvailable,
                );
                const surfaceAvailability = {
                  database: databaseAvailable,
                  authentication: authAvailable,
                  storage: storageAvailable,
                  functions: functionsAvailable,
                  observability: observabilityAvailable,
                  security: securityAvailable,
                };
                const effectiveSurface:
                  | "database"
                  | "authentication"
                  | "storage"
                  | "functions"
                  | "observability"
                  | "security" = surfaceAvailability[activeProjectSurface]
                  ? activeProjectSurface
                  : databaseAvailable
                    ? "database"
                    : authAvailable
                      ? "authentication"
                      : storageAvailable
                        ? "storage"
                        : observabilityAvailable
                          ? "observability"
                          : securityAvailable
                            ? "security"
                            : activeProjectSurface;

                return (
                  <>
                    <div
                      className="foundry-project-surface-tabs"
                      role="tablist"
                      aria-label="Project surfaces"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "database"}
                        disabled={!databaseAvailable}
                        className={effectiveSurface === "database" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("database");
                          setActiveNav("database");
                        }}
                      >
                        {isFirebaseDatabase ? "Firestore & RTDB" : "Database Explorer"}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "authentication"}
                        disabled={!authAvailable}
                        className={effectiveSurface === "authentication" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("authentication");
                          setActiveNav("authentication");
                        }}
                      >
                        Authentication
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "storage"}
                        disabled={!storageAvailable}
                        className={effectiveSurface === "storage" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("storage");
                          setActiveNav("storage");
                        }}
                      >
                        Storage
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "functions"}
                        disabled={!functionsAvailable}
                        className={effectiveSurface === "functions" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("functions");
                          setActiveNav("functions");
                        }}
                      >
                        Functions
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "observability"}
                        disabled={!observabilityAvailable}
                        className={effectiveSurface === "observability" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("observability");
                          setActiveNav("observability");
                        }}
                      >
                        Observability
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveSurface === "security"}
                        disabled={!securityAvailable}
                        className={effectiveSurface === "security" ? "is-active" : ""}
                        onClick={() => {
                          setActiveProjectSurface("security");
                          setActiveNav("security");
                        }}
                      >
                        Security
                      </button>
                    </div>
                    {effectiveSurface === "authentication" ? (
                      authAvailable ? (
                        <AuthManager
                          projectId={selectedProject.id}
                          projectName={selectedProject.name}
                          foundryUserEmail={user.email}
                        />
                      ) : (
                        <div className="foundry-database-empty foundry-database-empty-inset">
                          Authentication management is unavailable until provider auth access is
                          checked.
                        </div>
                      )
                    ) : effectiveSurface === "storage" ? (
                      storageAvailable ? (
                        <StorageManager
                          projectId={selectedProject.id}
                          projectName={selectedProject.name}
                        />
                      ) : (
                        <div className="foundry-database-empty foundry-database-empty-inset">
                          Storage management is unavailable until provider storage access is
                          checked.
                        </div>
                      )
                    ) : effectiveSurface === "functions" || effectiveSurface === "observability" ? (
                      observabilityAvailable || functionsAvailable ? (
                        <ObservabilityCenter
                          key={`${selectedProject.id}-${effectiveSurface}`}
                          projectId={selectedProject.id}
                          projectName={selectedProject.name}
                          initialTab={effectiveSurface === "functions" ? "functions" : "logs"}
                        />
                      ) : (
                        <div className="foundry-database-empty foundry-database-empty-inset">
                          Observability is unavailable until provider telemetry access is checked.
                        </div>
                      )
                    ) : effectiveSurface === "security" ? (
                      securityAvailable ? (
                        <SecurityCenter
                          projectId={selectedProject.id}
                          projectName={selectedProject.name}
                        />
                      ) : (
                        <div className="foundry-database-empty foundry-database-empty-inset">
                          Security scanning is unavailable until a provider connection is checked.
                        </div>
                      )
                    ) : databaseAvailable ? (
                      isFirebaseDatabase ? (
                        <div className="foundry-wizard-form">
                          <div
                            className="foundry-filter-pills"
                            role="group"
                            aria-label="Firebase database service"
                          >
                            {capabilities.documentDatabase !== false ? (
                              <button
                                className={firebaseDataMode === "firestore" ? "is-selected" : ""}
                                type="button"
                                onClick={() => setFirebaseDataMode("firestore")}
                              >
                                Cloud Firestore
                              </button>
                            ) : null}
                            <button
                              className={firebaseDataMode === "realtime" ? "is-selected" : ""}
                              type="button"
                              disabled={!capabilities.realtimeDatabase}
                              onClick={() => setFirebaseDataMode("realtime")}
                            >
                              Realtime Database
                              {!capabilities.realtimeDatabase ? " (URL unset)" : ""}
                            </button>
                          </div>
                          {firebaseDataMode === "realtime" && capabilities.realtimeDatabase ? (
                            <RealtimeDatabaseExplorer
                              projectId={selectedProject.id}
                              projectName={selectedProject.name}
                            />
                          ) : (
                            <FirestoreExplorer
                              projectId={selectedProject.id}
                              projectName={selectedProject.name}
                            />
                          )}
                        </div>
                      ) : (
                        <DatabaseExplorer projectId={selectedProject.id} />
                      )
                    ) : (
                      <div className="foundry-database-empty foundry-database-empty-inset">
                        Database browsing is unavailable until a database credential is checked.
                      </div>
                    )}
                  </>
                );
              })()}
            </section>
          ) : null}

          <section className="foundry-panel foundry-surface-panel">
            <div className="foundry-panel-header">
              <div>
                <p className="foundry-card-eyebrow">Provider-neutral surface</p>
                <h2>What you can bring under control</h2>
              </div>
              <span className="foundry-muted-note">
                Capabilities appear when a project is connected
              </span>
            </div>
            <div className="foundry-feature-grid">
              {featureCards.map((card) => {
                const isAvailable = capabilityIsAvailable(capabilities, card.capability);
                return (
                  <button
                    className={`foundry-feature-card accent-${card.accent} ${isAvailable ? "" : "is-unavailable"}`}
                    type="button"
                    key={card.title}
                    disabled={!isAvailable}
                    onClick={() => {
                      if (!isAvailable) return;
                      if (card.capability === "database") {
                        setActiveProjectSurface("database");
                        setActiveNav("database");
                      } else if (card.capability === "authentication") {
                        setActiveProjectSurface("authentication");
                        setActiveNav("authentication");
                      } else if (card.capability === "storage") {
                        setActiveProjectSurface("storage");
                        setActiveNav("storage");
                      } else if (card.capability === "functions") {
                        setActiveProjectSurface("functions");
                        setActiveNav("functions");
                      }
                    }}
                  >
                    <span className="foundry-feature-number">{card.eyebrow}</span>
                    <span className="foundry-feature-glyph" aria-hidden="true" />
                    <strong>{card.title}</strong>
                    <span>{card.detail}</span>
                    <small>{isAvailable ? "Open surface →" : "Connect a project first"}</small>
                  </button>
                );
              })}
            </div>
          </section>
          <footer className="foundry-footer">
            <span>Built for the people who keep software alive.</span>
            <span>Foundry One / local control plane</span>
          </footer>
        </div>
      </main>

      {isCommandOpen ? (
        <div
          className="foundry-command-backdrop"
          role="presentation"
          onMouseDown={() => setIsCommandOpen(false)}
        >
          <section
            className="foundry-command-palette"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="foundry-command-input">
              <span className="foundry-search-icon" aria-hidden="true" />
              <input
                autoFocus
                value={commandQuery}
                onChange={(event) => setCommandQuery(event.target.value)}
                placeholder="Search projects, queries, findings, alerts, or run an action..."
              />
              <kbd>esc</kbd>
            </div>
            {searchResults.length > 0 ? (
              <div className="foundry-command-section">
                <p>Workspace search results</p>
                {searchResults.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.projectId) setSelectedProjectId(item.projectId);
                      if (item.surface === "database") {
                        setActiveProjectSurface("database");
                        setActiveNav("database");
                      } else if (item.surface === "security") {
                        setActiveProjectSurface("security");
                        setActiveNav("security");
                      } else if (item.surface === "alerts") {
                        setActiveNav("alerts");
                      } else {
                        setActiveNav("overview");
                      }
                      setIsCommandOpen(false);
                    }}
                  >
                    <span className="command-symbol">→</span>
                    <span>
                      <strong>{item.title}</strong>
                      <small>{item.subtitle}</small>
                    </span>
                    <kbd>↵</kbd>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="foundry-command-section">
              <p>Quick actions</p>
              {commandActions.length > 0 ? (
                commandActions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    onClick={() => {
                      setIsCommandOpen(false);
                      if (action.targetSurface === "wizard") {
                        setIsWizardOpen(true);
                      } else if (action.targetSurface === "alerts") {
                        setActiveNav("alerts");
                      } else if (action.targetSurface === "analytics") {
                        setActiveNav("analytics");
                      } else {
                        setActiveProjectSurface(action.targetSurface);
                        setActiveNav(action.targetSurface);
                      }
                    }}
                  >
                    <span className="command-symbol">+</span>
                    <span>
                      <strong>{action.label}</strong>
                      <small>{action.description}</small>
                    </span>
                    <kbd>↵</kbd>
                  </button>
                ))
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setIsCommandOpen(false);
                    setIsWizardOpen(true);
                  }}
                >
                  <span className="command-symbol">+</span>
                  <span>
                    <strong>Connect a backend</strong>
                    <small>Start a new provider connection</small>
                  </span>
                  <kbd>↵</kbd>
                </button>
              )}
            </div>
            <div className="foundry-command-footer">
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> Navigate
              </span>
              <span>
                <kbd>esc</kbd> Close
              </span>
            </div>
          </section>
        </div>
      ) : null}
      {isWizardOpen ? (
        (renewalConnectionId
          ? (selectedProject?.connections.find((item) => item.id === renewalConnectionId)
              ?.provider ?? wizardProvider)
          : wizardProvider) === "firebase" ? (
          <FirebaseConnectionWizard
            workspaceId={workspaceId}
            projectId={renewalConnectionId ? selectedProject?.id : projectId}
            connectionId={renewalConnectionId}
            onSelectProvider={setWizardProvider}
            onClose={() => {
              setIsWizardOpen(false);
              setRenewalConnectionId(undefined);
            }}
          />
        ) : (
          <SupabaseConnectionWizard
            workspaceId={workspaceId}
            projectId={renewalConnectionId ? selectedProject?.id : projectId}
            connectionId={renewalConnectionId}
            onSelectProvider={setWizardProvider}
            onClose={() => {
              setIsWizardOpen(false);
              setRenewalConnectionId(undefined);
            }}
          />
        )
      ) : null}
    </div>
  );
}
