import { URLSearchParams } from "node:url";
import {
  ProviderError,
  type DocumentCollectionIndex,
  type DocumentDatabaseProvider,
  type DocumentListResult,
  type DocumentQueryInput,
  type DocumentRecord,
  type DocumentValue,
} from "@foundry/providers-core";
import {
  GoogleOAuthTokenManager,
  mapGoogleHttpError,
  type FirebaseCredentials,
  type FirebaseHttpClient,
} from "./auth-token";

interface FirestoreRawValue {
  readonly nullValue?: null;
  readonly booleanValue?: boolean;
  readonly integerValue?: string | number;
  readonly doubleValue?: number;
  readonly timestampValue?: string;
  readonly stringValue?: string;
  readonly bytesValue?: string;
  readonly referenceValue?: string;
  readonly geoPointValue?: { readonly latitude?: number; readonly longitude?: number };
  readonly arrayValue?: { readonly values?: readonly FirestoreRawValue[] };
  readonly mapValue?: { readonly fields?: Readonly<Record<string, FirestoreRawValue>> };
}

interface FirestoreRawDocument {
  readonly name?: string;
  readonly fields?: Readonly<Record<string, FirestoreRawValue>>;
  readonly createTime?: string;
  readonly updateTime?: string;
}

export interface FirebaseServiceContext {
  readonly credentials: FirebaseCredentials;
  readonly client: FirebaseHttpClient;
  readonly tokenManager: GoogleOAuthTokenManager;
}

function encodeSegments(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function normalizeFirestorePath(
  rawPath: string,
  expectedKind: "collection" | "document",
): string {
  const trimmed = rawPath.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    throw new ProviderError(
      "invalid_configuration",
      `Firestore ${expectedKind} path cannot be empty.`,
      { provider: "firebase", operation: `validate ${expectedKind} path` },
    );
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\r\n?#]/.test(segment)) {
      throw new ProviderError(
        "invalid_configuration",
        `Firestore ${expectedKind} path contains an invalid segment.`,
        { provider: "firebase", operation: `validate ${expectedKind} path` },
      );
    }
  }
  if (expectedKind === "collection" && segments.length % 2 !== 1) {
    throw new ProviderError(
      "invalid_configuration",
      "Firestore collectionPath must have an odd number of segments (e.g. users or users/u1/orders).",
      { provider: "firebase", operation: "validate collection path" },
    );
  }
  if (expectedKind === "document" && segments.length % 2 !== 0) {
    throw new ProviderError(
      "invalid_configuration",
      "Firestore documentPath must have an even number of segments (e.g. users/u1).",
      { provider: "firebase", operation: "validate document path" },
    );
  }
  return segments.join("/");
}

export function encodeFirestoreValue(value: DocumentValue): FirestoreRawValue {
  if (value === null) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ProviderError(
        "invalid_configuration",
        "Firestore numeric fields must be finite numbers.",
        { provider: "firebase", operation: "encode Firestore value" },
      );
    }
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => encodeFirestoreValue(item)) } };
  }
  if (typeof value === "object") {
    const typed = value as Record<string, unknown>;
    if (typed.__type === "timestamp" && typeof typed.value === "string") {
      return { timestampValue: typed.value };
    }
    if (typed.__type === "reference" && typeof typed.path === "string") {
      return { referenceValue: typed.path };
    }
    if (
      typed.__type === "geopoint" &&
      typeof typed.latitude === "number" &&
      typeof typed.longitude === "number"
    ) {
      return { geoPointValue: { latitude: typed.latitude, longitude: typed.longitude } };
    }
    if (typed.__type === "bytes" && typeof typed.base64 === "string") {
      return { bytesValue: typed.base64 };
    }
    const fields: Record<string, FirestoreRawValue> = {};
    for (const [key, nested] of Object.entries(typed)) {
      if (nested !== undefined) {
        fields[key] = encodeFirestoreValue(nested as DocumentValue);
      }
    }
    return { mapValue: { fields } };
  }
  throw new ProviderError("invalid_configuration", "Unsupported Firestore value type.", {
    provider: "firebase",
    operation: "encode Firestore value",
  });
}

export function decodeFirestoreValue(raw: FirestoreRawValue | undefined): DocumentValue {
  if (!raw || "nullValue" in raw) return null;
  if (raw.booleanValue !== undefined) return raw.booleanValue;
  if (raw.integerValue !== undefined) return Number(raw.integerValue);
  if (raw.doubleValue !== undefined) return raw.doubleValue;
  if (raw.stringValue !== undefined) return raw.stringValue;
  if (raw.timestampValue !== undefined) {
    return { __type: "timestamp", value: raw.timestampValue };
  }
  if (raw.referenceValue !== undefined) {
    return { __type: "reference", path: raw.referenceValue };
  }
  if (raw.bytesValue !== undefined) {
    return { __type: "bytes", base64: raw.bytesValue };
  }
  if (raw.geoPointValue !== undefined) {
    return {
      __type: "geopoint",
      latitude: Number(raw.geoPointValue.latitude ?? 0),
      longitude: Number(raw.geoPointValue.longitude ?? 0),
    };
  }
  if (raw.arrayValue !== undefined) {
    return (raw.arrayValue.values ?? []).map((item) => decodeFirestoreValue(item));
  }
  if (raw.mapValue !== undefined) {
    return decodeFirestoreFields(raw.mapValue.fields ?? {});
  }
  return null;
}

