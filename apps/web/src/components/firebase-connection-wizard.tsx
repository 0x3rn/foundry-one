"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";

interface FirebaseConnectionWizardProps {
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly connectionId?: string;
  readonly onSelectProvider?: (provider: "supabase" | "firebase") => void;
  readonly onClose: () => void;
}

export function FirebaseConnectionWizard({
  workspaceId,
  projectId,
  connectionId,
  onSelectProvider,
  onClose,
}: FirebaseConnectionWizardProps) {
  const router = useRouter();
  const [inputMode, setInputMode] = useState<"json" | "fields">("json");
  const [projectName, setProjectName] = useState("");
  const [connectionName, setConnectionName] = useState("Primary Firebase");
  const [serviceAccountJson, setServiceAccountJson] = useState("");
  const [firebaseProjectId, setFirebaseProjectId] = useState("");
  const [clientEmail, setClientEmail] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [databaseUrl, setDatabaseUrl] = useState("");
  const [storageBucket, setStorageBucket] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      const response = await fetch("/api/provider-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "firebase",
          workspaceId,
          ...(connectionId ? { connectionId } : {}),
          ...(projectId ? { projectId } : { projectName }),
          name: connectionName,
          ...(inputMode === "json"
            ? { serviceAccountJson }
            : {
                firebaseProjectId,
                clientEmail,
                privateKey,
              }),
          ...(databaseUrl.trim() ? { databaseUrl: databaseUrl.trim() } : {}),
          ...(storageBucket.trim() ? { storageBucket: storageBucket.trim() } : {}),
        }),
      });
      const body = (await response.json()) as { error?: { message?: string } };
      if (!response.ok) {
        setError(body.error?.message ?? "We could not connect that Firebase project.");
        return;
      }

      setServiceAccountJson("");
      setPrivateKey("");
      setClientEmail("");
      router.refresh();
      onClose();
    } catch {
      setError("We could not reach the control plane. Try again in a moment.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="foundry-wizard-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="foundry-wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby="firebase-wizard-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="foundry-wizard-header">
          <div>
            <p className="foundry-card-eyebrow">
              01 / {connectionId ? "renew a connection" : "connect a backend"}
            </p>
            <h2 id="firebase-wizard-title">
              {connectionId
                ? "Replace Firebase service account credentials."
                : "Bring Firebase into the room."}
            </h2>
            <p>
              Foundry validates service account credentials server-side, signs RS256 OAuth tokens
              without storing plaintext keys on the client, and probes Firestore, Auth, Storage, and
              Observability capabilities.
            </p>
          </div>
          <button
            className="foundry-icon-button"
            type="button"
            onClick={onClose}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <form className="foundry-wizard-form" onSubmit={handleSubmit}>
          {!connectionId && onSelectProvider ? (
            <div className="foundry-filter-pills" role="group" aria-label="Backend provider">
              <button type="button" onClick={() => onSelectProvider("supabase")}>
                Supabase
              </button>
              <button className="is-selected" type="button">
                Firebase
              </button>
            </div>
          ) : null}

          {!projectId ? (
            <label>
              Project name
              <input
                value={projectName}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder="Mobile backend"
                required
                autoFocus
              />
              <small>This creates or targets a project in your current workspace.</small>
            </label>
          ) : null}

          <label>
            Connection name
            <input
              value={connectionName}
              onChange={(event) => setConnectionName(event.target.value)}
              placeholder="Primary Firebase"
              required
            />
          </label>

          <div className="foundry-filter-pills" role="group" aria-label="Credential input format">
            <button
              className={inputMode === "json" ? "is-selected" : ""}
              type="button"
              onClick={() => setInputMode("json")}
            >
              Service account JSON
            </button>
            <button
              className={inputMode === "fields" ? "is-selected" : ""}
              type="button"
              onClick={() => setInputMode("fields")}
            >
              Individual fields
            </button>
          </div>

          {inputMode === "json" ? (
            <label>
              Service account JSON
              <textarea
                rows={4}
                value={serviceAccountJson}
                onChange={(event) => setServiceAccountJson(event.target.value)}
                placeholder='{"type":"service_account","project_id":"...","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}'
                spellCheck={false}
                required
              />
              <small>Paste once — encrypted at rest and never returned to the browser.</small>
            </label>
          ) : (
            <>
              <div className="foundry-wizard-grid">
                <label>
                  Firebase project ID
                  <input
                    value={firebaseProjectId}
                    onChange={(event) => setFirebaseProjectId(event.target.value)}
                    placeholder="my-firebase-app"
                    spellCheck={false}
                    required
                  />
                </label>
                <label>
                  Service account email
                  <input
                    type="email"
                    value={clientEmail}
                    onChange={(event) => setClientEmail(event.target.value)}
                    placeholder="firebase-adminsdk@my-firebase-app.iam.gserviceaccount.com"
                    spellCheck={false}
                    required
                  />
                </label>
              </div>
              <label>
                Private key (PEM)
                <textarea
                  rows={3}
                  value={privateKey}
                  onChange={(event) => setPrivateKey(event.target.value)}
                  placeholder="-----BEGIN PRIVATE KEY-----..."
                  spellCheck={false}
                  required
                />
              </label>
            </>
          )}

          <div className="foundry-wizard-grid">
            <label>
              Realtime Database URL <span>optional</span>
              <input
                type="url"
                value={databaseUrl}
                onChange={(event) => setDatabaseUrl(event.target.value)}
                placeholder="https://my-firebase-app-default-rtdb.firebaseio.com"
                spellCheck={false}
              />
            </label>
            <label>
              Storage bucket <span>optional</span>
              <input
                value={storageBucket}
                onChange={(event) => setStorageBucket(event.target.value)}
                placeholder="my-firebase-app.appspot.com"
                spellCheck={false}
              />
            </label>
          </div>

          {!workspaceId ? (
            <p className="foundry-form-error" role="alert">
              Your workspace is still being prepared. Refresh this page before connecting a backend.
            </p>
          ) : null}
          {error ? (
            <p className="foundry-form-error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="foundry-wizard-footer">
            <p>
              <span className="foundry-status-dot" /> Private keys stay encrypted server-side.
            </p>
            <div>
              <button
                className="foundry-button foundry-button-secondary"
                type="button"
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                className="foundry-button foundry-button-primary"
                type="submit"
                disabled={isSubmitting || !workspaceId}
              >
                {isSubmitting ? "Probing Firebase…" : "Connect Firebase"}
                <span className="foundry-button-arrow">↗</span>
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
