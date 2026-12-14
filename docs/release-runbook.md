# Foundry One — Production Release & Operations Runbook

## 1. Runtime Architecture

- **Web & API runtime:** Next.js `16.4.2` App Router bundled for **Cloudflare Workers** via `@opennextjs/cloudflare` and `wrangler`.
- **Database:** PostgreSQL on **Neon**, accessed through Prisma ORM with `@prisma/adapter-pg` + `pg` (`driverAdapters`).
- **Cache:** **Upstash Redis** REST API (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`), with graceful fallback to in-memory cache when unconfigured.
- **Background jobs:** **Trigger.dev** scheduled tasks (`foundry.metrics.collect`, `foundry.health.check`, `foundry.security.scan`, `foundry.alerts.evaluate`).
- **Observability:** Correlation IDs (`X-Request-Id`), `SecretSafeLogger`, and Sentry HTTP envelope reporting (`SENTRY_DSN`) with mandatory secret redaction.

## 2. Required Secrets & Environment Configuration

Never commit `.env.local` or `.env.test.local`. Configure production secrets via `wrangler secret put` (Cloudflare Workers) and Neon / Trigger.dev dashboards:

1. `DATABASE_URL` — Pooled Neon PostgreSQL connection string (`sslmode=require`).
2. `DIRECT_URL` — Direct Neon PostgreSQL connection string for Prisma migrations.
3. `BETTER_AUTH_SECRET` — Minimum 32-character random secret for Better Auth session signing.
4. `BETTER_AUTH_URL` — Canonical HTTPS origin of the deployed Worker.
5. `FOUNDRY_ENCRYPTION_KEYS` — Versioned AES-256-GCM keyring JSON (`{"activeVersion":1,"keys":{"1":"<base64-32-byte-key>"}}`).
6. Optional operational integrations: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `SENTRY_DSN`, `TRIGGER_SECRET_KEY`.

Verify readiness without printing secrets using `/api/health` or `validateRuntimeEnvironment()`.

## 3. Pre-Release Gate

Execute all checks from the repository root:

```bash
npm run db:validate
npm run typecheck
npm run lint
npm test
npm run test:mvp-hardening
npm run build
```

Verify `apps/web/.open-next/worker.js` is produced cleanly and no client static assets contain secret keys.

## 4. Database Migrations

Apply schema migrations safely against the target Neon database before deploying Worker code changes:

```bash
npx prisma migrate deploy --schema prisma/schema.prisma
```

Never run destructive resets against production.

## 5. Deployment (Cloudflare Workers)

Build and deploy the OpenNext Cloudflare bundle:

```bash
npm run cf:deploy
```

Smoke check the deployed Worker immediately:

1. `GET /api/health` returns `200` with `status: "ok"`, `X-Request-Id` header, and `missingCount: 0`.
2. Unauthenticated `GET /dashboard` redirects to `/login`; `GET /api/me` returns `401`.
3. Security response headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`) are present on `/` and `/dashboard`.
4. Connect a controlled staging Supabase project, run a read-only database query, inspect Auth/Storage/Security/Observability, and verify audit log entries.

## 6. Key Rotation & Rollback

- **Encryption key rotation:** Add key version `N+1` to `FOUNDRY_ENCRYPTION_KEYS`, update `activeVersion` to `N+1`, keep version `N` in `keys` until all `Credential` rows are re-encrypted via `rotate`, then retire version `N`.
- **Rollback:** Use `wrangler rollback` to revert the Cloudflare Worker deployment; keep database migrations additive so previous Worker revisions stay compatible.