export function encodeFirestoreFields(
  fields: Readonly<Record<string, DocumentValue>>,
): Record<string, FirestoreRawValue> {
  const result: Record<string, FirestoreRawValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      result[key] = encodeFirestoreValue(value);
    }
  }
  return result;
}

export function decodeFirestoreFields(
  rawFields: Readonly<Record<string, FirestoreRawValue>> | undefined,
): Record<string, DocumentValue> {
  const result: Record<string, DocumentValue> = {};
  if (!rawFields) return result;
  for (const [key, rawValue] of Object.entries(rawFields)) {
    result[key] = decodeFirestoreValue(rawValue);
  }
  return result;
}

function relativeDocumentPath(fullName: string): string {
  const marker = "/documents/";
  const index = fullName.indexOf(marker);
  return index >= 0 ? fullName.slice(index + marker.length) : fullName;
}

function mapRawDocument(
  raw: FirestoreRawDocument,
  subcollections?: readonly string[],
): DocumentRecord {
  const path = relativeDocumentPath(raw.name ?? "");
  const segments = path.split("/");
  const id = segments[segments.length - 1] ?? "";
  const collectionPath = segments.slice(0, -1).join("/");
  return {
    id,
    path,
    collectionPath,
    fields: decodeFirestoreFields(raw.fields),
    ...(raw.createTime ? { createTime: raw.createTime } : {}),
    ...(raw.updateTime ? { updateTime: raw.updateTime } : {}),
    ...(subcollections ? { subcollections } : {}),
  };
}

