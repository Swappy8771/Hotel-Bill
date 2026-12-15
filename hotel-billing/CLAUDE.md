# Hotel Billing SaaS: guidance for developers and AI agents

Specs: ../PRD.md, ../DEVELOPMENT_PLAN.md, ../AI_AGENT_DEVELOPMENT_PLAN.md

## Architecture
Modular monolith, one codebase and one deployment for all hotels (tenants).
Shared PostgreSQL schema, `tenant_id` on every tenant table, Row Level Security (RLS).
- `apps/web/public`: the two screens (Super Admin at `admin.<domain>`, Hotel Admin at `<slug>.<domain>`), served by the API.
- `apps/api`: Fastify + TypeScript API. `migrations/*.sql` run in order by `npm run migrate`.
- Two DB roles. `hb_app` obeys RLS (all tenant requests). `hb_owner` bypasses it (migrations and `src/platform.ts` only).

## Commands
- `npm run db:up` start Postgres (docker, port 5440), then `npm run migrate`
- `npm test` run all tests. `npm run typecheck -w apps/api`
- `npm run dev` start the API

## Non-negotiable rules
1. Every new table has `tenant_id NOT NULL`, RLS enabled and forced, and a policy. The schema-lint test blocks otherwise. Platform-only tables (e.g. `platform_users`) must be added to the reviewed list in `test/schema-lint.test.ts`.
2. Tenant code touches the DB only through `withTenant()` in `src/db.ts`. The owner pool is allowed only in `src/platform.ts`, `src/platformAuth.ts`, `src/platformRoutes.ts`, `src/tenantData.ts` and `src/tenantBackupCli.ts`, which are served only on the `admin.` host. Never use it in tenant routes.
3. The tenant is never taken from a client-supplied value (query, body, header). Only from the subdomain, and later the login token.
4. No tenant-specific code (`if tenant == ...`). Differences live in `tenant_config` or feature flags.
5. Money is integer paise, never floats.
6. GST rates come from the `gst_rates` table, never hard-coded.
7. Invoice numbers are sequential and race-safe. Bills are cancelled or credited, never deleted.
8. Write endpoints are idempotent. Money and permission changes write to `audit_logs`.
9. Order and bill lines store a snapshot of the item name, price and tax code at the time of sale, never a live reference for money. Menu edits must not change past bills.
10. Migrations are backward-compatible (expand, migrate, contract).
11. Orders, lines and bills are never deleted by the app (no DELETE grant). Cancel or void instead.
12. Create endpoints accept an `Idempotency-Key` header (`src/idempotency.ts`). Use `publish()` from `src/realtime.ts` after a commit to push live updates. The realtime rooms are in memory, so running more than one API instance needs Redis pub/sub first.
13. Routes are registered inside the plugin in `server.ts` that loads after the rate-limit and WebSocket plugins. A route declared outside it silently gets no rate limit. Reports and exports use `app.heavyLimit`; logins use `app.loginLimit`.
14. Per-hotel backup: `npm run tenant-backup -- <slug> <file>` and `npm run tenant-restore -- <slug> <file> --yes` (restores into the same schema version only, saves a before-copy, needs a database role allowed to set `session_replication_role`).
15. Offline: only orders, items and kitchen requests can be queued (`apps/web/public/offline.js`). Billing and payment must stay online, because invoice numbers come from the server. Anything a device may send later needs a client-chosen id and an idempotency key. The sync engine is plain JS and is tested in Node (`test/offline.test.ts`). The screens are tested by hand with `e2e/`.
16. Add each new tenant table to `TENANT_TABLES` in `test/isolation.test.ts`.

## Definition of Done
Reviewed, tests pass (including isolation), audit log added where needed, demonstrated on staging.
