# ADR-0001 — Phase 1 stack and deviations from the build plan

Status: Accepted (Phase 1) · Date: 2026-12-13

## Decisions
1. **Backend: Fastify 5 + TypeScript (modular monolith)** instead of NestJS.
   Reason: smaller surface, no decorator/metadata build step, hooks give the same pipeline
   (Correlation ID → AuthN → session-bound tenant → permission → validation → handler → audit).
   Module boundaries follow SDS domains (`src/modules/*`). Revisit if the team prefers NestJS.
2. **Frontend: Vite + React PWA** (vite-plugin-pwa) instead of Next.js. The app is a client-side PWA
   behind auth; SSR brings no benefit. The service worker caches only the shell; `/api` is NetworkOnly.
3. **PostgreSQL RLS** on every tenant table, `FORCE ROW LEVEL SECURITY`; two DB roles:
   `mindos_admin` (migrations, BYPASSRLS) and `mindos_app` (runtime, NOBYPASSRLS).
4. **Tenant and role come from the server-side session** (`auth_sessions.active_membership_id`),
   re-read on every request. Tokens carry only `sub` + `sid`.
5. **Phone number is globally unique per identity** (open decision #2 in the plan) — one identity,
   many clinic memberships (SDS Ch9). Reversible before production data exists.
6. **Dev/test database: `embedded-postgres`** (PostgreSQL 17 binaries from npm), because the EDB
   installer is not downloadable from this network. Not used in staging/production.
7. Secrets: `.env` in development only. Vault + field-level encryption arrive with the first L3 data (Phase 3).

## Not yet done (tracked)
- Vault/KMS and field-level encryption helper (needed before any clinical table).
- Real SMS provider adapter; consent texts pending legal review (versions are `2026-12-draft-1`).
- CI pipeline (repo has no remote yet).
