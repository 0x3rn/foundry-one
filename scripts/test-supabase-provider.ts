import assert from "node:assert/strict";
import test from "node:test";
import {
  createSupabaseProvider,
  parseSupabaseCredentials,
  SupabaseProvider,
  SupabaseCredentialError,
  type SupabaseDatabaseClient,
  type SupabaseHttpClient,
} from "@foundry/providers-supabase";
import { ProviderError } from "@foundry/providers-core";

function clientFor(
  responses: Readonly<Record<string, { status: number; body?: unknown }>>,
): SupabaseHttpClient {
  return {
    async request(url) {
      const response = responses[url] ?? { status: 404 };
      return {
        status: response.status,
        json: async () => response.body ?? {},
      };
    },
  };
}

const credentials = {
  projectUrl: "https://foundry.supabase.co",
  serviceRoleKey: "service-role-secret",
  managementApiToken: "management-secret",
};

test("Supabase credential parsing rejects unsafe or incomplete input", () => {
  assert.throws(
    () => parseSupabaseCredentials({ projectUrl: "http://foundry.supabase.co" }),
    (error: unknown) => error instanceof SupabaseCredentialError,
  );
  assert.throws(
    () => parseSupabaseCredentials({ projectUrl: "https://foundry.supabase.co" }),
    (error: unknown) => error instanceof SupabaseCredentialError,
  );

  assert.deepEqual(parseSupabaseCredentials(credentials), credentials);
});

test("Supabase adapter reports partial permissions as degraded capabilities", async () => {
  const provider = createSupabaseProvider(
    credentials,
    clientFor({
      "https://foundry.supabase.co/auth/v1/health": { status: 200 },
      "https://foundry.supabase.co/storage/v1/bucket": { status: 403 },
      "https://api.supabase.com/v1/projects/foundry": {
        status: 200,
        body: { name: "Foundry Sandbox", region: "us-east-1" },
      },
    }),
  );

  const connection = await provider.connect();
  assert.equal(connection.state, "degraded");
  assert.equal(provider.services.auth !== undefined, true);
  assert.equal(provider.services.storage !== undefined, true);

  const capabilities = await provider.getCapabilities();
  assert.equal(capabilities.projectMetadata, true);
  assert.equal(capabilities.auth, true);
  assert.equal(capabilities.storage, false);

  assert.deepEqual(await provider.getProjectMetadata(), {
    id: "foundry",
    name: "Foundry Sandbox",
    provider: "supabase",
    region: "us-east-1",
    environment: "production",
  });
});

test("Supabase adapter normalizes auth and storage resources without returning credentials", async () => {
  const provider = createSupabaseProvider(
    { ...credentials, managementApiToken: undefined },
    clientFor({
      "https://foundry.supabase.co/auth/v1/admin/users?page=1": {
        status: 200,
        body: {
          users: [
            {
              id: "user-1",
              email: "person@example.com",
              user_metadata: { name: "Person" },
              created_at: "2026-09-09T00:00:00.000Z",
            },
          ],
        },
      },
      "https://foundry.supabase.co/storage/v1/bucket": {
        status: 200,
        body: [{ id: "bucket-1", name: "uploads" }],
      },
    }),
  );

  const users = await provider.services.auth?.listUsers();
  assert.deepEqual(users?.items[0], {
    id: "user-1",
    email: "person@example.com",
    name: "Person",
    status: "active",
    createdAt: "2026-09-09T00:00:00.000Z",
  });
  assert.deepEqual(await provider.services.storage?.listFiles(), {
    items: [{ id: "bucket-1", name: "uploads", bucket: "default" }],
  });
  assert.equal(
    JSON.stringify(await provider.getProjectMetadata()).includes("service-role-secret"),
    false,
  );
});

test("Supabase adapter normalizes permission and unavailable errors without secret leakage", async () => {
  const provider = createSupabaseProvider(
    credentials,
    clientFor({
      "https://foundry.supabase.co/auth/v1/admin/users?page=1": { status: 403 },
    }),
  );

  await assert.rejects(
    () => provider.services.auth?.listUsers(),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, "permission_missing");
      assert.equal(error.message.includes("service-role-secret"), false);
      return true;
    },
  );

  const disconnected = createSupabaseProvider(
    credentials,
    clientFor({
      "https://foundry.supabase.co/auth/v1/health": { status: 503 },
      "https://foundry.supabase.co/storage/v1/bucket": { status: 503 },
      "https://api.supabase.com/v1/projects/foundry": { status: 503 },
    }),
  );
  assert.equal((await disconnected.connect()).state, "disconnected");
});

