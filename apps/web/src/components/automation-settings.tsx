"use client";

import { FormEvent, useEffect, useState } from "react";
import type { PublicApiTokenRecord, StoredWebhookSubscription } from "@foundry/database";

interface AutomationSettingsProps {
  readonly workspaceId?: string;
}

export function AutomationSettings({ workspaceId }: AutomationSettingsProps) {
  const [tokens, setTokens] = useState<readonly PublicApiTokenRecord[]>([]);
  const [availableScopes, setAvailableScopes] = useState<readonly string[]>([]);
  const [webhooks, setWebhooks] = useState<readonly StoredWebhookSubscription[]>([]);
  const [supportedEvents, setSupportedEvents] = useState<readonly string[]>([]);

  const [tokenName, setTokenName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<readonly string[]>([
    "projects:read",
    "health:read",
    "security:read",
  ]);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);

  const [webhookName, setWebhookName] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [selectedEvents, setSelectedEvents] = useState<readonly string[]>([
    "security.issue.detected",
    "project.disconnected",
  ]);
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    Promise.all([fetch(`/api/tokens${qs}`), fetch(`/api/webhooks${qs}`)])
      .then(async ([tokensRes, webhooksRes]) => {
        if (!active) return;
        const tokensJson = (await tokensRes.json()) as {
          data?: { tokens: readonly PublicApiTokenRecord[]; availableScopes: readonly string[] };
          error?: { message?: string };
        };
        const webhooksJson = (await webhooksRes.json()) as {
          data?: {
            webhooks: readonly StoredWebhookSubscription[];
            supportedEvents: readonly string[];
          };
        };
        if (tokensRes.ok && tokensJson.data) {
          setTokens(tokensJson.data.tokens);
          setAvailableScopes(tokensJson.data.availableScopes);
        } else if (tokensJson.error?.message) {
          setError(tokensJson.error.message);
        }
        if (webhooksRes.ok && webhooksJson.data) {
          setWebhooks(webhooksJson.data.webhooks);
          setSupportedEvents(webhooksJson.data.supportedEvents);
        }
      })
      .catch(() => {
        if (active) setError("Could not load API tokens and webhook automation settings.");
      });

    return () => {
      active = false;
    };
  }, [workspaceId]);

  async function handleCreateToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setRevealedToken(null);
    setIsBusy(true);
    try {
      const response = await fetch("/api/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          name: tokenName,
          scopes: selectedScopes,
        }),
      });
      const body = (await response.json()) as {
        data?: { token: PublicApiTokenRecord; plaintextToken: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to create API token.");
        return;
      }
      setRevealedToken(body.data.plaintextToken);
      setTokens((prev) => [body.data!.token, ...prev]);
      setTokenName("");
    } catch {
      setError("Could not create API token.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleRevokeToken(tokenId: string) {
    setError(null);
    setIsBusy(true);
    try {
      const qs = new URLSearchParams({ tokenId });
      if (workspaceId) qs.set("workspaceId", workspaceId);
      const response = await fetch(`/api/tokens?${qs.toString()}`, { method: "DELETE" });
      const body = (await response.json()) as {
        data?: { token: PublicApiTokenRecord };
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to revoke API token.");
        return;
      }
      setTokens((prev) => prev.map((t) => (t.id === tokenId ? body.data!.token : t)));
    } catch {
      setError("Failed to revoke API token.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleCreateWebhook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setRevealedWebhookSecret(null);
    setIsBusy(true);
    try {
      const response = await fetch("/api/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          name: webhookName,
          url: webhookUrl,
          events: selectedEvents,
        }),
      });
      const body = (await response.json()) as {
        data?: { webhook: StoredWebhookSubscription; signingSecret: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to create webhook.");
        return;
      }
      setRevealedWebhookSecret(body.data.signingSecret);
      setWebhooks((prev) => [body.data!.webhook, ...prev]);
      setWebhookName("");
      setWebhookUrl("");
    } catch {
      setError("Could not create outgoing webhook.");
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <div className="foundry-wizard-form">
      {error ? (
        <p className="foundry-form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="foundry-panel" aria-label="Scoped API tokens">
        <div className="foundry-panel-header">
          <div>
            <p className="foundry-card-eyebrow">Automation / public API</p>
            <h2>Scoped Foundry API tokens</h2>
          </div>
          <span className="foundry-muted-note">Plaintext is shown once on creation</span>
        </div>

        {revealedToken ? (
          <div className="foundry-token-alert" role="status">
            <div>
              <span className="foundry-card-eyebrow">Copy token now</span>
              <strong>{revealedToken}</strong>
              <p>Only the SHA-256 hash is persisted. You will not see this token again.</p>
            </div>
          </div>
        ) : null}

        <form className="foundry-wizard-form" onSubmit={handleCreateToken}>
          <div className="foundry-wizard-grid">
            <label>
              Token label
              <input
                value={tokenName}
                onChange={(event) => setTokenName(event.target.value)}
                placeholder="GitHub Actions CI"
                required
              />
            </label>
            <div>
              <span className="foundry-card-eyebrow">Scopes</span>
              <div className="foundry-filter-pills">
                {availableScopes.map((scope) => {
                  const selected = selectedScopes.includes(scope);
                  return (
                    <button
                      key={scope}
                      type="button"
                      className={selected ? "is-selected" : ""}
                      onClick={() =>
                        setSelectedScopes((prev) =>
                          prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
                        )
                      }
                    >
                      {scope}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <button className="foundry-button foundry-button-primary" type="submit" disabled={isBusy}>
            Generate API token
          </button>
        </form>

        <div className="foundry-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Label</th>
                <th>Prefix</th>
                <th>Scopes</th>
                <th>Last used</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => (
                <tr key={token.id}>
                  <td>{token.name}</td>
                  <td>
                    <code>{token.tokenPrefix}</code>
                  </td>
                  <td>{token.scopes.join(", ")}</td>
                  <td>{token.lastUsedAt ? token.lastUsedAt.slice(0, 19) : "Never"}</td>
                  <td>{token.revokedAt ? "Revoked" : "Active"}</td>
                  <td>
                    <button
                      type="button"
                      className="foundry-button foundry-button-secondary"
                      disabled={Boolean(token.revokedAt) || isBusy}
                      onClick={() => void handleRevokeToken(token.id)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="foundry-panel" aria-label="Outgoing Foundry webhooks">
        <div className="foundry-panel-header">
          <div>
            <p className="foundry-card-eyebrow">Event bus / HTTPS signed webhooks</p>
            <h2>Outgoing Foundry webhooks</h2>
          </div>
          <span className="foundry-muted-note">HMAC-SHA256 signed &amp; SSRF-protected</span>
        </div>

        {revealedWebhookSecret ? (
          <div className="foundry-token-alert" role="status">
            <div>
              <span className="foundry-card-eyebrow">
                Signing secret (verify X-Foundry-Signature)
              </span>
              <strong>{revealedWebhookSecret}</strong>
            </div>
          </div>
        ) : null}

        <form className="foundry-wizard-form" onSubmit={handleCreateWebhook}>
          <div className="foundry-wizard-grid">
            <label>
              Endpoint name
              <input
                value={webhookName}
                onChange={(event) => setWebhookName(event.target.value)}
                placeholder="PagerDuty relay"
                required
              />
            </label>
            <label>
              HTTPS endpoint URL
              <input
                type="url"
                value={webhookUrl}
                onChange={(event) => setWebhookUrl(event.target.value)}
                placeholder="https://ops.example.com/webhooks/foundry"
                required
              />
            </label>
          </div>
          <div className="foundry-filter-pills">
            {supportedEvents.map((ev) => (
              <button
                key={ev}
                type="button"
                className={selectedEvents.includes(ev) ? "is-selected" : ""}
                onClick={() =>
                  setSelectedEvents((prev) =>
                    prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev],
                  )
                }
              >
                {ev}
              </button>
            ))}
          </div>
          <button className="foundry-button foundry-button-primary" type="submit" disabled={isBusy}>
            Register webhook
          </button>
        </form>

        <div className="foundry-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Endpoint</th>
                <th>Events</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {webhooks.map((hook) => (
                <tr key={hook.id}>
                  <td>{hook.name}</td>
                  <td>{hook.url}</td>
                  <td>{hook.events.join(", ")}</td>
                  <td>{hook.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
