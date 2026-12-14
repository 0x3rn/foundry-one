# Cloudflare-Native Architecture & Provisioning Guide

Foundry One retains **Neon PostgreSQL** (`@prisma/adapter-pg`) and **Better Auth** (storing sessions/users in Neon) while replacing third-party runtime infrastructure with native Cloudflare Workers bindings.

## Binding Architecture

| Workload                               | Cloudflare Binding                                                             | Behavior & Fallback                                                                                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Neon PostgreSQL Pooling**            | `HYPERDRIVE` (`env.HYPERDRIVE`) + Smart Placement (`placement.mode = "smart"`) | Request-scoped `PrismaClient` connects through Hyperdrive's regional connection pool, avoiding cross-request I/O hangs in `workerd`; falls back to `DATABASE_URL` locally.                                     |
| **Client IP Resolution (Better Auth)** | `CF-Connecting-IP` header                                                      | Better Auth reads `["cf-connecting-ip", "x-forwarded-for"]` so auth throttling and session telemetry resolve real visitor IPs.                                                                                 |
| **Analytics & Metadata Cache**         | `FOUNDRY_CACHE` (`kv_namespaces`)                                              | `CloudflareKvCache` implements `CachePort` with KV's 60s minimum TTL and prefix invalidation; falls back to `MemoryCacheStore` locally.                                                                        |
| **Rate Limiting**                      | `API_RATE_LIMITER`, `SQL_RATE_LIMITER` (`ratelimits`)                          | `CloudflareBindingRateLimiter` enforces 60/min API and 30/min SQL limits natively at the edge via `RateLimiterPort`; falls back to `FixedWindowRateLimiter` in Node tests.                                     |
| **AI Diagnostics Assistant**           | `AI` (Workers AI) + optional AI Gateway (`CLOUDFLARE_AI_GATEWAY_ID`)           | Runs `@cf/meta/llama-3.3-70b-instruct-fp8-fast` after mandatory pre-LLM secret scrubbing (`scrubDiagnosticValue` + `assertPromptScrubbed`); falls back to HTTP LLM or deterministic local synthesis.           |
| **Scheduled Background Jobs**          | `triggers.crons` + `FOUNDRY_JOBS_WORKFLOW` (Cloudflare Workflows)              | Custom Worker entrypoint exports `FoundryScheduledWorkflow` with durable `step.do` retries for `*/5 * * * *` (health + alerts), `*/15 * * * *` (metrics cache invalidation), and `0 * * * *` (security scans). |
| **Alert & Webhook Fan-Out**            | `FOUNDRY_EVENTS_QUEUE` (Cloudflare Queues) + Dead-Letter Queue                 | Decouples outbound notifications and signed webhooks via `processFoundryQueueBatch` with per-message `ack()` / `retry()`.                                                                                      |
| **Transactional Email Alerts**         | `EMAIL` (`send_email` binding)                                                 | Dispatches alert emails directly via Cloudflare Email Sending without external SMTP API keys (`FOUNDRY_EMAIL_FROM`).                                                                                           |
| **Observability & Error Grouping**     | `observability.logs` + `observability.traces` + Cloudflare Issues              | `emitCloudflareWorkerLog` emits secret-scrubbed structured JSON to native Workers Logs, Traces, and Issues.                                                                                                    |

## Account Resource Provisioning Commands

Run these once inside `apps/web` after authenticating with Wrangler, then uncomment the corresponding blocks in `wrangler.jsonc`:

```powershell
# 1. Pool direct Neon PostgreSQL connections through Hyperdrive (use your direct non-pooled Neon URL)
npx wrangler hyperdrive create foundry-neon --connection-string="postgresql://user:password@ep-example.us-east-2.aws.neon.tech/foundry_one?sslmode=require"

# 2. Create Workers KV namespace for analytics & metadata caching
npx wrangler kv namespace create FOUNDRY_CACHE

# 3. Create Cloudflare Queues + Dead-Letter Queue for alert and webhook fan-out
npx wrangler queues create foundry-events
npx wrangler queues create foundry-events-dlq

# 4. Enable Email Sending on your onboarded Cloudflare zone domain
npx wrangler email sending enable yourdomain.com

# 5. Store encrypted runtime secrets outside source control (or attach Cloudflare Secrets Store)
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put FOUNDRY_CREDENTIAL_KEY
npx wrangler secret put FOUNDRY_ENCRYPTION_KEYS
npx wrangler secret put DATABASE_URL
```

## Notes on Next.js Runtime (`@opennextjs/cloudflare` vs `vinext`)

Running `npx vinext check` on `apps/web` confirms all App Router pages, 28 API route handlers, `next/headers`, `next/navigation`, `next/link`, and Tailwind CSS are compatible once `@opennextjs/cloudflare` build artifacts are replaced. Foundry One keeps `@opennextjs/cloudflare` + a custom Worker wrapper (`custom-worker.ts`) today so `better-auth/next-js`, Next.js `16.4.2`, and Turborepo workspace resolution deploy immediately while using native Cloudflare bindings (`getCloudflareContext({ async: true })`). Migrating the HTTP frontend shell to `vinext` later only requires switching the outer build adapter because all domain logic already depends on provider/binding ports rather than framework internals.
