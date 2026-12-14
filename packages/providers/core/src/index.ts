import type { ProviderCapabilities, ProviderConnectionState, ProviderName } from "@foundry/types";
import type { DocumentDatabaseProvider, RealtimeDatabaseProvider } from "./firebase-data";
import type { DatabaseOperationsSnapshot, DatabaseSchemaSnapshot } from "./relational-insights";
import type { SecretsProvider } from "./secrets";

export * from "./firebase-data";
export * from "./secrets";

import type {
  FunctionDetailSummary,
  LogQueryInput,
  LogQueryResult,
  ObservabilityCapabilities,
  PerformanceSummary,
} from "./observability";

export {
  type ErrorGroupEntry,
  type FunctionDeploymentEntry,
  type FunctionDetailSummary,
  type LogQueryInput,
  type LogQueryResult,
  type LogServiceClass,
  type LogSeverityLevel,
  type NormalizedLogEntry,
  type ObservabilityCapabilities,
  type PerformanceSummary,
  type SlowQueryEntry,
  type TablePerformanceEntry,
} from "./observability";

import type {
  DatabaseExposureEntry,
  RlsPolicyMutationInput,
  RlsPolicyMutationResult,
  RlsPolicyPreviewResult,
  SecurityCapabilities,
  SecurityRuleDeployResult,
  SecurityRuleDocument,
  SecurityRulePreviewResult,
  SecurityRuleTarget,
  SecurityScanReport,
} from "./security";

export {
  type DatabaseExposureEntry,
  type NormalizedSecurityFindingInput,
  type RlsPolicyMutationInput,
  type RlsPolicyMutationResult,
  type RlsPolicyPattern,
  type RlsPolicyPreviewResult,
  type SecurityCapabilities,
  type SecurityComponentScore,
  type SecurityDomain,
  type SecurityFindingSeverity,
  type SecurityFindingState,
  type SecurityRuleDeployResult,
  type SecurityRuleDocument,
  type SecurityRulePreviewResult,
  type SecurityRuleTarget,
  type SecurityRuleValidationIssue,
  type SecurityScanReport,
  type SecurityScoreSummary,
  type SecurityTablePolicySummary,
  type StoredSecurityFindingRecord,
} from "./security";

export {
  analyzeDatabaseMaintenance,
  buildDatabaseRelationshipGraph,
  buildSchemaSnapshotFromParts,
  computeSchemaSnapshotFingerprint,
  diffSchemaSnapshots,
  extractIndexColumnsFromDefinition,
  normalizeSchemaSnapshot,
  summarizeSchemaSnapshot,
  type DatabaseActiveActivity,
  type DatabaseBackupMetadata,
  type DatabaseConnectionSummary,
  type DatabaseErdColumnNode,
  type DatabaseErdEdge,
  type DatabaseErdNode,
  type DatabaseIndexRecommendation,
  type DatabaseIndexUsage,
  type DatabaseLockSummary,
  type DatabaseOperationsSnapshot,
  type DatabaseRelationshipGraph,
  type DatabaseSchemaDiff,
  type DatabaseSchemaDiffEntry,
  type DatabaseSchemaDiffSummary,
  type DatabaseSchemaSnapshot,
  type DatabaseSchemaSnapshotCounts,
  type DatabaseTableMaintenance,
  type DatabaseTableSchemaDiff,
  type DatabaseTableSnapshot,
  type IndexRecommendationKind,
  type IndexRecommendationSeverity,
  type SchemaDiffCategory,
  type SchemaDiffChangeType,
} from "./relational-insights";

export type RegisteredProviderName = ProviderName | (string & {});

export type ProviderScalar = string | number | boolean | null;
export type ProviderRecord = Readonly<Record<string, ProviderScalar | ProviderScalar[]>>;

export interface ProviderProjectMetadata {
  readonly id: string;
  readonly name: string;
  readonly provider: RegisteredProviderName;
  readonly region?: string;
  readonly environment?: string;
}

export interface ProviderPage<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly total?: number;
}

export interface DatabaseRowQuery {
  readonly cursor?: string;
  readonly search?: string;
  readonly sortColumn?: string;
  readonly sortDirection?: "asc" | "desc";
}

