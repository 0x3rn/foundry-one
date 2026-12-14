"use client";

import { FormEvent, useEffect, useState } from "react";

interface RealtimeDatabaseExplorerProps {
  readonly projectId: string;
  readonly projectName: string;
}

export function RealtimeDatabaseExplorer({
  projectId,
  projectName,
}: RealtimeDatabaseExplorerProps) {
  const [path, setPath] = useState("/");
  const [shallowKeys, setShallowKeys] = useState<readonly string[]>([]);
  const [jsonEditor, setJsonEditor] = useState("null");
  const [isConfigured, setIsConfigured] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/projects/${encodeURIComponent(projectId)}/realtime?resource=node&path=%2F`)
      .then(async (response) => {
        const body = (await response.json()) as {
          data?: {
            node: {
              readonly path: string;
              readonly value: unknown;
              readonly shallowKeys?: readonly string[];
            };
          };
          error?: { code?: string; message?: string };
        };
        if (!active) return;
        if (response.status === 422 || body.error?.code === "capability_unsupported") {
          setIsConfigured(false);
          setError(body.error?.message ?? "Realtime Database URL is not configured.");
          return;
        }
        if (!response.ok || !body.data) {
          setError(body.error?.message ?? "Could not read Realtime Database.");
          return;
        }
        setError(null);
        setPath(body.data.node.path);
        setShallowKeys(body.data.node.shallowKeys ?? []);
        setJsonEditor(JSON.stringify(body.data.node.value, null, 2));
      })
      .catch(() => {
        if (active) setError("Failed to contact control plane.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId]);

  async function loadNode(nextPath: string) {
    setError(null);
    setStatusMessage(null);
    setIsLoading(true);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/realtime?resource=node&path=${encodeURIComponent(nextPath)}`,
      );
      const body = (await response.json()) as {
        data?: {
          node: {
            readonly path: string;
            readonly value: unknown;
            readonly shallowKeys?: readonly string[];
          };
        };
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to inspect node.");
        return;
      }
      setPath(body.data.node.path);
      setShallowKeys(body.data.node.shallowKeys ?? []);
      setJsonEditor(JSON.stringify(body.data.node.value, null, 2));
    } catch {
      setError("Failed to inspect Realtime Database path.");
    } finally {
      setIsLoading(false);
    }
  }

  async function requestConfirmation(confirmAction: "document.delete" | "collection.delete") {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/realtime`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operation: "prepare-confirm",
        path,
        confirmAction,
      }),
    });
    const body = (await response.json()) as {
      data?: { confirmation?: { token?: string } };
      error?: { message?: string };
    };
    if (!response.ok || !body.data?.confirmation?.token) {
      throw new Error(body.error?.message ?? "Confirmation challenge failed.");
    }
    return body.data.confirmation.token;
  }

  async function handleSaveJson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStatusMessage(null);

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(jsonEditor);
    } catch {
      setError("Node value must be valid JSON.");
      return;
    }

    setIsSaving(true);
    try {
      const normalized = path.trim().replace(/^\/+|\/+$/g, "");
      const confirmationToken = !normalized
        ? await requestConfirmation("collection.delete")
        : undefined;
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/realtime`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "write-node",
          path,
          value: parsedValue,
          ...(confirmationToken ? { confirmationToken } : {}),
        }),
      });
      const body = (await response.json()) as { error?: { message?: string } };
      if (!response.ok) {
        setError(body.error?.message ?? "Failed to write Realtime Database node.");
        return;
      }
      setStatusMessage(`Saved JSON node at ${path || "/"}.`);
      await loadNode(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save node.");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDeleteNode() {
    if (!path.trim().replace(/^\/+|\/+$/g, "")) {
      setError("Select a non-root node path before deleting.");
      return;
    }
    setError(null);
    setStatusMessage(null);
    setIsSaving(true);
    try {
      const confirmationToken = await requestConfirmation("document.delete");
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/realtime`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "delete-node",
          path,
          confirmationToken,
        }),
      });
      const body = (await response.json()) as { error?: { message?: string } };
      if (!response.ok) {
        setError(body.error?.message ?? "Failed to delete node.");
        return;
      }
      setStatusMessage(`Deleted node ${path}.`);
      await loadNode("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete node.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <section className="foundry-panel" aria-label="Realtime Database tree explorer">
      <div className="foundry-panel-header">
        <div>
          <p className="foundry-card-eyebrow">Realtime Database / {projectName}</p>
          <h2>Scoped JSON tree explorer</h2>
        </div>
        <button
          className="foundry-button foundry-button-secondary"
          type="button"
          disabled={!isConfigured || isLoading}
          onClick={() => void loadNode("/")}
        >
          Root /
        </button>
      </div>

      {error ? (
        <p className="foundry-form-error" role="alert">
          {error}
        </p>
      ) : null}
      {statusMessage ? (
        <p className="foundry-card-eyebrow" role="status">
          {statusMessage}
        </p>
      ) : null}

      {!isConfigured ? (
        <p>
          Add a Realtime Database URL in connection settings to browse and edit scoped JSON nodes.
        </p>
      ) : (
        <form className="foundry-wizard-form" onSubmit={handleSaveJson}>
          <div className="foundry-wizard-grid">
            <label>
              Target path
              <input
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/users/uid_1"
                spellCheck={false}
              />
            </label>
            <div className="foundry-heading-actions">
              <button
                className="foundry-button foundry-button-secondary"
                type="button"
                disabled={isLoading}
                onClick={() => void loadNode(path)}
              >
                {isLoading ? "Reading…" : "Read path"}
              </button>
              <button
                className="foundry-button foundry-button-secondary"
                type="button"
                disabled={isSaving || !path.trim().replace(/^\/+|\/+$/g, "")}
                onClick={() => void handleDeleteNode()}
              >
                Delete node
              </button>
            </div>
          </div>

          {shallowKeys.length > 0 ? (
            <div className="foundry-filter-pills" role="group" aria-label="Child keys">
              {shallowKeys.map((key) => {
                const base = path.replace(/\/+$/, "");
                const childPath = `${base}/${key}`.replace(/^\/\//, "/");
                return (
                  <button key={key} type="button" onClick={() => void loadNode(childPath)}>
                    {key}
                  </button>
                );
              })}
            </div>
          ) : null}

          <label>
            Node JSON value
            <textarea
              rows={10}
              value={jsonEditor}
              onChange={(event) => setJsonEditor(event.target.value)}
              spellCheck={false}
            />
          </label>
          <div>
            <button
              className="foundry-button foundry-button-primary"
              type="submit"
              disabled={isSaving}
            >
              {isSaving ? "Writing…" : "Save JSON node"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