export class FirebaseFirestoreService implements DocumentDatabaseProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  private get rootDocumentsUrl(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.context.credentials.projectId)}/databases/(default)/documents`;
  }

  private async requestJson<T>(
    url: string,
    init: { readonly method: "GET" | "POST" | "PATCH" | "DELETE"; readonly body?: unknown },
    operation: string,
  ): Promise<T> {
    const token = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      const text = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(response.status, operation, text);
    }
    return (await response.json()) as T;
  }

  async listCollections(parentDocumentPath?: string): Promise<readonly string[]> {
    const parentSuffix = parentDocumentPath
      ? `/${encodeSegments(normalizeFirestorePath(parentDocumentPath, "document"))}`
      : "";
    const data = await this.requestJson<{ readonly collectionIds?: readonly string[] }>(
      `${this.rootDocumentsUrl}${parentSuffix}:listCollectionIds`,
      { method: "POST", body: { pageSize: 100 } },
      "list Firestore collections",
    );
    return data.collectionIds ?? [];
  }

  async listDocuments(query: DocumentQueryInput): Promise<DocumentListResult> {
    const collectionPath = normalizeFirestorePath(query.collectionPath, "collection");
    const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 100);

    if (query.filterField || query.orderByField) {
      const segments = collectionPath.split("/");
      const collectionId = segments[segments.length - 1];
      const parentDocSegments = segments.slice(0, -1);
      const parentUrl = parentDocSegments.length
        ? `${this.rootDocumentsUrl}/${encodeSegments(parentDocSegments.join("/"))}`
        : this.rootDocumentsUrl;

      const structuredQuery: Record<string, unknown> = {
        from: [{ collectionId }],
        limit: pageSize,
      };
      if (query.filterField && query.filterValue !== undefined) {
        structuredQuery.where = {
          fieldFilter: {
            field: { fieldPath: query.filterField },
            op: query.filterOp ?? "EQUAL",
            value: encodeFirestoreValue(query.filterValue),
          },
        };
      }
      if (query.orderByField) {
        structuredQuery.orderBy = [
          {
            field: { fieldPath: query.orderByField },
            direction: query.orderDirection ?? "ASCENDING",
          },
        ];
      }

      const rows = await this.requestJson<readonly { readonly document?: FirestoreRawDocument }[]>(
        `${parentUrl}:runQuery`,
        { method: "POST", body: { structuredQuery } },
        `query Firestore collection ${collectionPath}`,
      );
      const items = rows
        .filter((entry): entry is { readonly document: FirestoreRawDocument } =>
          Boolean(entry.document?.name),
        )
        .map((entry) => mapRawDocument(entry.document));

      return { collectionPath, items };
    }

    const params = new URLSearchParams({ pageSize: String(pageSize) });
    if (query.pageToken) params.set("pageToken", query.pageToken);

    const data = await this.requestJson<{
      readonly documents?: readonly FirestoreRawDocument[];
      readonly nextPageToken?: string;
    }>(
      `${this.rootDocumentsUrl}/${encodeSegments(collectionPath)}?${params.toString()}`,
      { method: "GET" },
      `list Firestore documents in ${collectionPath}`,
    );

    return {
      collectionPath,
      items: (data.documents ?? []).map((doc) => mapRawDocument(doc)),
      ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
    };
  }

  async getDocument(documentPath: string): Promise<DocumentRecord> {
    const normalized = normalizeFirestorePath(documentPath, "document");
    const [doc, subcollections] = await Promise.all([
      this.requestJson<FirestoreRawDocument>(
        `${this.rootDocumentsUrl}/${encodeSegments(normalized)}`,
        { method: "GET" },
        `read Firestore document ${normalized}`,
      ),
      this.listCollections(normalized).catch(() => [] as readonly string[]),
    ]);
    return mapRawDocument(doc, subcollections);
  }

  async createDocument(input: {
    readonly collectionPath: string;
    readonly documentId?: string;
    readonly fields: Readonly<Record<string, DocumentValue>>;
  }): Promise<DocumentRecord> {
    const collectionPath = normalizeFirestorePath(input.collectionPath, "collection");
    const params = new URLSearchParams();
    if (input.documentId?.trim()) {
      const docId = input.documentId.trim();
      if (docId.includes("/") || docId === "." || docId === "..") {
        throw new ProviderError("invalid_configuration", "documentId cannot contain slashes.", {
          provider: "firebase",
          operation: "create Firestore document",
        });
      }
      params.set("documentId", docId);
    }
    const querySuffix = params.toString() ? `?${params.toString()}` : "";
    const created = await this.requestJson<FirestoreRawDocument>(
      `${this.rootDocumentsUrl}/${encodeSegments(collectionPath)}${querySuffix}`,
      {
        method: "POST",
        body: { fields: encodeFirestoreFields(input.fields) },
      },
      `create Firestore document in ${collectionPath}`,
    );
    return mapRawDocument(created);
  }

  async updateDocument(input: {
    readonly documentPath: string;
    readonly fields: Readonly<Record<string, DocumentValue>>;
    readonly merge?: boolean;
  }): Promise<DocumentRecord> {
    const normalized = normalizeFirestorePath(input.documentPath, "document");
    const params = new URLSearchParams();
    if (input.merge !== false) {
      for (const fieldKey of Object.keys(input.fields)) {
        params.append("updateMask.fieldPaths", fieldKey);
      }
    }
    const querySuffix = params.toString() ? `?${params.toString()}` : "";
    const updated = await this.requestJson<FirestoreRawDocument>(
      `${this.rootDocumentsUrl}/${encodeSegments(normalized)}${querySuffix}`,
      {
        method: "PATCH",
        body: { fields: encodeFirestoreFields(input.fields) },
      },
      `update Firestore document ${normalized}`,
    );
    return mapRawDocument(updated);
  }

  async duplicateDocument(input: {
    readonly sourceDocumentPath: string;
    readonly targetDocumentId: string;
    readonly targetCollectionPath?: string;
  }): Promise<DocumentRecord> {
    const source = await this.getDocument(input.sourceDocumentPath);
    return this.createDocument({
      collectionPath: input.targetCollectionPath ?? source.collectionPath,
      documentId: input.targetDocumentId,
      fields: source.fields,
    });
  }

  async deleteDocument(
    documentPath: string,
  ): Promise<{ readonly deleted: true; readonly path: string }> {
    const normalized = normalizeFirestorePath(documentPath, "document");
    await this.requestJson<unknown>(
      `${this.rootDocumentsUrl}/${encodeSegments(normalized)}`,
      { method: "DELETE" },
      `delete Firestore document ${normalized}`,
    );
    return { deleted: true, path: normalized };
  }

  async listIndexes(): Promise<readonly DocumentCollectionIndex[]> {
    const projectId = encodeURIComponent(this.context.credentials.projectId);
    const data = await this.requestJson<{
      readonly indexes?: readonly {
        readonly name?: string;
        readonly queryScope?: string;
        readonly state?: string;
        readonly fields?: readonly {
          readonly fieldPath?: string;
          readonly order?: string;
          readonly arrayConfig?: string;
        }[];
      }[];
    }>(
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/collectionGroups/-/indexes`,
      { method: "GET" },
      "list Firestore indexes",
    );

    return (data.indexes ?? []).map((index) => {
      const fullName = index.name ?? "";
      const match = /\/collectionGroups\/([^/]+)\/indexes\//.exec(fullName);
      return {
        name: fullName,
        collectionGroup: match?.[1] ?? "unknown",
        queryScope: index.queryScope ?? "COLLECTION",
        state: index.state ?? "READY",
        fields: (index.fields ?? []).map((field) => ({
          fieldPath: field.fieldPath ?? "",
          ...(field.order ? { order: field.order } : {}),
          ...(field.arrayConfig ? { arrayConfig: field.arrayConfig } : {}),
        })),
      };
    });
  }
}