export interface DatabaseIndex {
  readonly name: string;
  readonly definition: string;
  readonly isUnique: boolean;
  readonly isPrimary: boolean;
}

export interface DatabaseIndexDefinition {
  readonly name?: string;
  readonly column: string;
  readonly isUnique: boolean;
}

export interface DatabaseConstraint {
  readonly name: string;
  readonly type: "primary_key" | "foreign_key" | "unique" | "check" | "exclusion" | "other";
  readonly definition: string;
}

export interface DatabaseRelation {
  readonly name: string;
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly referencedColumns: readonly string[];
}

export interface DatabasePolicy {
  readonly name: string;
  readonly command: string;
  readonly roles: readonly string[];
  readonly usingExpression?: string;
  readonly checkExpression?: string;
}

export interface DatabaseTableStatistics {
  readonly estimatedRowCount: number;
  readonly liveRowCount: number;
  readonly deadRowCount: number;
  readonly totalBytes: number;
  readonly lastVacuum?: string;
  readonly lastAnalyze?: string;
}

export interface DatabaseTableDetails {
  readonly indexes: readonly DatabaseIndex[];
  readonly constraints: readonly DatabaseConstraint[];
  readonly relations: readonly DatabaseRelation[];
  readonly triggers: readonly string[];
  readonly policies: readonly DatabasePolicy[];
  readonly statistics?: DatabaseTableStatistics;
}

export interface DatabaseFunction {
  readonly id: string;
  readonly schema: string;
  readonly name: string;
  readonly returnType: string;
  readonly language: string;
}

export interface DatabaseExtension {
  readonly name: string;
  readonly version: string;
}

export interface DatabaseSchema {
  readonly name: string;
}

export interface DatabaseCatalog {
  readonly schemas: readonly DatabaseSchema[];
  readonly functions: readonly DatabaseFunction[];
  readonly extensions: readonly DatabaseExtension[];
}

