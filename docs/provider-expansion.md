# Provider Expansion Architecture Guide

Foundry One isolates every backend integration behind capability-driven TypeScript contracts in `@foundry/providers-core`. Adding a new backend provider requires authoring a conforming adapter and registering its `BackendProviderFactory` in `ProviderRegistry` rather than adding provider branches to core dashboard, analytics, or security logic.

## Core Contract Surface

A new provider package implements `BackendProviderFactory` and `BackendProvider`:

- **`name` (`RegisteredProviderName`)**: Unique lowercase identifier (for example `"neon"`, `"postgres"`, `"cloudflare-d1"`, `"turso"`, `"mongodb-atlas"`, or `"upstash"`).
- **`connect()`, `disconnect()`, `testConnection()`**: Executed through `ProviderLifecycle` so closed or unhealthy connections fail deterministically with typed `ProviderError` codes (`provider_unavailable`, `connection_failed`, `invalid_configuration`, `permission_missing`, `capability_unsupported`).
- **`getCapabilities()`**: Explicit boolean capability matrix (`projectMetadata`, `relationalDatabase`, `documentDatabase`, `realtimeDatabase`, `sql`, `auth`, `storage`, `functions`, `logs`, `metrics`, `security`). Unsupported operations must throw `capability_unsupported` via `requireCapability(...)` instead of returning empty arrays or faked success.
- **`services` (`ProviderServices`)**: Populate only the interfaces the provider natively supports:
  - `database`: Relational metadata, table inspection, schema snapshots, read/write SQL execution.
  - `documentDatabase` / `realtimeDatabase`: Document collections or JSON tree operations (used by Firebase or document databases).
  - `auth`, `storage`, `functions`, `logs`, `metrics`, `security`, `secrets`: Optional capability sub-services.

## Provider Blueprints

| Provider                              | Primary Capabilities                                                                                                      | Optional / Unsupported                                                                                    | Auth & Credential Model                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Neon**                              | `relationalDatabase`, `sql`, `metrics`, `security` (PG role/SSL/privilege audit), branch metadata                         | `auth: false`, `storage: false`, `functions: false`                                                       | Neon API key + Postgres pooled TLS connection string encrypted in `CredentialVault`         |
| **PostgreSQL (Standalone)**           | `relationalDatabase`, `sql`, `database` insights (tables, indexes, locks, bloat, backups), `security` (RLS & role grants) | `functions: false`, `storage: false`, `auth: false`                                                       | Standard TLS `postgresql://` DSN with least-privilege inspector + optional admin credential |
| **Cloudflare D1**                     | `relationalDatabase`, `sql`, query latency & size `metrics`, schema snapshots                                             | `auth: false`, `storage: false` (export/backup metadata exposed via `inspectOperations()` when supported) | Cloudflare Account ID + scoped D1 API token                                                 |
| **Turso / libSQL**                    | `relationalDatabase`, `sql`, multi-region replica `metrics`, token rotation metadata                                      | `auth: false`, `storage: false`, `functions: false`                                                       | Organization token + database group auth JWT                                                |
| **MongoDB Atlas**                     | `documentDatabase`, cluster `metrics`, Atlas alert/audit `logs`, `security` (IP allowlists & SCRAM roles)                 | Relational `sql: false`                                                                                   | Atlas Service Account OAuth2 or Digest API keys + project ID                                |
| **Upstash (Redis / QStash / Vector)** | `metrics` (ops/sec, memory, hit rate), queue/topic `logs`, `secrets` token rotation                                       | `relationalDatabase: false`, `sql: false`, `auth: false`                                                  | Upstash email/API key or scoped Redis REST token                                            |

## Integration Checklist for New Providers

1. **Create Workspace Package**: Add `packages/providers/<name>` depending on `@foundry/providers-core` and `@foundry/types` with `"main": "src/index.ts"`.
2. **Credential Parsing & Validation**: Reject malformed keys/DSNs locally before saving; store secrets encrypted via `@foundry/encryption` (`CredentialVault`) and never log raw credentials.
3. **Map Metrics to Standard Keys**: Emit canonical snapshot names (`database_size_bytes`, `storage_size_bytes`, `bandwidth_bytes`, `auth_users`, `function_invocations`, `function_errors`, `firestore_reads`, `firestore_writes`) so cross-project analytics, cost estimation, and anomaly baselines work automatically without custom analytics code.
4. **Enforce Capability Boundaries**: Guard every unimplemented surface with `requireCapability(...)` so callers return HTTP `422 UNSUPPORTED_CAPABILITY` consistently.
5. **Register Factory & Verify**: Register the factory in `ProviderRegistry` and write a terminal contract test exercising `ProviderLifecycle`, capability checks, and transient vs permanent error mapping.
