# HabiZ Operations, Release & Rollback Runbook

## 1. Deployed Release & Readiness Gates
- **Release SHA telemetry:** `/api/health` includes `version` (`VERCEL_GIT_COMMIT_SHA.slice(0, 7)`), `timestamp`, and `requestId`.
- **Liveness probe (public, cheap, zero DB queries):** `GET /api/health` and `GET /api/health?lite=1` return `200 { status: "ok", mode: "liveness" }`.
- **Readiness probe (connectivity + required columns + required schema version):** `GET /api/health?ready=1` validates required environment variables, pings Supabase within a 3.5s `AbortController` deadline, checks required hardening columns (`habits.archived_at`, `habits.schedule_history`, `habit_tracking.row_version`, `seasons.actual_end_date`), and verifies `schema_migrations` contains `20261214_01_security_and_reliability_hardening`. Returns `503` when degraded, misconfigured, or unmigrated, without leaking secrets.
- **Startup/release env check:** Run `validateReleaseEnv(process.env, { target: 'production' })` from `api/_routes/env-check.js` before promoting any preview or production release.

## 2. Database Migration Rollout Order
All SQL files in `supabase/` are idempotent and additive. Apply in Supabase SQL Editor (or staging CI before prod):
1. Baseline schemas (`complete_security_schema.sql` through `reminders_cascade_milestone_fix.sql`)
2. `supabase/habit_schedule_columns.sql`
3. `supabase/seasons_ended_at.sql`
4. `supabase/habit_tracking_row_version.sql`
5. `supabase/security_and_reliability_hardening.sql`

Verification gate: `node tests/migration-check.mjs` tests clean fresh install, populated upgrade path, two-pass idempotency, two-tenant RLS isolation, composite ownership FKs, URL trigger, and atomic RPCs.

## 3. Application Rollback vs Schema Rollback
- **Routine app rollback (safe, data-preserving):** Redeploy/promote the previous Vercel deployment SHA directly from Vercel Deployments. **Never drop additive columns (`schedule_history`, `row_version`, `actual_end_date`, `digest_enabled`, etc.) during a routine frontend/API rollback** — existing routes ignore extra additive columns safely, whereas dropping columns destroys user history.
- **Database restore (emergency only):** Restore Supabase Point-in-Time Recovery (PITR) snapshot in a staging branch first, verify row counts and `schema_migrations`, then promote or replay post-cutoff logs cleanly.

## 4. Scheduler & Alerting Telemetry
- External cron scheduler invokes `POST /api/push-send` every 5–15 minutes and `POST /api/digest` weekly with header `x-cron-secret: $CRON_SECRET`.
- Every invocation records aggregate non-PII metrics (`processed_count`, `sent_count`, `failed_count`, `skipped_count`, `lag_seconds`, `status`) into `public.job_runs`.
- **Recommended alerts:**
  - `/api/health?ready=1` returns non-200 for > 2 consecutive checks.
  - `job_runs` shows no `push-send` row within 30 minutes (`lag > 1800s`), or `status IN ('error', 'partial_failure')` consecutively.
  - Surge in `409 ENDPOINT_OWNER_MISMATCH` or `429` responses per request ID trace.