export interface DatabaseQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly ProviderRecord[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface DatabaseQueryOptions {
  readonly maxRows?: number;
}

export interface DatabaseColumnDefinition {
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly isPrimaryKey?: boolean;
  readonly isUnique?: boolean;
  readonly defaultValue?: string;
  readonly references?: {
    readonly schema: string;
    readonly table: string;
    readonly column: string;
  };
}

export interface DatabaseColumnAlteration {
  readonly dataType?: string;
  readonly nullable?: boolean;
  readonly defaultValue?: string | null;
}

export type AuthUserStatus = "active" | "invited" | "disabled";

export interface AuthUserIdentity {
  readonly id: string;
  readonly provider: string;
  readonly providerUserId?: string;
  readonly email?: string;
  readonly createdAt?: string;
  readonly lastSignInAt?: string;
  readonly updatedAt?: string;
}

export interface AuthUserFactor {
  readonly id: string;
  readonly factorType: string;
  readonly status: string;
  readonly friendlyName?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface AuthUserSession {
  readonly id: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly refreshedAt?: string;
  readonly notAfter?: string;
  readonly userAgent?: string;
  readonly ip?: string;
  readonly aal?: string;
  readonly tag?: string;
}

export interface NormalizedUser {
  readonly id: string;
  readonly email: string;
  readonly name?: string;
  readonly status: AuthUserStatus;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly phone?: string;
  readonly emailConfirmedAt?: string;
  readonly phoneConfirmedAt?: string;
  readonly emailVerified?: boolean;
  readonly phoneVerified?: boolean;
  readonly invitedAt?: string;
  readonly lastSignInAt?: string;
  readonly bannedUntil?: string;
  readonly role?: string;
  readonly providers?: readonly string[];
  readonly identitiesCount?: number;
  readonly mfaEnabled?: boolean;
  readonly isAnonymous?: boolean;
}

export interface AuthUserSessionsState {
  readonly status: "available" | "unavailable" | "unsupported";
  readonly reason?: string;
  readonly items: readonly AuthUserSession[];
}

export interface AuthUserDetail extends NormalizedUser {
  readonly identities: readonly AuthUserIdentity[];
  readonly factors: readonly AuthUserFactor[];
  readonly userMetadata: Readonly<Record<string, unknown>>;
  readonly appMetadata: Readonly<Record<string, unknown>>;
  readonly sessions: AuthUserSessionsState;
  readonly permissionsContext?: {
    readonly appRole?: string;
    readonly isSuperAdmin?: boolean;
    readonly isAnonymous?: boolean;
    readonly note: string;
  };
}

export interface AuthUserQuery {
  readonly page?: number;
  readonly perPage?: number;
  readonly search?: string;
  readonly provider?: string;
  readonly verification?: "all" | "verified" | "unverified";
  readonly status?: "all" | AuthUserStatus;
}

export interface AuthUserListResult {
  readonly items: readonly NormalizedUser[];
  readonly total?: number;
  readonly page: number;
  readonly perPage: number;
  readonly hasNextPage: boolean;
  readonly nextCursor?: string;
}

export interface CreateAuthUserInput {
  readonly email: string;
  readonly password?: string;
  readonly name?: string;
  readonly phone?: string;
  readonly emailConfirm?: boolean;
  readonly phoneConfirm?: boolean;
  readonly role?: string;
  readonly userMetadata?: Readonly<Record<string, unknown>>;
  readonly appMetadata?: Readonly<Record<string, unknown>>;
}

export interface UpdateAuthUserInput {
  readonly email?: string;
  readonly phone?: string;
  readonly password?: string;
  readonly name?: string;
  readonly emailConfirm?: boolean;
  readonly phoneConfirm?: boolean;
  readonly banDuration?: string;
  readonly role?: string;
  readonly userMetadata?: Readonly<Record<string, unknown>>;
  readonly appMetadata?: Readonly<Record<string, unknown>>;
}

export interface AuthRecoveryActionInput {
  readonly userId: string;
  readonly email?: string;
  readonly type: "recovery" | "invite" | "magiclink" | "verification";
  readonly redirectTo?: string;
}

export interface AuthRecoveryActionResult {
  readonly status: "sent" | "generated" | "unsupported";
  readonly type: AuthRecoveryActionInput["type"];
  readonly delivery: "server_dispatch" | "link_generated";
  readonly message: string;
  readonly email?: string;
}

export interface AuthCapabilities {
  readonly users: boolean;
  readonly createUser: boolean;
  readonly updateUser: boolean;
  readonly deleteUser: boolean;
  readonly banUser: boolean;
  readonly verifyUser: boolean;
  readonly passwordReset: boolean;
  readonly metadataEdit: boolean;
  readonly sessionList: boolean;
  readonly sessionRevoke: boolean;
  readonly providerConfig: boolean;
  readonly analytics: boolean;
}

export interface AuthProviderConfigEntry {
  readonly id: string;
  readonly name: string;
  readonly category: "email" | "phone" | "oauth" | "sso" | "anonymous" | "other";
  readonly enabled: boolean;
  readonly misconfigured?: boolean;
  readonly issues: readonly string[];
  readonly details?: string;
}

export interface AuthHealthIssue {
  readonly severity: "critical" | "warning" | "info";
  readonly code: string;
  readonly title: string;
  readonly detail: string;
}

export interface AuthConfigSummary {
  readonly provider: ProviderName;
  readonly status: "available" | "unavailable" | "unsupported";
  readonly reason?: string;
  readonly siteUrl?: string;
  readonly externalEmailEnabled?: boolean;
  readonly mailerAutoconfirm?: boolean;
  readonly disableSignup?: boolean;
  readonly jwtExpirySeconds?: number;
  readonly providers: readonly AuthProviderConfigEntry[];
  readonly healthIssues: readonly AuthHealthIssue[];
}

export interface AuthAnalyticsSeriesPoint {
  readonly date: string;
  readonly signups: number;
  readonly signIns: number;
}

export interface AuthProviderDistributionEntry {
  readonly provider: string;
  readonly users: number;
  readonly percentage: number;
}

export interface AuthAnalyticsSummary {
  readonly provider: ProviderName;
  readonly status: "available" | "partial" | "unavailable";
  readonly source: "database_and_admin" | "admin_api" | "database" | "snapshots";
  readonly reason?: string;
  readonly capturedAt: string;
  readonly totalUsers: number | null;
  readonly activeUsers: number | null;
  readonly invitedUsers: number | null;
  readonly disabledUsers: number | null;
  readonly verifiedUsers: number | null;
  readonly unverifiedUsers: number | null;
  readonly mfaUsers?: number | null;
  readonly activeSessions?: number | null;
  readonly signups24h: number | null;
  readonly signups7d: number | null;
  readonly signups30d: number | null;
  readonly activeSignIns24h: number | null;
  readonly activeSignIns7d: number | null;
  readonly activeSignIns30d: number | null;
  readonly providerDistribution: readonly AuthProviderDistributionEntry[];
  readonly dailyActivity: readonly AuthAnalyticsSeriesPoint[];
  readonly notes: readonly string[];
}

export interface NormalizedTable {
  readonly id: string;
  readonly name: string;
  readonly kind: "table" | "collection" | "realtime";
  readonly schema?: string;
  readonly rowCount?: number;
  readonly isView?: boolean;
  readonly isMaterializedView?: boolean;
}

export interface NormalizedColumn {
  readonly id: string;
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly defaultValue?: string;
  readonly isPrimaryKey: boolean;
  readonly isIdentity: boolean;
}

export interface NormalizedRow {
  readonly id: string;
  readonly values: ProviderRecord;
  readonly identity?: {
    readonly column: string;
    readonly value: ProviderScalar;
  };
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** Normalized representation of a provider storage object or virtual folder prefix. */
export interface NormalizedFile {
  readonly id: string;
  readonly name: string;
  readonly bucket: string;
  readonly path?: string;
  readonly bucketId?: string;
  readonly isFolder?: boolean;
  readonly visibility?: "public" | "private";
  readonly sizeBytes?: number;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly etag?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly lastAccessedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Normalized storage bucket metadata across providers. */
export interface NormalizedStorageBucket {
  readonly id: string;
  readonly name: string;
  readonly public: boolean;
  readonly visibility: "public" | "private";
  readonly fileSizeLimitBytes?: number;
  readonly allowedMimeTypes?: readonly string[];
  readonly owner?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly objectCount?: number;
  readonly totalBytes?: number;
}

/** Explicit provider storage capability matrix used for graceful UI and API degradation. */
export interface StorageCapabilities {
  readonly listBuckets: boolean;
  readonly createBucket: boolean;
  readonly updateBucket: boolean;
  readonly deleteBucket: boolean;
  readonly listObjects: boolean;
  readonly uploadObject: boolean;
  readonly downloadObject: boolean;
  readonly previewObject: boolean;
  readonly signedUrls: boolean;
  readonly moveObject: boolean;
  readonly copyObject: boolean;
  readonly deleteObject: boolean;
  readonly analytics: boolean;
  readonly exposureInspection: boolean;
  readonly databaseMetrics: boolean;
}

/** Query parameters for listing objects and virtual folder prefixes within a bucket. */
export interface StorageListQuery {
  readonly bucket: string;
  readonly prefix?: string;
  readonly search?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly sortBy?: "name" | "updated_at" | "created_at" | "last_accessed_at" | "size";
  readonly sortOrder?: "asc" | "desc";
}

/** Paginated object and folder listing result for a bucket prefix. */
export interface StorageListResult {
  readonly bucket: string;
  readonly prefix: string;
  readonly items: readonly NormalizedFile[];
  readonly limit: number;
  readonly offset: number;
  readonly total?: number;
  readonly hasMore: boolean;
}

/** Parameters for creating a normalized storage bucket. */
export interface CreateBucketInput {
  readonly id: string;
  readonly name?: string;
  readonly public?: boolean;
  readonly fileSizeLimitBytes?: number | null;
  readonly allowedMimeTypes?: readonly string[] | null;
}

/** Parameters for updating mutable bucket settings. */
export interface UpdateBucketInput {
  readonly public?: boolean;
  readonly fileSizeLimitBytes?: number | null;
  readonly allowedMimeTypes?: readonly string[] | null;
}

/** Parameters for uploading an object via the backend server boundary. */
export interface StorageUploadInput {
  readonly bucket: string;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly upsert?: boolean;
}

/** Parameters for moving/renaming or copying a storage object. */
export interface StorageMoveCopyInput {
  readonly sourceBucket: string;
  readonly sourcePath: string;
  readonly destinationBucket?: string;
  readonly destinationPath: string;
}

/** Short-lived private signed URL issued on demand for controlled object access. */
export interface StorageSignedUrlResult {
  readonly bucket: string;
  readonly path: string;
  readonly visibility: "public" | "private";
  readonly signedUrl: string;
  readonly expiresInSeconds: number;
  readonly expiresAt: string;
}

/** Server-downloaded storage object payload used for streaming downloads or bounded previews. */
export interface StorageObjectDownloadResult {
  readonly bucket: string;
  readonly path: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly etag?: string;
  readonly cacheControl?: string;
  readonly bytes: Uint8Array;
}

/** Bounded preview payload for an object stored in a connected bucket. */
export interface StorageObjectPreview {
  readonly bucket: string;
  readonly path: string;
  readonly visibility: "public" | "private";
  readonly mode: "text" | "json" | "image" | "binary";
  readonly contentType: string;
  readonly sizeBytes?: number;
  readonly etag?: string;
  readonly cacheControl?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly lastAccessedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly textContent?: string;
  readonly dataBase64?: string;
  readonly truncated?: boolean;
  readonly reason?: string;
}

/** Storage bucket exposure or permission policy warning derived from real metadata. */
export interface StorageExposureWarning {
  readonly id: string;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly category:
    "public_bucket" | "missing_rls" | "permissive_policy" | "unrestricted_upload" | "unavailable";
  readonly bucket?: string;
  readonly policyName?: string;
  readonly title: string;
  readonly detail: string;
  readonly remediation: string;
}

/** Security exposure report across storage buckets and storage schema policies. */
export interface StorageExposureSummary {
  readonly status: "available" | "partial" | "unavailable" | "unsupported";
  readonly reason?: string;
  readonly publicBucketCount: number;
  readonly privateBucketCount: number;
  readonly rlsEnabledOnObjects?: boolean;
  readonly rlsEnabledOnBuckets?: boolean;
  readonly warnings: readonly StorageExposureWarning[];
  readonly checkedAt: string;
}

/** Storage consumption rollup for a single bucket. */
export interface StorageBucketUsageEntry {
  readonly bucket: string;
  readonly public: boolean;
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly largestObjectPath?: string;
  readonly largestObjectBytes?: number;
  readonly lastModifiedAt?: string;
}

/** MIME type distribution entry across observed storage objects. */
export interface StorageMimeBreakdownEntry {
  readonly mimeType: string;
  readonly objectCount: number;
  readonly totalBytes: number;
}

/** Candidate unused, zero-byte, stale, or temporary storage object for operator review. */
export interface StorageOrphanCandidate {
  readonly bucket: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly contentType?: string;
  readonly updatedAt?: string;
  readonly lastAccessedAt?: string;
  readonly reason: "zero_byte_object" | "stale_unaccessed" | "temporary_prefix";
  readonly detail: string;
}

/** Real storage usage and analytics report derived from database or Storage REST metrics. */
export interface StorageAnalyticsSummary {
  readonly status: "available" | "partial" | "unavailable";
  readonly source: "postgres" | "storage_api" | "mixed";
  readonly reason?: string;
  readonly capturedAt: string;
  readonly totalBytes: number;
  readonly totalObjects: number;
  readonly totalBuckets: number;
  readonly publicBuckets: number;
  readonly privateBuckets: number;
  readonly largestBuckets: readonly StorageBucketUsageEntry[];
  readonly largestFiles: readonly NormalizedFile[];
  readonly mimeBreakdown: readonly StorageMimeBreakdownEntry[];
  readonly orphanCandidates: readonly StorageOrphanCandidate[];
  readonly scanTruncated?: boolean;
}

export interface NormalizedFunction {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly status: "active" | "failed" | "deploying" | "disabled";
  readonly runtime?: string;
  readonly region?: string;
  readonly version?: number;
  readonly verifyJwt?: boolean;
  readonly entrypointPath?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly invocations24h?: number | null;
  readonly errorCount24h?: number | null;
  readonly errorRate?: number | null;
  readonly avgLatencyMs?: number | null;
  readonly p95LatencyMs?: number | null;
}

export interface NormalizedLog {
  readonly id: string;
  readonly timestamp: string;
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly source?: string;
}

export interface NormalizedMetric {
  readonly name: string;
  readonly value: number;
  readonly unit?: string;
  readonly timestamp: string;
}

export interface NormalizedFinding {
  readonly id: string;
  readonly title: string;
  readonly severity: "low" | "medium" | "high" | "critical";
  readonly state: "open" | "resolved" | "ignored";
  readonly description?: string;
  readonly createdAt?: string;
}

export interface DatabaseProvider {
  listTables(): Promise<readonly NormalizedTable[]>;
  listRows(table: string, query?: DatabaseRowQuery | string): Promise<ProviderPage<NormalizedRow>>;
  executeQuery?(query: string, options?: DatabaseQueryOptions): Promise<DatabaseQueryResult>;
  estimateQueryRows?(query: string): Promise<number | undefined>;
  listColumns?(table: string): Promise<readonly NormalizedColumn[]>;
  describeTable?(table: string): Promise<DatabaseTableDetails>;
  describeCatalog?(): Promise<DatabaseCatalog>;
  captureSchemaSnapshot?(): Promise<DatabaseSchemaSnapshot>;
  inspectOperations?(): Promise<DatabaseOperationsSnapshot>;
  createTable?(
    schema: string,
    table: string,
    columns: readonly DatabaseColumnDefinition[],
  ): Promise<NormalizedTable>;
  addColumn?(table: string, column: DatabaseColumnDefinition): Promise<NormalizedColumn>;
  alterColumn?(table: string, column: string, changes: DatabaseColumnAlteration): Promise<void>;
  createIndex?(table: string, index: DatabaseIndexDefinition): Promise<DatabaseIndex>;
  insertRow?(table: string, values: ProviderRecord): Promise<NormalizedRow>;
  updateRow?(
    table: string,
    identity: { readonly column: string; readonly value: ProviderScalar },
    values: ProviderRecord,
  ): Promise<NormalizedRow>;
  updateRows?(
    table: string,
    identities: readonly { readonly column: string; readonly value: ProviderScalar }[],
    values: ProviderRecord,
  ): Promise<readonly NormalizedRow[]>;
  deleteRow?(
    table: string,
    identity: { readonly column: string; readonly value: ProviderScalar },
  ): Promise<NormalizedRow>;
  deleteRows?(
    table: string,
    identities: readonly { readonly column: string; readonly value: ProviderScalar }[],
  ): Promise<readonly NormalizedRow[]>;
}

export interface AuthProvider {
  listUsers(cursor?: string): Promise<ProviderPage<NormalizedUser>>;
  getAuthCapabilities?(): Promise<AuthCapabilities>;
  queryUsers?(query?: AuthUserQuery): Promise<AuthUserListResult>;
  getUser?(userId: string): Promise<AuthUserDetail>;
  createUser?(input: CreateAuthUserInput): Promise<AuthUserDetail>;
  updateUser?(userId: string, input: UpdateAuthUserInput): Promise<AuthUserDetail>;
  deleteUser?(userId: string): Promise<{ readonly deleted: true; readonly userId: string }>;
  sendRecovery?(input: AuthRecoveryActionInput): Promise<AuthRecoveryActionResult>;
  revokeUserSessions?(
    userId: string,
    sessionId?: string,
  ): Promise<{
    readonly revokedCount: number;
    readonly userId: string;
    readonly sessionId?: string;
  }>;
  getAuthConfig?(): Promise<AuthConfigSummary>;
  getAuthAnalytics?(): Promise<AuthAnalyticsSummary>;
}

/** Provider-neutral object storage contract implemented by storage adapters. */
export interface StorageProvider {
  listFiles(bucket?: string, cursor?: string): Promise<ProviderPage<NormalizedFile>>;
  getStorageCapabilities?(): Promise<StorageCapabilities>;
  listBuckets?(): Promise<readonly NormalizedStorageBucket[]>;
  createBucket?(input: CreateBucketInput): Promise<NormalizedStorageBucket>;
  updateBucket?(bucket: string, input: UpdateBucketInput): Promise<NormalizedStorageBucket>;
  deleteBucket?(
    bucket: string,
    options?: { readonly emptyFirst?: boolean },
  ): Promise<{
    readonly deleted: boolean;
    readonly bucket: string;
    readonly removedObjects?: number;
  }>;
  listObjects?(query: StorageListQuery): Promise<StorageListResult>;
  uploadObject?(input: StorageUploadInput): Promise<NormalizedFile>;
  downloadObject?(bucket: string, path: string): Promise<StorageObjectDownloadResult>;
  previewObject?(bucket: string, path: string, maxBytes?: number): Promise<StorageObjectPreview>;
  createSignedUrl?(
    bucket: string,
    path: string,
    expiresInSeconds?: number,
  ): Promise<StorageSignedUrlResult>;
  moveObject?(input: StorageMoveCopyInput): Promise<{
    readonly moved: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }>;
  copyObject?(input: StorageMoveCopyInput): Promise<{
    readonly copied: boolean;
    readonly sourceBucket: string;
    readonly sourcePath: string;
    readonly destinationBucket: string;
    readonly destinationPath: string;
  }>;
  deleteObjects?(
    bucket: string,
    paths: readonly string[],
  ): Promise<{
    readonly deletedCount: number;
    readonly bucket: string;
    readonly deletedPaths: readonly string[];
  }>;
  getStorageAnalytics?(): Promise<StorageAnalyticsSummary>;
  inspectStorageExposure?(): Promise<StorageExposureSummary>;
}

export interface FunctionsProvider {
  listFunctions(): Promise<readonly NormalizedFunction[]>;
  getFunctionDetail?(functionId: string): Promise<FunctionDetailSummary>;
  getObservabilityCapabilities?(): Promise<ObservabilityCapabilities>;
}

export interface LogsProvider {
  listLogs(input?: {
    readonly cursor?: string;
    readonly since?: string;
  }): Promise<ProviderPage<NormalizedLog>>;
  queryLogs?(query?: LogQueryInput): Promise<LogQueryResult>;
}

export interface MetricsProvider {
  listMetrics(input?: {
    readonly names?: readonly string[];
    readonly since?: string;
  }): Promise<readonly NormalizedMetric[]>;
  getPerformanceSummary?(): Promise<PerformanceSummary>;
}

export interface SecurityProvider {
  listFindings(): Promise<readonly NormalizedFinding[]>;
  getSecurityCapabilities?(): Promise<SecurityCapabilities>;
  runSecurityScan?(): Promise<SecurityScanReport>;
  listTablePolicies?(schema?: string): Promise<readonly DatabaseExposureEntry[]>;
  previewRlsMutation?(input: RlsPolicyMutationInput): Promise<RlsPolicyPreviewResult>;
  applyRlsMutation?(input: RlsPolicyMutationInput): Promise<RlsPolicyMutationResult>;
  listSecurityRules?(): Promise<readonly SecurityRuleDocument[]>;
  previewRulesDeployment?(input: {
    readonly target: SecurityRuleTarget;
    readonly source: string;
  }): Promise<SecurityRulePreviewResult>;
  deploySecurityRules?(input: {
    readonly target: SecurityRuleTarget;
    readonly source: string;
  }): Promise<SecurityRuleDeployResult>;
}

export interface ProviderServices {
  readonly database?: DatabaseProvider;
  readonly documentDatabase?: DocumentDatabaseProvider;
  readonly realtimeDatabase?: RealtimeDatabaseProvider;
  readonly auth?: AuthProvider;
  readonly storage?: StorageProvider;
  readonly functions?: FunctionsProvider;
  readonly logs?: LogsProvider;
  readonly metrics?: MetricsProvider;
  readonly security?: SecurityProvider;
  readonly secrets?: SecretsProvider;
}

export interface ProviderConnectionResult {
  readonly state: ProviderConnectionState;
  readonly checkedAt: string;
  readonly reason?: string;
}

export interface BackendProvider {
  readonly name: RegisteredProviderName;
  readonly services: ProviderServices;
  connect(): Promise<ProviderConnectionResult>;
  disconnect(): Promise<void>;
  testConnection(): Promise<{ ok: true } | { ok: false; reason: string }>;
  getProjectMetadata(): Promise<ProviderProjectMetadata>;
  getCapabilities(): Promise<ProviderCapabilities>;
}

export type ProviderErrorCode =
  | "provider_not_registered"
  | "provider_unavailable"
  | "connection_failed"
  | "invalid_configuration"
  | "permission_missing"
  | "capability_unsupported";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: RegisteredProviderName;
  readonly operation: string;
  readonly retryable: boolean;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options: {
      readonly provider: RegisteredProviderName;
      readonly operation: string;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "ProviderError";
    this.code = code;
    this.provider = options.provider;
    this.operation = options.operation;
    this.retryable = options.retryable ?? false;
  }
}

export function requireCapability(
  capabilities: ProviderCapabilities,
  capability: keyof ProviderCapabilities,
  context: { readonly provider: RegisteredProviderName; readonly operation: string },
): void {
  if (!capabilities[capability]) {
    throw new ProviderError(
      "capability_unsupported",
      `${context.operation} is not supported by ${context.provider}.`,
      context,
    );
  }
}

export function permissionMissing(context: {
  readonly provider: RegisteredProviderName;
  readonly operation: string;
}): ProviderError {
  return new ProviderError(
    "permission_missing",
    `${context.provider} did not grant permission for ${context.operation}.`,
    context,
  );
}

export interface ProviderFactoryContext {
  readonly connectionId: string;
  readonly projectId: string;
  readonly credentials: Readonly<Record<string, string>>;
}

export interface BackendProviderFactory {
  readonly name: RegisteredProviderName;
  create(context: ProviderFactoryContext): Promise<BackendProvider>;
}

export type ProviderLifecycleState = "created" | "connected" | "closed";

export class ProviderLifecycle {
  private state: ProviderLifecycleState = "created";

  constructor(readonly provider: BackendProvider) {}

  get status(): ProviderLifecycleState {
    return this.state;
  }

  async connect(): Promise<ProviderConnectionResult> {
    if (this.state === "closed") {
      throw new ProviderError(
        "provider_unavailable",
        "A closed provider cannot be connected again.",
        {
          provider: this.provider.name,
          operation: "connect",
        },
      );
    }

    const result = await this.provider.connect();
    if (result.state === "healthy" || result.state === "degraded") {
      this.state = "connected";
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.state === "closed") {
      return;
    }

    await this.provider.disconnect();
    this.state = "closed";
  }
}

export class ProviderRegistry {
  private readonly factories = new Map<RegisteredProviderName, BackendProviderFactory>();

  register(factory: BackendProviderFactory): void {
    if (this.factories.has(factory.name)) {
      throw new ProviderError(
        "invalid_configuration",
        `A factory for ${factory.name} is already registered.`,
        {
          provider: factory.name,
          operation: "register provider factory",
        },
      );
    }
    this.factories.set(factory.name, factory);
  }

  list(): readonly RegisteredProviderName[] {
    return [...this.factories.keys()];
  }

  async create(
    name: RegisteredProviderName,
    context: ProviderFactoryContext,
  ): Promise<ProviderLifecycle> {
    const factory = this.factories.get(name);
    if (!factory) {
      throw new ProviderError(
        "provider_not_registered",
        `No provider factory is registered for ${name}.`,
        {
          provider: name,
          operation: "create provider",
        },
      );
    }

    const provider = await factory.create(context);
    if (provider.name !== name) {
      throw new ProviderError(
        "invalid_configuration",
        `Factory ${name} returned ${provider.name}.`,
        {
          provider: name,
          operation: "create provider",
        },
      );
    }

    return new ProviderLifecycle(provider);
  }
}
