export type DocumentScalar = string | number | boolean | null;

export type DocumentValue =
  | DocumentScalar
  | { readonly __type: "timestamp"; readonly value: string }
  | { readonly __type: "reference"; readonly path: string }
  | { readonly __type: "geopoint"; readonly latitude: number; readonly longitude: number }
  | { readonly __type: "bytes"; readonly base64: string }
  | readonly DocumentValue[]
  | { readonly [key: string]: DocumentValue };

export interface DocumentRecord {
  readonly id: string;
  readonly path: string;
  readonly collectionPath: string;
  readonly fields: Readonly<Record<string, DocumentValue>>;
  readonly createTime?: string;
  readonly updateTime?: string;
  readonly subcollections?: readonly string[];
}

export type DocumentFilterOperator = "EQUAL" | "LESS_THAN" | "GREATER_THAN" | "ARRAY_CONTAINS";

export interface DocumentQueryInput {
  readonly collectionPath: string;
  readonly parentDocumentPath?: string;
  readonly pageSize?: number;
  readonly pageToken?: string;
  readonly filterField?: string;
  readonly filterOp?: DocumentFilterOperator;
  readonly filterValue?: DocumentValue;
  readonly orderByField?: string;
  readonly orderDirection?: "ASCENDING" | "DESCENDING";
}

export interface DocumentListResult {
  readonly collectionPath: string;
  readonly items: readonly DocumentRecord[];
  readonly nextPageToken?: string;
}

export interface DocumentCollectionIndex {
  readonly name: string;
  readonly collectionGroup: string;
  readonly queryScope: string;
  readonly state: string;
  readonly fields: readonly {
    readonly fieldPath: string;
    readonly order?: string;
    readonly arrayConfig?: string;
  }[];
}

export interface DocumentDatabaseProvider {
  listCollections(parentDocumentPath?: string): Promise<readonly string[]>;
  listDocuments(query: DocumentQueryInput): Promise<DocumentListResult>;
  getDocument(documentPath: string): Promise<DocumentRecord>;
  createDocument(input: {
    readonly collectionPath: string;
    readonly documentId?: string;
    readonly fields: Readonly<Record<string, DocumentValue>>;
  }): Promise<DocumentRecord>;
  updateDocument(input: {
    readonly documentPath: string;
    readonly fields: Readonly<Record<string, DocumentValue>>;
    readonly merge?: boolean;
  }): Promise<DocumentRecord>;
  duplicateDocument(input: {
    readonly sourceDocumentPath: string;
    readonly targetDocumentId: string;
    readonly targetCollectionPath?: string;
  }): Promise<DocumentRecord>;
  deleteDocument(documentPath: string): Promise<{ readonly deleted: true; readonly path: string }>;
  listIndexes?(): Promise<readonly DocumentCollectionIndex[]>;
}

export interface RealtimeDatabaseNode {
  readonly path: string;
  readonly value: unknown;
  readonly shallowKeys?: readonly string[];
}

export interface RealtimeDatabaseProvider {
  isConfigured(): boolean;
  readNode(path?: string, options?: { readonly shallow?: boolean }): Promise<RealtimeDatabaseNode>;
  writeNode(input: {
    readonly path: string;
    readonly value: unknown;
    readonly merge?: boolean;
  }): Promise<RealtimeDatabaseNode>;
  deleteNode(path: string): Promise<{ readonly deleted: true; readonly path: string }>;
  exportJson(path?: string): Promise<string>;
  importJson(input: {
    readonly path: string;
    readonly jsonText: string;
  }): Promise<{ readonly path: string; readonly importedBytes: number }>;
}
