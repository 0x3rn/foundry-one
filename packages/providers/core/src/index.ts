import type { ProviderCapabilities, ProviderConnectionState, ProviderName } from "@foundry/types";
import type { DatabaseOperationsSnapshot, DatabaseSchemaSnapshot } from "./relational-insights";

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

export type ProviderScalar = string | number | boolean | null;
export type ProviderRecord = Readonly<Record<string, ProviderScalar | ProviderScalar[]>>;

export interface ProviderProjectMetadata {
  readonly id: string;
  readonly name: string;
  readonly provider: ProviderName;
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

export interface NormalizedFile {
  readonly id: string;
  readonly name: string;
  readonly bucket: string;
  readonly sizeBytes?: number;
  readonly contentType?: string;
  readonly updatedAt?: string;
}

export interface NormalizedFunction {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "failed" | "deploying" | "disabled";
  readonly runtime?: string;
  readonly updatedAt?: string;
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

export interface StorageProvider {
  listFiles(bucket?: string, cursor?: string): Promise<ProviderPage<NormalizedFile>>;
}

export interface FunctionsProvider {
  listFunctions(): Promise<readonly NormalizedFunction[]>;
}

export interface LogsProvider {
  listLogs(input?: {
    readonly cursor?: string;
    readonly since?: string;
  }): Promise<ProviderPage<NormalizedLog>>;
}

export interface MetricsProvider {
  listMetrics(input?: {
    readonly names?: readonly string[];
    readonly since?: string;
  }): Promise<readonly NormalizedMetric[]>;
}

export interface SecurityProvider {
  listFindings(): Promise<readonly NormalizedFinding[]>;
}

export interface ProviderServices {
  readonly database?: DatabaseProvider;
  readonly auth?: AuthProvider;
  readonly storage?: StorageProvider;
  readonly functions?: FunctionsProvider;
  readonly logs?: LogsProvider;
  readonly metrics?: MetricsProvider;
  readonly security?: SecurityProvider;
}

export interface ProviderConnectionResult {
  readonly state: ProviderConnectionState;
  readonly checkedAt: string;
  readonly reason?: string;
}

export interface BackendProvider {
  readonly name: ProviderName;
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
  readonly provider: ProviderName;
  readonly operation: string;
  readonly retryable: boolean;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options: {
      readonly provider: ProviderName;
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
  context: { readonly provider: ProviderName; readonly operation: string },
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
  readonly provider: ProviderName;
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
  readonly name: ProviderName;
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
  private readonly factories = new Map<ProviderName, BackendProviderFactory>();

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

  list(): readonly ProviderName[] {
    return [...this.factories.keys()];
  }

  async create(name: ProviderName, context: ProviderFactoryContext): Promise<ProviderLifecycle> {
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