test("Supabase database adapter introspects safely and paginates rows", async () => {
  const rows = Array.from({ length: 51 }, (_, index) => ({
    id: index + 1,
    label: `row-${index + 1}`,
  }));
  const executedQueries: string[] = [];
  const database: SupabaseDatabaseClient = {
    async query(query) {
      executedQueries.push(query);
      if (query.includes("c.relkind IN")) {
        return [
          {
            schema_name: "public",
            table_name: "orders",
            table_type: "BASE TABLE",
            row_count: "50",
          },
        ];
      }
      if (query.includes("FROM pg_proc")) {
        return [
          {
            oid: 42,
            schema_name: "public",
            function_name: "recalculate_total",
            return_type: "trigger",
            language_name: "plpgsql",
          },
        ];
      }
      if (query.includes("information_schema.schemata")) {
        return [{ schema_name: "public" }];
      }
      if (query.includes("FROM pg_extension")) {
        return [{ extname: "pgcrypto", extversion: "1.3" }];
      }
      if (query.includes("information_schema.columns")) {
        return [
          {
            column_name: "id",
            data_type: "integer",
            is_nullable: "NO",
            column_default: "nextval('orders_id_seq'::regclass)",
            is_identity: "YES",
            is_primary_key: true,
          },
        ];
      }
      if (query.includes("FROM pg_indexes")) {
        return [
          {
            indexname: "orders_pkey",
            indexdef: "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
          },
        ];
      }
      if (query.includes("FROM pg_constraint")) {
        return [{ name: "orders_pkey", contype: "p", definition: "PRIMARY KEY (id)" }];
      }
      if (query.includes("information_schema.referential_constraints")) {
        return [];
      }
      if (query.includes("information_schema.triggers")) {
        return [{ trigger_name: "orders_updated_at" }];
      }
      if (query.includes("FROM pg_policies")) {
        return [
          {
            policyname: "orders_read",
            cmd: "SELECT",
            roles: ["authenticated"],
            qual: "(tenant_id = auth.uid())",
            with_check: null,
          },
        ];
      }
      if (query.includes("pg_stat_user_tables")) {
        return [
          {
            estimated_row_count: "50",
            live_row_count: "48",
            dead_row_count: "2",
            total_bytes: "8192",
            last_vacuum: "2026-09-10 06:00:00+00",
            last_analyze: null,
          },
        ];
      }
      if (query.includes("information_schema.key_column_usage")) {
        return [{ column_name: "id" }];
      }
      if (query.includes("DELETE FROM") && query.includes(" IN (")) {
        return [rows[0], rows[1]];
      }
      if (query.includes("UPDATE") && query.includes(" IN (")) {
        return [rows[0], rows[1]];
      }
      if (query.includes("SELECT 1 AS ok")) return [];
      return rows;
    },
    async end() {},
  };
  const provider = new SupabaseProvider(
    parseSupabaseCredentials({
      ...credentials,
      managementApiToken: undefined,
      databaseUrl: "postgresql://db.example/foundry",
    }),
    clientFor({
      "https://foundry.supabase.co/auth/v1/health": { status: 200 },
      "https://foundry.supabase.co/storage/v1/bucket": { status: 200 },
    }),
    database,
  );

  assert.equal((await provider.connect()).state, "healthy");
  const tables = await provider.services.database?.listTables();
  assert.deepEqual(tables?.[0], {
    id: "public.orders",
    name: "orders",
    schema: "public",
    kind: "table",
    isView: false,
    isMaterializedView: false,
    rowCount: 50,
  });
  const queryResult = await provider.services.database?.executeQuery?.(
    "SELECT id, label FROM public.orders",
    { maxRows: 1 },
  );
  assert.deepEqual(queryResult && { ...queryResult, durationMs: 0 }, {
    columns: ["id", "label"],
    rows: [{ id: 1, label: "row-1" }],
    rowCount: 51,
    truncated: true,
    durationMs: 0,
  });
  assert.ok((queryResult?.durationMs ?? -1) >= 0);
  assert.deepEqual(await provider.services.database?.describeCatalog?.(), {
    schemas: [{ name: "public" }],
    functions: [
      {
        id: "public.recalculate_total.42",
        schema: "public",
        name: "recalculate_total",
        returnType: "trigger",
        language: "plpgsql",
      },
    ],
    extensions: [{ name: "pgcrypto", version: "1.3" }],
  });
  assert.deepEqual(await provider.services.database?.listColumns?.("public.orders"), [
    {
      id: "public.orders.id",
      name: "id",
      dataType: "integer",
      nullable: false,
      defaultValue: "nextval('orders_id_seq'::regclass)",
      isPrimaryKey: true,
      isIdentity: true,
    },
  ]);
  assert.deepEqual(await provider.services.database?.describeTable?.("public.orders"), {
    indexes: [
      {
        name: "orders_pkey",
        definition: "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
        isUnique: true,
        isPrimary: true,
      },
    ],
    constraints: [{ name: "orders_pkey", type: "primary_key", definition: "PRIMARY KEY (id)" }],
    relations: [],
    triggers: ["orders_updated_at"],
    policies: [
      {
        name: "orders_read",
        command: "SELECT",
        roles: ["authenticated"],
        usingExpression: "(tenant_id = auth.uid())",
      },
    ],
    statistics: {
      estimatedRowCount: 50,
      liveRowCount: 48,
      deadRowCount: 2,
      totalBytes: 8192,
      lastVacuum: "2026-09-10 06:00:00+00",
    },
  });
  await provider.services.database?.createTable?.("public", "invoices", [
    {
      name: "id",
      dataType: "uuid",
      nullable: false,
      isPrimaryKey: true,
      defaultValue: "gen_random_uuid()",
    },
    {
      name: "total",
      dataType: "numeric",
      nullable: false,
      isUnique: true,
      references: { schema: "public", table: "accounts", column: "id" },
    },
  ]);
  await provider.services.database?.addColumn?.("public.orders", {
    name: "notes",
    dataType: "text",
    nullable: true,
  });
  await provider.services.database?.alterColumn?.("public.orders", "notes", {
    dataType: "varchar(120)",
    nullable: false,
    defaultValue: "'n/a'",
  });
  assert.ok(
    executedQueries.some((query) =>
      query.includes(
        'ALTER TABLE "public"."orders" ALTER COLUMN "notes" TYPE varchar(120), ALTER COLUMN "notes" SET NOT NULL, ALTER COLUMN "notes" SET DEFAULT \'n/a\'',
      ),
    ),
  );
  const createdIndex = await provider.services.database?.createIndex?.("public.orders", {
    name: "orders_label_idx",
    column: "label",
    isUnique: false,
  });
  assert.deepEqual(createdIndex, {
    name: "orders_label_idx",
    definition: 'CREATE INDEX "orders_label_idx" ON "public"."orders" ("label")',
    isUnique: false,
    isPrimary: false,
  });
  assert.ok(executedQueries.some((query) => query.includes('CREATE TABLE "public"."invoices"')));
  assert.ok(
    executedQueries.some((query) =>
      query.includes('"total" numeric UNIQUE REFERENCES "public"."accounts" ("id") NOT NULL'),
    ),
  );
  assert.ok(executedQueries.some((query) => query.includes('ALTER TABLE "public"."orders"')));
  await assert.rejects(
    () =>
      provider.services.database?.createTable?.("public", "unsafe", [
        { name: "value", dataType: "money; DROP TABLE users", nullable: true },
      ]),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.alterColumn?.("public.orders", "notes", {
        defaultValue: "now(); DROP TABLE users",
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.createIndex?.("public.orders", {
        name: "orders_label_idx; DROP TABLE users",
        column: "label",
        isUnique: true,
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.createTable?.("public", "invalid_unique", [
        { name: "id", dataType: "uuid", nullable: false, isPrimaryKey: true, isUnique: true },
      ]),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.addColumn?.("public.orders", {
        name: "unsafe_reference",
        dataType: "integer",
        nullable: true,
        references: { schema: "public", table: "accounts; DROP TABLE users", column: "id" },
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.createTable?.("public", "unsafe_default", [
        {
          name: "value",
          dataType: "text",
          nullable: false,
          defaultValue: "now(); DROP TABLE users",
        },
      ]),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.addColumn?.("public.orders", {
        name: "id2",
        dataType: "uuid",
        nullable: false,
        isPrimaryKey: true,
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  const page = await provider.services.database?.listRows("public.orders");
  assert.equal(page?.items.length, 50);
  assert.equal(page?.nextCursor, "50");
  assert.deepEqual(page?.items[0]?.identity, { column: "id", value: 1 });
  const filtered = await provider.services.database?.listRows("public.orders", {
    search: "row-2",
    sortColumn: "label",
    sortDirection: "desc",
  });
  assert.equal(filtered?.items.length, 50);
  await assert.rejects(
    () =>
      provider.services.database?.listRows("public.orders", { sortDirection: "sideways" as "asc" }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  const inserted = await provider.services.database?.insertRow?.("public.orders", { label: "new" });
  assert.equal(inserted?.values.label, "row-1");
  const updated = await provider.services.database?.updateRow?.(
    "public.orders",
    { column: "id", value: 1 },
    { label: "updated" },
  );
  assert.equal(updated?.values.id, 1);
  const deleted = await provider.services.database?.deleteRow?.("public.orders", {
    column: "id",
    value: 1,
  });
  assert.equal(deleted?.values.id, 1);
  const bulkDeleted = await provider.services.database?.deleteRows?.("public.orders", [
    { column: "id", value: 2 },
    { column: "id", value: 3 },
  ]);
  assert.equal(bulkDeleted?.length, 2);
  const bulkUpdated = await provider.services.database?.updateRows?.(
    "public.orders",
    [
      { column: "id", value: 2 },
      { column: "id", value: 3 },
    ],
    { label: "bulk-updated" },
  );
  assert.equal(bulkUpdated?.length, 2);
  await assert.rejects(
    () =>
      provider.services.database?.updateRows?.("public.orders", [{ column: "id", value: 2 }], {
        id: 10,
      }),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () =>
      provider.services.database?.deleteRows?.("public.orders", [
        { column: "id", value: 2 },
        { column: "other", value: 3 },
      ]),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () => provider.services.database?.insertRow?.("public.orders", {}),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    () => provider.services.database?.listRows("public.orders;DROP TABLE users"),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_configuration",
  );
  await provider.disconnect();
});

test("Supabase catalog introspection serializes reads for single-connection clients", async () => {
  let activeQueries = 0;
  const database: SupabaseDatabaseClient = {
    async query(query) {
      assert.equal(activeQueries, 0);
      activeQueries += 1;
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (query.includes("information_schema.schemata")) {
          return [{ schema_name: "public" }];
        }
        if (query.includes("FROM pg_proc")) {
          return [
            {
              oid: 7,
              schema_name: "public",
              function_name: "health",
              return_type: "boolean",
              language_name: "sql",
            },
          ];
        }
        if (query.includes("FROM pg_extension")) {
          return [{ extname: "pgcrypto", extversion: "1.3" }];
        }
        throw new Error(`unexpected query: ${query}`);
      } finally {
        activeQueries -= 1;
      }
    },
    async end() {},
  };
  const provider = new SupabaseProvider(
    parseSupabaseCredentials({ ...credentials, databaseUrl: "postgresql://db.example/foundry" }),
    clientFor({}),
    database,
  );

  await assert.doesNotReject(async () => {
    assert.deepEqual(await provider.services.database?.describeCatalog(), {
      schemas: [{ name: "public" }],
      functions: [
        {
          id: "public.health.7",
          schema: "public",
          name: "health",
          returnType: "boolean",
          language: "sql",
        },
      ],
      extensions: [{ name: "pgcrypto", version: "1.3" }],
    });
  });
});

test("Supabase database adapter estimates affected rows and sanitizes query errors without leaking credentials", async () => {
  const database: SupabaseDatabaseClient = {
    async query(query) {
      if (query.startsWith("EXPLAIN (FORMAT JSON)")) {
        return [{ "QUERY PLAN": [{ Plan: { "Plan Rows": 42 } }] } as never];
      }
      if (query.includes("BROKEN")) {
        throw new Error(
          'syntax error near "BROKEN" on postgresql://postgres:supersecret@db.example/foundry',
        );
      }
      return [];
    },
    async end() {},
  };
  const provider = new SupabaseProvider(
    parseSupabaseCredentials({ ...credentials, databaseUrl: "postgresql://db.example/foundry" }),
    clientFor({}),
    database,
  );

  const estimated = await provider.services.database?.estimateQueryRows?.(
    "DELETE FROM public.orders;",
  );
  assert.equal(estimated, 42);
  assert.equal(
    await provider.services.database?.estimateQueryRows?.("SELECT 1; DELETE FROM public.orders;"),
    undefined,
  );

  await assert.rejects(
    async () => {
      await provider.services.database?.executeQuery?.("SELECT BROKEN FROM public.orders");
    },
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.match(error.message, /syntax error near "BROKEN"/);
      assert.doesNotMatch(error.message, /supersecret/);
      return true;
    },
  );
});

test("Supabase database adapter captures normalized schema snapshots and operational maintenance telemetry with graceful degradation", async () => {
  let activeQueries = 0;
  const database: SupabaseDatabaseClient = {
    async query(query) {
      assert.equal(activeQueries, 0);
      activeQueries += 1;
      try {
        if (query.includes("information_schema.schemata")) {
          return [{ schema_name: "public" }];
        }
        if (query.includes("FROM pg_proc")) {
          return [
            {
              oid: 10,
              schema_name: "public",
              function_name: "touch_updated_at",
              return_type: "trigger",
              language_name: "plpgsql",
            },
          ];
        }
        if (query.includes("FROM pg_extension")) {
          return [{ extname: "pgcrypto", extversion: "1.3" }];
        }
        if (query.includes("c.relkind IN")) {
          return [
            {
              schema_name: "public",
              table_name: "orders",
              table_type: "BASE TABLE",
              row_count: "100",
            },
          ];
        }
        if (query.includes("information_schema.columns")) {
          return [
            {
              table_schema: "public",
              table_name: "orders",
              column_name: "id",
              data_type: "uuid",
              is_nullable: "NO",
              column_default: "gen_random_uuid()",
              is_identity: "NO",
              is_primary_key: true,
            },
            {
              table_schema: "public",
              table_name: "orders",
              column_name: "customer_id",
              data_type: "uuid",
              is_nullable: "NO",
              column_default: null,
              is_identity: "NO",
              is_primary_key: false,
            },
          ];
        }
        if (query.includes("FROM pg_indexes")) {
          return [
            {
              schemaname: "public",
              tablename: "orders",
              indexname: "orders_pkey",
              indexdef: "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
            },
          ];
        }
        if (query.includes("FROM pg_constraint")) {
          return [
            {
              schema_name: "public",
              table_name: "orders",
              name: "orders_pkey",
              contype: "p",
              definition: "PRIMARY KEY (id)",
            },
            {
              schema_name: "public",
              table_name: "orders",
              name: "orders_customer_id_fkey",
              contype: "f",
              definition: "FOREIGN KEY (customer_id) REFERENCES auth.users(id)",
            },
          ];
        }
        if (query.includes("information_schema.referential_constraints")) {
          return [];
        }
        if (query.includes("information_schema.triggers")) {
          return [
            {
              event_object_schema: "public",
              event_object_table: "orders",
              trigger_name: "orders_touch_updated_at",
            },
          ];
        }
        if (query.includes("FROM pg_policies")) {
          return [
            {
              schemaname: "public",
              tablename: "orders",
              policyname: "orders_select_own",
              cmd: "SELECT",
              roles: ["authenticated"],
              qual: "(auth.uid() = customer_id)",
              with_check: null,
            },
          ];
        }
        if (query.includes("COUNT(*)::int AS total_connections")) {
          return [
            {
              total_connections: 12,
              active_connections: 3,
              idle_connections: 8,
              idle_in_transaction_connections: 1,
              waiting_connections: 0,
              max_connections: 100,
            },
          ];
        }
        if (query.includes("FROM pg_stat_activity") && query.includes("query_preview")) {
          return [
            {
              pid: 401,
              username: "postgres",
              application_name: "foundry",
              state: "active",
              wait_event_type: null,
              wait_event: null,
              duration_ms: 2500,
              query_preview: "SELECT * FROM orders WHERE password=supersecret",
            },
          ];
        }
        if (query.includes("FROM pg_locks")) {
          throw new Error("permission denied for pg_locks");
        }
        if (query.includes("FROM pg_stat_user_tables")) {
          return [
            {
              schema_name: "public",
              table_name: "orders",
              table_bytes: 16384,
              index_bytes: 8192,
              total_bytes: 24576,
              estimated_rows: 100,
              live_rows: 100,
              dead_rows: 40,
              seq_scans: 20,
              index_scans: 80,
              last_vacuum: "2026-10-16 01:00:00+00",
              last_autovacuum: null,
              last_analyze: "2026-10-16 01:00:00+00",
              last_autoanalyze: null,
            },
          ];
        }
        if (query.includes("FROM pg_stat_user_indexes")) {
          return [
            {
              schema_name: "public",
              table_name: "orders",
              index_name: "orders_pkey",
              definition: "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
              size_bytes: 8192,
              scans: 80,
              tuples_read: 80,
              tuples_fetched: 80,
              is_unique: true,
              is_primary: true,
            },
          ];
        }
        return [];
      } finally {
        activeQueries -= 1;
      }
    },
    async end() {},
  };

  const provider = new SupabaseProvider(
    parseSupabaseCredentials({ ...credentials, databaseUrl: "postgresql://db.example/foundry" }),
    clientFor({
      "https://api.supabase.com/v1/projects/foundry/database/backups": {
        status: 200,
        body: {
          pitr_enabled: true,
          walg_enabled: true,
          backups: [
            {
              status: "COMPLETED",
              inserted_at: "2026-10-16T00:00:00.000Z",
              is_physical_backup: true,
            },
          ],
        },
      },
    }),
    database,
  );

  const snapshot = await provider.services.database?.captureSchemaSnapshot?.();
  assert.ok(snapshot);
  assert.equal(snapshot.tables.length, 1);
  assert.equal(snapshot.tables[0]?.relations.length, 1);
  assert.equal(snapshot.tables[0]?.relations[0]?.referencedTable, "auth.users");
  assert.equal(snapshot.counts.columns, 2);

  const operations = await provider.services.database?.inspectOperations?.();
  assert.ok(operations);
  assert.equal(operations.connections.totalConnections, 12);
  assert.equal(operations.connections.utilizationPercent, 12);
  assert.equal(operations.longRunningActivities[0]?.queryPreview.includes("supersecret"), false);
  assert.deepEqual(operations.degradedMetrics, ["locks"]);
  assert.equal(operations.backup.status, "available");
  assert.equal(operations.backup.pitrEnabled, true);
  assert.equal(operations.backup.backupCount, 1);
});

test("Supabase auth service handles search/filter, CRUD, recovery, provider config, and secret scrubbing", async () => {
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const uid1 = "11111111-1111-4111-8111-111111111111";
  const uid2 = "22222222-2222-4222-8222-222222222222";
  const uid3 = "33333333-3333-4333-8333-333333333333";

  const nowIso = new Date().toISOString();
  const sampleUsers = [
    {
      id: uid1,
      email: "alice@example.com",
      phone: "+15550001111",
      email_confirmed_at: nowIso,
      last_sign_in_at: nowIso,
      created_at: nowIso,
      role: "authenticated",
      user_metadata: { name: "Alice Founder" },
      app_metadata: { provider: "google", providers: ["google", "email"] },
      identities: [
        {
          identity_id: "id-alice-google",
          id: "g-1",
          provider: "google",
          identity_data: { email: "alice@example.com" },
        },
      ],
      factors: [
        { id: "mfa-1", factor_type: "totp", status: "verified", friendly_name: "1Password" },
      ],
    },
    {
      id: uid2,
      email: "banned@example.com",
      created_at: "2026-09-01T00:00:00.000Z",
      banned_until: "2099-01-01T00:00:00.000Z",
      app_metadata: { provider: "email", providers: ["email"] },
      identities: [],
    },
    {
      id: uid3,
      email: "invited@example.com",
      invited_at: nowIso,
      created_at: nowIso,
      app_metadata: { provider: "github", providers: ["github"] },
      identities: [{ id: "gh-1", provider: "github" }],
    },
  ];

  const httpClient: SupabaseHttpClient = {
    async request(url, init) {
      requests.push({ url, method: init.method, ...(init.body ? { body: init.body } : {}) });
      if (url === "https://foundry.supabase.co/auth/v1/health") {
        return { status: 200, json: async () => ({}) };
      }
      if (url === "https://foundry.supabase.co/storage/v1/bucket") {
        return { status: 200, json: async () => [] };
      }
      if (url === "https://api.supabase.com/v1/projects/foundry") {
        return { status: 200, json: async () => ({ name: "Foundry", region: "us-east-1" }) };
      }
      if (url === "https://api.supabase.com/v1/projects/foundry/config/auth") {
        return {
          status: 200,
          json: async () => ({
            site_url: "http://localhost:3000",
            external_email_enabled: true,
            external_phone_enabled: false,
            external_anonymous_users_enabled: false,
            external_google_enabled: true,
            external_google_client_id: "google-client-id",
            external_github_enabled: true,
            external_github_client_id: "",
            mailer_autoconfirm: true,
            disable_signup: false,
            password_min_length: 6,
            jwt_exp: 3600,
          }),
        };
      }
      if (url.startsWith("https://foundry.supabase.co/auth/v1/admin/users?page=1&per_page=")) {
        return { status: 200, json: async () => ({ users: sampleUsers, total: 3 }) };
      }
      if (
        url === `https://foundry.supabase.co/auth/v1/admin/users/${uid1}` &&
        init.method === "GET"
      ) {
        return { status: 200, json: async () => sampleUsers[0] };
      }
      if (url === "https://foundry.supabase.co/auth/v1/admin/users" && init.method === "POST") {
        const parsed = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        if (parsed.email === "leak@example.com") {
          return {
            status: 400,
            json: async () => ({ msg: `rejected service-role-secret for leak` }),
          };
        }
        return {
          status: 201,
          json: async () => ({
            id: "44444444-4444-4444-8444-444444444444",
            email: parsed.email,
            email_confirmed_at: parsed.email_confirm ? nowIso : undefined,
            user_metadata: parsed.user_metadata ?? {},
            app_metadata: parsed.app_metadata ?? { provider: "email", providers: ["email"] },
            created_at: nowIso,
          }),
        };
      }
      if (
        url === `https://foundry.supabase.co/auth/v1/admin/users/${uid2}` &&
        init.method === "PUT"
      ) {
        const parsed = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        return {
          status: 200,
          json: async () => ({
            ...sampleUsers[1],
            ...(parsed.ban_duration === "none" ? { banned_until: null } : {}),
            ...(parsed.email ? { email: parsed.email } : {}),
          }),
        };
      }
      if (
        url === `https://foundry.supabase.co/auth/v1/admin/users/${uid2}` &&
        init.method === "DELETE"
      ) {
        return { status: 200, json: async () => ({}) };
      }
      if (url === "https://foundry.supabase.co/auth/v1/recover" && init.method === "POST") {
        return { status: 200, json: async () => ({}) };
      }
      return { status: 404, json: async () => ({}) };
    },
  };

  const database: SupabaseDatabaseClient = {
    async query(sql, params) {
      if (sql.includes("SELECT 1 AS ok")) return [{ ok: 1 }];
      if (sql.includes("has_table_privilege")) {
        return [{ can_select: true, can_delete: true, can_read_users: true }];
      }
      if (sql.includes("COUNT(*)::int AS active_sessions")) {
        return [{ active_sessions: 1 }];
      }
      if (sql.includes("FROM auth.sessions") && sql.includes("WHERE user_id =")) {
        assert.equal(params?.[0], uid1);
        return [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            created_at: nowIso,
            updated_at: nowIso,
            ip: "127.0.0.1",
            aal: "aal2",
          },
        ];
      }
      if (sql.startsWith("DELETE FROM auth.sessions")) {
        return [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }];
      }
      if (sql.includes("FROM auth.users")) {
        if (sql.includes("total_users")) {
          return [
            {
              total_users: 3,
              disabled_users: 1,
              invited_users: 1,
              verified_users: 1,
              signups_24h: 2,
              signups_7d: 2,
              signups_30d: 3,
              signins_24h: 1,
              signins_7d: 1,
              signins_30d: 1,
            },
          ];
        }
        if (sql.includes("WITH days AS")) {
          return [{ day: nowIso.slice(0, 10), signups: 2, signins: 1 }];
        }
      }
      if (sql.includes("FROM auth.identities")) {
        return [
          { provider: "email", users: 2 },
          { provider: "google", users: 1 },
        ];
      }
      if (sql.includes("FROM auth.mfa_factors")) {
        return [{ mfa_users: 1 }];
      }
      return [];
    },
    async end() {},
  };

  const provider = createSupabaseProvider(
    { ...credentials, databaseUrl: "postgresql://db.example/foundry" },
    httpClient,
    database,
  );
  const auth = provider.services.auth;
  assert.ok(auth);

  const authCaps = await auth.getAuthCapabilities?.();
  assert.equal(authCaps?.users, true);
  assert.equal(authCaps?.sessionList, true);
  assert.equal(authCaps?.sessionRevoke, true);
  assert.equal(authCaps?.providerConfig, true);

  const filtered = await auth.queryUsers?.({
    search: "alice",
    provider: "google",
    verification: "verified",
    status: "active",
  });
  assert.equal(filtered?.total, 1);
  assert.equal(filtered?.items[0]?.id, uid1);

  const bannedList = await auth.queryUsers?.({ status: "disabled" });
  assert.equal(bannedList?.items[0]?.id, uid2);

  const detail = await auth.getUser?.(uid1);
  assert.equal(detail?.identities[0]?.provider, "google");
  assert.equal(detail?.factors[0]?.factorType, "totp");
  assert.equal(detail?.sessions.status, "available");
  assert.equal(detail?.sessions.items.length, 1);

  const created = await auth.createUser?.({
    email: "Created@Example.com",
    password: "password123",
    name: "Created User",
    emailConfirm: true,
    userMetadata: { team: "ops" },
  });
  assert.equal(created?.email, "created@example.com");

  await assert.rejects(
    () => auth.createUser?.({ email: "leak@example.com", password: "password123" }),
    (err: unknown) =>
      err instanceof ProviderError &&
      err.code === "invalid_configuration" &&
      !err.message.includes("service-role-secret") &&
      err.message.includes("[redacted]"),
  );

  const unbanned = await auth.updateUser?.(uid2, { banDuration: "none" });
  assert.equal(unbanned?.status, "active");

  const recovery = await auth.sendRecovery?.({
    userId: uid1,
    email: "alice@example.com",
    type: "recovery",
  });
  assert.equal(recovery?.status, "sent");

  const revoked = await auth.revokeUserSessions?.(uid1);
  assert.equal(revoked?.revokedCount, 1);

  const deleted = await auth.deleteUser?.(uid2);
  assert.equal(deleted?.deleted, true);

  const config = await auth.getAuthConfig?.();
  assert.equal(config?.status, "available");
  assert.ok(config?.healthIssues.some((issue) => issue.code === "oauth_github_missing_client_id"));
  assert.ok(config?.healthIssues.some((issue) => issue.code === "mailer_autoconfirm_enabled"));
  assert.ok(config?.healthIssues.some((issue) => issue.code === "localhost_site_url"));

  const analytics = await auth.getAuthAnalytics?.();
  assert.equal(analytics?.status, "available");
  assert.equal(analytics?.totalUsers, 3);
  assert.equal(analytics?.activeSessions, 1);
  assert.equal(analytics?.mfaUsers, 1);

  // Without DB or Management API token, unsupported capabilities report honest unavailable states.
  const minimalProvider = createSupabaseProvider(
    { projectUrl: credentials.projectUrl, serviceRoleKey: credentials.serviceRoleKey },
    httpClient,
  );
  const minimalAuth = minimalProvider.services.auth;
  assert.ok(minimalAuth);
  const minimalDetail = await minimalAuth.getUser?.(uid1);
  assert.equal(minimalDetail?.sessions.status, "unavailable");
  const minimalConfig = await minimalAuth.getAuthConfig?.();
  assert.equal(minimalConfig?.status, "unavailable");
  const minimalAnalytics = await minimalAuth.getAuthAnalytics?.();
  assert.equal(minimalAnalytics?.source, "admin_api");
  assert.equal(minimalAnalytics?.activeSessions, null);
  await assert.rejects(
    () => minimalAuth.revokeUserSessions?.(uid1),
    (err: unknown) => err instanceof ProviderError && err.code === "capability_unsupported",
  );
  assert.ok(requests.some((req) => req.method === "DELETE"));

  // Timeouts and transport errors map to scrubbed provider_unavailable errors instead of raw DOMException/network leaks.
  const failingProvider = createSupabaseProvider(credentials, {
    async request() {
      const abortErr = new Error(`aborted ${credentials.serviceRoleKey}`);
      abortErr.name = "AbortError";
      throw abortErr;
    },
  });
  await assert.rejects(
    () => failingProvider.services.auth!.queryUsers?.(),
    (err: unknown) =>
      err instanceof ProviderError &&
      err.code === "provider_unavailable" &&
      err.retryable === true &&
      !err.message.includes(credentials.serviceRoleKey),
  );
});

test("Supabase storage service supports bucket CRUD, object operations, bounded signed URLs, analytics, and exposure auditing", async () => {
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  const bucketsState = [
    {
      id: "avatars",
      name: "avatars",
      public: true,
      file_size_limit: 5_242_880,
      allowed_mime_types: ["image/png", "image/jpeg"],
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
    },
    {
      id: "private-docs",
      name: "private-docs",
      public: false,
      created_at: "2026-08-15T00:00:00.000Z",
      updated_at: "2026-10-15T00:00:00.000Z",
    },
  ];

  const storageHttpClient: SupabaseHttpClient = {
    async request(url, init) {
      requests.push({ url, method: init.method, body: init.body });

      if (url === "https://foundry.supabase.co/storage/v1/bucket" && init.method === "GET") {
        return { status: 200, json: async () => bucketsState };
      }

      if (url === "https://foundry.supabase.co/storage/v1/bucket" && init.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as {
          id: string;
          name: string;
          public: boolean;
        };
        bucketsState.push({
          id: parsed.id,
          name: parsed.name,
          public: parsed.public,
          file_size_limit: 10_485_760,
          allowed_mime_types: ["application/pdf"],
          created_at: "2026-11-13T00:00:00.000Z",
          updated_at: "2026-11-13T00:00:00.000Z",
        });
        return { status: 200, json: async () => ({ name: parsed.name }) };
      }

      if (
        url.startsWith("https://foundry.supabase.co/storage/v1/bucket/") &&
        init.method === "GET"
      ) {
        const id = decodeURIComponent(url.split("/bucket/")[1] ?? "");
        const bucket = bucketsState.find((b) => b.id === id);
        return bucket
          ? { status: 200, json: async () => bucket }
          : { status: 404, json: async () => ({ message: "Bucket not found" }) };
      }

      if (
        url.startsWith("https://foundry.supabase.co/storage/v1/bucket/") &&
        init.method === "PUT"
      ) {
        const id = decodeURIComponent(url.split("/bucket/")[1] ?? "");
        const parsed = JSON.parse(String(init.body)) as { public: boolean };
        const bucket = bucketsState.find((b) => b.id === id);
        if (bucket) bucket.public = parsed.public;
        return { status: 200, json: async () => ({ message: "Successfully updated" }) };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/bucket/private-docs" &&
        init.method === "DELETE"
      ) {
        return {
          status: 400,
          json: async () => ({
            message: `Bucket cannot be deleted with ${credentials.serviceRoleKey} token=abc123 until emptied`,
          }),
        };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/bucket/temp-bucket" &&
        init.method === "DELETE"
      ) {
        return { status: 200, json: async () => ({ message: "Deleted" }) };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/object/list/private-docs" &&
        init.method === "POST"
      ) {
        const parsed = JSON.parse(String(init.body)) as { prefix?: string };
        if (parsed.prefix === "2026/") {
          return {
            status: 200,
            json: async () => [
              {
                id: "obj-2",
                name: "summary.json",
                updated_at: "2026-11-12T00:00:00.000Z",
                metadata: { size: 32, mimetype: "application/json" },
              },
            ],
          };
        }
        return {
          status: 200,
          json: async () => [
            { id: null, name: "2026", metadata: null },
            {
              id: "obj-1",
              name: "page.html",
              updated_at: "2026-11-10T00:00:00.000Z",
              metadata: { size: 25, mimetype: "text/html", cacheControl: "max-age=60" },
            },
          ],
        };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/object/list/temp-bucket" &&
        init.method === "POST"
      ) {
        return {
          status: 200,
          json: async () => [
            {
              id: "obj-tmp",
              name: "stale.tmp",
              updated_at: "2026-01-01T00:00:00.000Z",
              metadata: { size: 0, mimetype: "application/octet-stream" },
            },
          ],
        };
      }

      if (
        url.startsWith("https://foundry.supabase.co/storage/v1/object/list/") &&
        init.method === "POST"
      ) {
        return { status: 200, json: async () => [] };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/object/private-docs/2026/note.txt" &&
        init.method === "POST"
      ) {
        return { status: 200, json: async () => ({ Key: "private-docs/2026/note.txt" }) };
      }

      if (
        url ===
          "https://foundry.supabase.co/storage/v1/object/authenticated/private-docs/page.html" &&
        init.method === "GET"
      ) {
        const bytes = new TextEncoder().encode("<script>alert(1)</script>");
        return {
          status: 200,
          headers: { "content-type": "text/html", etag: '"etag-html"' },
          json: async () => ({}),
          arrayBuffer: async () => bytes.buffer,
        };
      }

      if (
        url ===
          "https://foundry.supabase.co/storage/v1/object/sign/private-docs/2026/summary.json" &&
        init.method === "POST"
      ) {
        return {
          status: 200,
          json: async () => ({
            signedURL: "/object/sign/private-docs/2026/summary.json?token=signed-ephemeral",
          }),
        };
      }

      if (
        url === "https://foundry.supabase.co/storage/v1/object/move" ||
        url === "https://foundry.supabase.co/storage/v1/object/copy" ||
        url.startsWith("https://foundry.supabase.co/storage/v1/object/")
      ) {
        return { status: 200, json: async () => ({ message: "ok" }) };
      }

      return { status: 404, json: async () => ({ message: "Not found" }) };
    },
  };

  let inFlight = 0;
  const dbClient: SupabaseDatabaseClient = {
    async query(sql) {
      inFlight += 1;
      assert.equal(inFlight, 1, "storage Postgres queries must run sequentially");
      try {
        if (sql.includes("has_table_privilege")) {
          return [{ allowed: true }] as never;
        }
        if (sql.includes("GROUP BY bucket_id")) {
          return [
            {
              bucket_id: "private-docs",
              object_count: "2",
              total_bytes: "2048",
              last_modified_at: "2026-11-12T00:00:00.000Z",
            },
          ] as never;
        }
        if (sql.includes("INTERVAL '30 days'")) {
          return [
            {
              id: "obj-orphan",
              bucket_id: "private-docs",
              name: "tmp/aborted.tmp",
              size_bytes: "0",
              mime_type: "application/octet-stream",
              cache_control: null,
              created_at: "2026-09-01T00:00:00.000Z",
              updated_at: "2026-09-01T00:00:00.000Z",
              last_accessed_at: null,
            },
          ] as never;
        }
        if (sql.includes("ORDER BY size_bytes DESC")) {
          return [
            {
              id: "obj-big",
              bucket_id: "private-docs",
              name: "2026/summary.json",
              size_bytes: "2048",
              mime_type: "application/json",
              cache_control: "max-age=60",
              created_at: "2026-11-01T00:00:00.000Z",
              updated_at: "2026-11-12T00:00:00.000Z",
              last_accessed_at: null,
            },
          ] as never;
        }
        if (sql.includes("GROUP BY 1")) {
          return [
            { mime_type: "application/json", object_count: "2", total_bytes: "2048" },
          ] as never;
        }
        if (sql.includes("pg_class")) {
          return [
            { relname: "objects", relrowsecurity: false },
            { relname: "buckets", relrowsecurity: true },
          ] as never;
        }
        if (sql.includes("pg_policies")) {
          return [
            {
              tablename: "objects",
              policyname: "Public allow all",
              cmd: "SELECT",
              roles: ["anon"],
              qual: "true",
              with_check: null,
            },
          ] as never;
        }
        return [] as never;
      } finally {
        inFlight -= 1;
      }
    },
    async end() {},
  };

  const provider = createSupabaseProvider(
    {
      ...credentials,
      databaseUrl: "postgresql://postgres:secret@db.foundry.supabase.co:5432/postgres",
    },
    storageHttpClient,
    dbClient,
  );
  const storage = provider.services.storage;
  assert.ok(storage);

  const buckets = await storage.listBuckets?.();
  assert.equal(buckets?.length, 2);
  assert.equal(buckets?.find((b) => b.id === "private-docs")?.totalBytes, 2048);

  const createdBucket = await storage.createBucket?.({ id: "temp-bucket", public: false });
  assert.equal(createdBucket?.id, "temp-bucket");

  const updatedBucket = await storage.updateBucket?.("temp-bucket", { public: true });
  assert.equal(updatedBucket?.public, true);

  // Folders and objects normalize prefixes cleanly.
  const listing = await storage.listObjects?.({ bucket: "private-docs" });
  assert.equal(listing?.items.length, 2);
  assert.equal(listing?.items[0]?.isFolder, true);
  assert.equal(listing?.items[0]?.path, "2026/");

  // HTML preview stays strictly non-executable source text.
  const htmlPreview = await storage.previewObject?.("private-docs", "page.html");
  assert.equal(htmlPreview?.mode, "text");
  assert.equal(htmlPreview?.textContent, "<script>alert(1)</script>");
  assert.ok(
    requests.some((req) => req.url.includes("/storage/v1/object/authenticated/private-docs/")),
  );
  assert.equal(
    requests.some((req) => req.url.includes("/storage/v1/object/public/")),
    false,
  );

  // Private objects get ephemeral signed URLs (never permanent public URLs).
  const signed = await storage.createSignedUrl?.("private-docs", "2026/summary.json", 99_999);
  assert.equal(signed?.expiresInSeconds, 3600);
  assert.equal(
    signed?.signedUrl,
    "https://foundry.supabase.co/storage/v1/object/sign/private-docs/2026/summary.json?token=signed-ephemeral",
  );

  await storage.uploadObject?.({
    bucket: "private-docs",
    path: "2026/note.txt",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/plain",
    upsert: true,
  });
  await storage.moveObject?.({
    sourceBucket: "private-docs",
    sourcePath: "2026/note.txt",
    destinationPath: "2026/renamed.txt",
  });
  await storage.copyObject?.({
    sourceBucket: "private-docs",
    sourcePath: "2026/renamed.txt",
    destinationBucket: "avatars",
    destinationPath: "copied.txt",
  });

  // Errors never leak credentials or signed URL tokens.
  await assert.rejects(
    () => storage.deleteBucket?.("private-docs"),
    (err: unknown) =>
      err instanceof ProviderError &&
      err.code === "invalid_configuration" &&
      !err.message.includes("service-role-secret") &&
      !err.message.includes("abc123"),
  );

  // Emptying bucket deletes objects before calling DELETE /bucket/{id}.
  const emptyDeleted = await storage.deleteBucket?.("temp-bucket", { emptyFirst: true });
  assert.equal(emptyDeleted?.deleted, true);
  assert.equal(emptyDeleted?.removedObjects, 1);

  const analytics = await storage.getStorageAnalytics?.();
  assert.equal(analytics?.source, "postgres");
  assert.equal(analytics?.totalBytes, 2048);
  assert.equal(analytics?.largestFiles[0]?.path, "2026/summary.json");
  assert.equal(analytics?.orphanCandidates[0]?.reason, "temporary_prefix");

  const exposure = await storage.inspectStorageExposure?.();
  assert.equal(exposure?.status, "available");
  assert.ok(exposure?.warnings.some((w) => w.category === "public_bucket"));
  assert.ok(exposure?.warnings.some((w) => w.category === "missing_rls"));
  assert.ok(exposure?.warnings.some((w) => w.category === "permissive_policy"));

  // Without DB, analytics degrades cleanly to Storage API traversal and exposure returns honest partial state.
  const restOnlyProvider = createSupabaseProvider(credentials, storageHttpClient);
  const restAnalytics = await restOnlyProvider.services.storage?.getStorageAnalytics?.();
  assert.equal(restAnalytics?.source, "storage_api");
  const restExposure = await restOnlyProvider.services.storage?.inspectStorageExposure?.();
  assert.equal(restExposure?.status, "partial");
});
