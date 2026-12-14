"use client";

import { FormEvent, useEffect, useState } from "react";
import type { DocumentCollectionIndex, DocumentRecord } from "@foundry/providers-core";

interface FirestoreExplorerProps {
  readonly projectId: string;
  readonly projectName: string;
}

interface FirestoreOverviewPayload {
  readonly collections: readonly string[];
  readonly selectedCollection?: string;
  readonly documents?: {
    readonly items: readonly DocumentRecord[];
    readonly nextPageToken?: string;
  };
  readonly indexes: readonly DocumentCollectionIndex[];
}

export function FirestoreExplorer({ projectId, projectName }: FirestoreExplorerProps) {
  const [collections, setCollections] = useState<readonly string[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string>("");
  const [documents, setDocuments] = useState<readonly DocumentRecord[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>();
  const [selectedDoc, setSelectedDoc] = useState<DocumentRecord | null>(null);
  const [indexes, setIndexes] = useState<readonly DocumentCollectionIndex[]>([]);
  const [activeTab, setActiveTab] = useState<"documents" | "indexes">("documents");
  const [filterField, setFilterField] = useState("");
  const [filterValue, setFilterValue] = useState("");
  const [orderByField, setOrderByField] = useState("");
  const [newDocId, setNewDocId] = useState("");
  const [editorJson, setEditorJson] = useState("{\n  \n}");
  const [duplicateId, setDuplicateId] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isMutating, setIsMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/projects/${encodeURIComponent(projectId)}/firestore?resource=overview`)
      .then(async (response) => {
        const body = (await response.json()) as {
          data?: FirestoreOverviewPayload;
          error?: { message?: string };
        };
        if (!active) return;
        if (!response.ok || !body.data) {
          setError(body.error?.message ?? "Could not load Firestore collections.");
          return;
        }
        setError(null);
        setCollections(body.data.collections);
        const firstCollection = body.data.selectedCollection ?? body.data.collections[0] ?? "";
        setSelectedCollection(firstCollection);
        setDocuments(body.data.documents?.items ?? []);
        setNextPageToken(body.data.documents?.nextPageToken);
        setIndexes(body.data.indexes ?? []);
      })
      .catch(() => {
        if (active) setError("Could not reach the control plane for Firestore.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId]);

  async function loadCollection(collectionPath: string, pageToken?: string) {
    setError(null);
    setStatusMessage(null);
    setIsLoading(true);
    try {
      const params = new URLSearchParams({ resource: "documents", collectionPath });
      if (pageToken) params.set("pageToken", pageToken);
      if (filterField.trim() && filterValue.trim()) {
        params.set("filterField", filterField.trim());
        params.set("filterValue", filterValue.trim());
      }
      if (orderByField.trim()) params.set("orderByField", orderByField.trim());

      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/firestore?${params.toString()}`,
      );
      const body = (await response.json()) as {
        data?: { items: readonly DocumentRecord[]; nextPageToken?: string };
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to load Firestore collection documents.");
        return;
      }
      setSelectedCollection(collectionPath);
      setDocuments(body.data.items);
      setNextPageToken(body.data.nextPageToken);
      setSelectedDoc(null);
    } catch {
      setError("Failed to query Firestore documents.");
    } finally {
      setIsLoading(false);
    }
  }

  async function inspectDocument(documentPath: string) {
    setError(null);
    setStatusMessage(null);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/firestore?resource=document&documentPath=${encodeURIComponent(documentPath)}`,
      );
      const body = (await response.json()) as {
        data?: DocumentRecord;
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Could not inspect document.");
        return;
      }
      setSelectedDoc(body.data);
      setEditorJson(JSON.stringify(body.data.fields, null, 2));
    } catch {
      setError("Could not load document details.");
    }
  }

  async function handleSaveDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setStatusMessage(null);

    let parsedFields: Record<string, unknown>;
    try {
      const candidate = JSON.parse(editorJson);
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        setError("Document fields must decode to a JSON object.");
        return;
      }
      parsedFields = candidate as Record<string, unknown>;
    } catch {
      setError("Enter valid JSON for the document fields.");
      return;
    }

    setIsMutating(true);
    try {
      const isEditingExisting = Boolean(selectedDoc);
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/firestore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          isEditingExisting && selectedDoc
            ? {
                operation: "update-document",
                documentPath: selectedDoc.path,
                fields: parsedFields,
                merge: true,
              }
            : {
                operation: "create-document",
                collectionPath: selectedCollection || "items",
                ...(newDocId.trim() ? { documentId: newDocId.trim() } : {}),
                fields: parsedFields,
              },
        ),
      });
      const body = (await response.json()) as {
        data?: DocumentRecord;
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Failed to save Firestore document.");
        return;
      }
      setSelectedDoc(body.data);
      setNewDocId("");
      setStatusMessage(
        isEditingExisting ? `Updated ${body.data.path}.` : `Created document ${body.data.path}.`,
      );
      if (selectedCollection) {
        await loadCollection(selectedCollection);
      }
    } catch {
      setError("Could not persist Firestore document changes.");
    } finally {
      setIsMutating(false);
    }
  }

  async function handleDuplicateDocument() {
    if (!selectedDoc || !duplicateId.trim()) return;
    setError(null);
    setStatusMessage(null);
    setIsMutating(true);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/firestore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "duplicate-document",
          sourceDocumentPath: selectedDoc.path,
          targetDocumentId: duplicateId.trim(),
        }),
      });
      const body = (await response.json()) as {
        data?: DocumentRecord;
        error?: { message?: string };
      };
      if (!response.ok || !body.data) {
        setError(body.error?.message ?? "Could not duplicate document.");
        return;
      }
      setDuplicateId("");
      setStatusMessage(`Duplicated to ${body.data.path}.`);
      await loadCollection(selectedDoc.collectionPath);
    } catch {
      setError("Could not duplicate Firestore document.");
    } finally {
      setIsMutating(false);
    }
  }

  async function handleDeleteDocument() {
    if (!selectedDoc) return;
    setError(null);
    setStatusMessage(null);
    setIsMutating(true);
    try {
      const prep = await fetch(`/api/projects/${encodeURIComponent(projectId)}/firestore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "prepare-delete",
          documentPath: selectedDoc.path,
        }),
      });
      const prepBody = (await prep.json()) as {
        data?: { confirmation: { token: string } };
        error?: { message?: string };
      };
      if (!prep.ok || !prepBody.data?.confirmation.token) {
        setError(prepBody.error?.message ?? "Delete confirmation is required.");
        return;
      }
      const del = await fetch(`/api/projects/${encodeURIComponent(projectId)}/firestore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "delete-document",
          documentPath: selectedDoc.path,
          confirmationToken: prepBody.data.confirmation.token,
        }),
      });
      const delBody = (await del.json()) as { error?: { message?: string } };
      if (!del.ok) {
        setError(delBody.error?.message ?? "Could not delete document.");
        return;
      }
      const collection = selectedDoc.collectionPath;
      setSelectedDoc(null);
      setEditorJson("{\n  \n}");
      setStatusMessage(`Deleted ${selectedDoc.path}.`);
      await loadCollection(collection);
    } catch {
      setError("Failed to delete Firestore document.");
    } finally {
      setIsMutating(false);
    }
  }

  return (
    <section className="foundry-panel" aria-label="Firestore document explorer">
      <div className="foundry-panel-header">
        <div>
          <p className="foundry-card-eyebrow">Firestore / {projectName}</p>
          <h2>Document &amp; collection inspector</h2>
        </div>
        <div className="foundry-filter-pills" role="group" aria-label="Firestore surface mode">
          <button
            className={activeTab === "documents" ? "is-selected" : ""}
            type="button"
            onClick={() => setActiveTab("documents")}
          >
            Collections &amp; documents
          </button>
          <button
            className={activeTab === "indexes" ? "is-selected" : ""}
            type="button"
            onClick={() => setActiveTab("indexes")}
          >
            Indexes ({indexes.length})
          </button>
        </div>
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

      {activeTab === "indexes" ? (
        indexes.length === 0 ? (
          <p>No composite Firestore indexes found on this project.</p>
        ) : (
          <div className="foundry-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Collection group</th>
                  <th>Scope</th>
                  <th>State</th>
                  <th>Fields</th>
                </tr>
              </thead>
              <tbody>
                {indexes.map((index) => (
                  <tr key={index.name}>
                    <td>{index.collectionGroup}</td>
                    <td>{index.queryScope}</td>
                    <td>{index.state}</td>
                    <td>
                      {index.fields
                        .map(
                          (field) =>
                            `${field.fieldPath} (${field.order ?? field.arrayConfig ?? "DEFAULT"})`,
                        )
                        .join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <div className="foundry-wizard-grid">
          <div>
            <h3>Collections</h3>
            <div className="foundry-filter-pills">
              {collections.map((collectionId) => (
                <button
                  key={collectionId}
                  className={selectedCollection === collectionId ? "is-selected" : ""}
                  type="button"
                  onClick={() => void loadCollection(collectionId)}
                >
                  {collectionId}
                </button>
              ))}
            </div>
            <div className="foundry-wizard-form">
              <div className="foundry-wizard-grid">
                <label>
                  Collection path
                  <input
                    value={selectedCollection}
                    onChange={(event) => setSelectedCollection(event.target.value)}
                    placeholder="users"
                  />
                </label>
                <label>
                  Order by field <span>optional</span>
                  <input
                    value={orderByField}
                    onChange={(event) => setOrderByField(event.target.value)}
                    placeholder="createdAt"
                  />
                </label>
              </div>
              <div className="foundry-wizard-grid">
                <label>
                  Filter field (EQUAL) <span>optional</span>
                  <input
                    value={filterField}
                    onChange={(event) => setFilterField(event.target.value)}
                    placeholder="status"
                  />
                </label>
                <label>
                  Filter value <span>optional</span>
                  <input
                    value={filterValue}
                    onChange={(event) => setFilterValue(event.target.value)}
                    placeholder="active"
                  />
                </label>
              </div>
              <button
                className="foundry-button foundry-button-secondary"
                type="button"
                disabled={isLoading || !selectedCollection.trim()}
                onClick={() => void loadCollection(selectedCollection.trim())}
              >
                {isLoading ? "Loading…" : "Query collection"}
              </button>
            </div>
            <div className="foundry-activity-list">
              {documents.length === 0 ? (
                <p>No documents found in this collection query.</p>
              ) : (
                documents.map((doc) => (
                  <button
                    key={doc.path}
                    className="foundry-activity-item"
                    type="button"
                    onClick={() => void inspectDocument(doc.path)}
                  >
                    <div>
                      <strong>{doc.id}</strong>
                      <span>{doc.path}</span>
                    </div>
                  </button>
                ))
              )}
              {nextPageToken && selectedCollection ? (
                <button
                  className="foundry-button foundry-button-secondary"
                  type="button"
                  onClick={() => void loadCollection(selectedCollection, nextPageToken)}
                >
                  Load next page →
                </button>
              ) : null}
            </div>
          </div>

          <div>
            <h3>{selectedDoc ? `Document: ${selectedDoc.path}` : "Create document"}</h3>
            {selectedDoc?.subcollections && selectedDoc.subcollections.length > 0 ? (
              <div className="foundry-filter-pills">
                {selectedDoc.subcollections.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => void loadCollection(`${selectedDoc.path}/${sub}`)}
                  >
                    Subcollection: {sub}
                  </button>
                ))}
              </div>
            ) : null}
            <form className="foundry-wizard-form" onSubmit={handleSaveDocument}>
              {!selectedDoc ? (
                <label>
                  Document ID <span>optional (auto-generated if blank)</span>
                  <input
                    value={newDocId}
                    onChange={(event) => setNewDocId(event.target.value)}
                    placeholder="doc_custom_id"
                  />
                </label>
              ) : null}
              <label>
                Fields (JSON)
                <textarea
                  rows={10}
                  value={editorJson}
                  onChange={(event) => setEditorJson(event.target.value)}
                  spellCheck={false}
                />
              </label>
              <div className="foundry-heading-actions">
                <button
                  className="foundry-button foundry-button-primary"
                  type="submit"
                  disabled={isMutating}
                >
                  {selectedDoc ? "Update document" : "Create document"}
                </button>
                {selectedDoc ? (
                  <button
                    className="foundry-button foundry-button-secondary"
                    type="button"
                    onClick={() => {
                      setSelectedDoc(null);
                      setEditorJson("{\n  \n}");
                    }}
                  >
                    New document
                  </button>
                ) : null}
              </div>
            </form>
            {selectedDoc ? (
              <div className="foundry-wizard-form">
                <div className="foundry-wizard-grid">
                  <label>
                    Duplicate as document ID
                    <input
                      value={duplicateId}
                      onChange={(event) => setDuplicateId(event.target.value)}
                      placeholder={`${selectedDoc.id}-copy`}
                    />
                  </label>
                  <div>
                    <button
                      className="foundry-button foundry-button-secondary"
                      type="button"
                      disabled={isMutating || !duplicateId.trim()}
                      onClick={() => void handleDuplicateDocument()}
                    >
                      Duplicate
                    </button>
                    <button
                      className="foundry-button foundry-button-secondary"
                      type="button"
                      disabled={isMutating}
                      onClick={() => void handleDeleteDocument()}
                    >
                      Delete document
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
