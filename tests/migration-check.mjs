/**
 * HabiZ — database migration, upgrade, idempotency, and two-tenant isolation check
 * Exercises:
 *   1. Clean fresh-database install across all baseline + additive SQL migrations
 *   2. Upgrade path from populated pre-hardening database without data loss
 *   3. Idempotent re-run of additive migrations
 *   4. RLS enabled + policy present on every public table
 *   5. Real PostgreSQL two-tenant isolation (non-superuser role + auth.uid() claim),
 *      composite ownership FKs, URL safety trigger, and atomic RPC verification
 *
 * Run: node tests/migration-check.mjs
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../supabase') + '/';

const BASE_ORDER = [
  'complete_security_schema.sql',
  'learning_hub_schema.sql',
  'fix_all_issues_schema.sql',
  'alarm_reminders_schema.sql',
  'reminders_enhancement_schema.sql',
  'auto_tracking_schema.sql',
  'push_notifications_schema.sql',
  'seasons_schema.sql',
  'habits_archive_soft_delete.sql',
  'reminders_goal_logic_schema.sql',
  'reminders_cascade_milestone_fix.sql',
];

const ADDITIVE_ORDER = [
  'habit_schedule_columns.sql',
  'seasons_ended_at.sql',
  'habit_tracking_row_version.sql',
  'security_and_reliability_hardening.sql',
];

const FULL_ORDER = [...BASE_ORDER, ...ADDITIVE_ORDER];

function loadSql(file) {
  return readFileSync(DIR + file, 'utf8').replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/gi, '');
}

async function createPgliteWithAuthStub() {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN NOINHERIT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN NOINHERIT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
  `);
  return db;
}

async function runInRoleTx(db, role, sqlOrFn, { jwtSub = null, commit = false, preSql = null } = {}) {
  await db.exec('BEGIN');
  try {
    if (preSql) await db.exec(preSql);
    if (role) await db.exec(`SET LOCAL ROLE ${role}`);
    if (jwtSub) {
      await db.exec(`SELECT set_config('request.jwt.claim.sub', '${jwtSub}', true)`);
    }
    const res = typeof sqlOrFn === 'function' ? await sqlOrFn(db) : await db.query(sqlOrFn);
    if (commit) await db.exec('COMMIT');
    else await db.exec('ROLLBACK');
    return res;
  } catch (err) {
    try { await db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

async function expectRoleDenied(db, role, label, sql, options = {}) {
  const { expectedPattern = /permission denied for function/i, ...txOpts } = options;
  try {
    await runInRoleTx(db, role, sql, txOpts);
    return { ok: false, reason: `${label}: expected permission denial but query succeeded` };
  } catch (err) {
    const msg = String(err?.message || '');
    const isPermErr = err?.code === '42501' && expectedPattern.test(msg);
    return isPermErr
      ? { ok: true }
      : { ok: false, reason: `${label}: expected 42501 matching ${expectedPattern}, got ${err?.code || ''} ${msg}` };
  }
}

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const HABIT_A = 'aaaaaaa1-1111-4111-8111-111111111111';
const GOAL_A = 'bbbbbbb1-1111-4111-8111-111111111111';
const MS_A1 = 'bbbbbbb2-1111-4111-8111-111111111111';
const JOURNEY_A = 'ccccccc1-1111-4111-8111-111111111111';
const JOURNEY_B = 'ccccccc2-2222-4222-8222-222222222222';
const TOPIC_A = 'ddddddd1-1111-4111-8111-111111111111';
const TOPIC_B = 'ddddddd2-2222-4222-8222-222222222222';

let failed = false;

// ── 1. Fresh DB build across FULL_ORDER ─────────────────────────────────────
const freshDb = await createPgliteWithAuthStub();
for (const f of FULL_ORDER) {
  try {
    await freshDb.exec(loadSql(f));
    console.log('OK   ', f);
  } catch (e) {
    failed = true;
    console.log('FAIL ', f, '->', String(e.message).slice(0, 220));
  }
}

const tables = (await freshDb.query(`
  SELECT t.tablename, t.rowsecurity,
         (SELECT count(*) FROM pg_policies p WHERE p.schemaname='public' AND p.tablename=t.tablename) AS policies
  FROM pg_tables t WHERE t.schemaname='public' ORDER BY 1`)).rows;
console.log(`\n${tables.length} public tables`);
for (const t of tables) {
  if (!t.rowsecurity || Number(t.policies) < 1) {
    failed = true;
    console.log('  NO RLS/POLICY:', t.tablename);
  }
}

const REQUIRED = [
  'habits', 'habit_tracking', 'goals', 'goal_milestones', 'reminders', 'reminder_events',
  'user_achievements', 'push_subscriptions', 'learning_journeys', 'learning_phases',
  'learning_topics', 'learning_tasks', 'learning_resources', 'learning_notes',
  'learning_activities', 'journey_habit_connections', 'seasons', 'season_habits',
  'learning_practice_logs', 'profiles', 'schema_migrations', 'push_dispatch_log',
  'job_runs', 'account_deletion_requests',
];
const have = new Set(tables.map((t) => t.tablename));
for (const r of REQUIRED) {
  if (!have.has(r)) {
    failed = true;
    console.log('  MISSING TABLE:', r);
  }
}

// ── 2. Populated upgrade path + idempotent re-run ───────────────────────────
const upgradeDb = await createPgliteWithAuthStub();
for (const f of BASE_ORDER) {
  await upgradeDb.exec(loadSql(f));
}
await upgradeDb.exec(`
  INSERT INTO auth.users(id) VALUES ('${USER_A}'), ('${USER_B}');
  INSERT INTO public.profiles(id, user_id, full_name) VALUES ('${USER_A}', '${USER_A}', 'Alice'), ('${USER_B}', '${USER_B}', 'Bob');
  INSERT INTO public.habits(id, user_id, habit_name) VALUES ('${HABIT_A}', '${USER_A}', 'Read');
  INSERT INTO public.habit_tracking(user_id, habit_id, completion_date, status, quantity_completed)
    VALUES ('${USER_A}', '${HABIT_A}', '2026-12-10', true, 1);
  INSERT INTO public.goals(id, user_id, goal_name, target_date, target_value, current_value)
    VALUES ('${GOAL_A}', '${USER_A}', 'Run 100k', '2026-12-31', 100, 40);
  INSERT INTO public.goal_milestones(id, user_id, goal_id, title, completed)
    VALUES ('${MS_A1}', '${USER_A}', '${GOAL_A}', 'Halfway', false);
  INSERT INTO public.learning_journeys(id, user_id, title)
    VALUES ('${JOURNEY_A}', '${USER_A}', 'Rust'), ('${JOURNEY_B}', '${USER_B}', 'Go');
  INSERT INTO public.learning_topics(id, journey_id, user_id, title)
    VALUES ('${TOPIC_A}', '${JOURNEY_A}', '${USER_A}', 'Ownership'), ('${TOPIC_B}', '${JOURNEY_B}', '${USER_B}', 'Goroutines');
`);

for (const runPass of [1, 2]) {
  for (const f of ADDITIVE_ORDER) {
    try {
      await upgradeDb.exec(loadSql(f));
    } catch (e) {
      failed = true;
      console.log(`FAIL upgrade pass ${runPass} ${f}:`, e.message);
    }
  }
}
console.log('OK    populated upgrade & idempotent re-run (2 passes)');

// Verify schema_migrations populated and existing row preserved
const migCount = Number((await upgradeDb.query(`SELECT count(*) AS c FROM public.schema_migrations`)).rows[0].c);
if (migCount < 5) {
  failed = true;
  console.log('FAIL schema_migrations expected >= 5 rows, got', migCount);
}

// Verify row_version trigger increments on UPDATE
await upgradeDb.exec(`
  UPDATE public.habit_tracking SET quantity_completed = 2 WHERE habit_id = '${HABIT_A}' AND completion_date = '2026-12-10';
`);
const verRow = (await upgradeDb.query(
  `SELECT row_version FROM public.habit_tracking WHERE habit_id = '${HABIT_A}' AND completion_date = '2026-12-10'`
)).rows[0];
if (Number(verRow?.row_version) !== 2) {
  failed = true;
  console.log('FAIL habit_tracking.row_version expected 2 after update, got', verRow?.row_version);
}

// ── 3. Composite FK & safe URL & Atomic Goal RPC checks ─────────────────────
let fkBlockedCrossUser = false;
try {
  await upgradeDb.exec(`
    INSERT INTO public.learning_notes(user_id, journey_id, topic_id, content)
    VALUES ('${USER_B}', '${JOURNEY_A}', '${TOPIC_A}', 'Cross-user hijack attempt');
  `);
} catch {
  fkBlockedCrossUser = true;
}
if (!fkBlockedCrossUser) {
  failed = true;
  console.log('FAIL composite FK allowed cross-user learning_notes insert');
}

let fkBlockedMismatchedTopic = false;
try {
  await upgradeDb.exec(`
    INSERT INTO public.learning_resources(user_id, journey_id, topic_id, title, url)
    VALUES ('${USER_A}', '${JOURNEY_A}', '${TOPIC_B}', 'Mismatch', 'https://example.com');
  `);
} catch {
  fkBlockedMismatchedTopic = true;
}
if (!fkBlockedMismatchedTopic) {
  failed = true;
  console.log('FAIL composite FK allowed cross-journey topic_id insert');
}

let triggerBlockedXssUrl = false;
try {
  await upgradeDb.exec(`
    INSERT INTO public.learning_resources(user_id, journey_id, topic_id, title, url)
    VALUES ('${USER_A}', '${JOURNEY_A}', '${TOPIC_A}', 'XSS', 'javascript:alert(1)');
  `);
} catch {
  triggerBlockedXssUrl = true;
}
if (!triggerBlockedXssUrl) {
  failed = true;
  console.log('FAIL URL trigger allowed javascript: URL');
}

const COMPLETE_GOAL_SQL = `SELECT public.complete_goal_atomic('${USER_A}'::uuid, '${GOAL_A}'::uuid, true, NULL, NULL, 'Completed', NULL, NULL, 100) AS out`;
const DELETE_ACCOUNT_SQL = `SELECT public.delete_account_data_atomic('${USER_A}'::uuid, 'req-mig-del-1') AS out`;

// Refuse anon, authenticated, non-service_role postgres, and post-GRANT guard bypass on both fresh and upgraded DBs
for (const [dbLabel, targetDb] of [['freshDb', freshDb], ['upgradeDb', upgradeDb]]) {
  const checks = [
    [null, `${dbLabel} postgres complete_goal_atomic`, COMPLETE_GOAL_SQL, { expectedPattern: /requires service_role/i }],
    [null, `${dbLabel} postgres delete_account_data_atomic`, DELETE_ACCOUNT_SQL, { expectedPattern: /requires service_role/i }],
    ['anon', `${dbLabel} anon complete_goal_atomic`, COMPLETE_GOAL_SQL, { expectedPattern: /permission denied for function/i }],
    ['anon', `${dbLabel} anon delete_account_data_atomic`, DELETE_ACCOUNT_SQL, { expectedPattern: /permission denied for function/i }],
    ['authenticated', `${dbLabel} authenticated complete_goal_atomic`, COMPLETE_GOAL_SQL, { jwtSub: USER_B, expectedPattern: /permission denied for function/i }],
    ['authenticated', `${dbLabel} authenticated delete_account_data_atomic`, DELETE_ACCOUNT_SQL, { jwtSub: USER_B, expectedPattern: /permission denied for function/i }],
    [
      'authenticated',
      `${dbLabel} authenticated inner-guard complete_goal_atomic`,
      COMPLETE_GOAL_SQL,
      {
        jwtSub: USER_B,
        expectedPattern: /requires service_role/i,
        preSql: 'GRANT EXECUTE ON FUNCTION public.complete_goal_atomic(UUID, UUID, BOOLEAN, TEXT, DATE, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, DATE, BOOLEAN) TO authenticated;',
      },
    ],
    [
      'authenticated',
      `${dbLabel} authenticated inner-guard delete_account_data_atomic`,
      DELETE_ACCOUNT_SQL,
      {
        jwtSub: USER_B,
        expectedPattern: /requires service_role/i,
        preSql: 'GRANT EXECUTE ON FUNCTION public.delete_account_data_atomic(UUID, TEXT) TO authenticated;',
      },
    ],
  ];
  for (const [role, label, sql, opts] of checks) {
    const checkRes = await expectRoleDenied(targetDb, role, label, sql, opts);
    if (!checkRes.ok) {
      failed = true;
      console.log('FAIL', checkRes.reason);
    }
  }
}

const rpcRes = (await runInRoleTx(upgradeDb, 'service_role', COMPLETE_GOAL_SQL, { commit: true })).rows[0]?.out;
if (rpcRes?.goal?.status !== 'Completed' || Number(rpcRes?.goal?.current_value) !== 100 || rpcRes?.cascaded_milestone_ids?.[0] !== MS_A1) {
  failed = true;
  console.log('FAIL complete_goal_atomic unexpected output:', rpcRes);
}

// ── 4. Real Two-Tenant RLS Test (non-superuser role) ────────────────────────
await upgradeDb.exec(`
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'habiz_rls_tester') THEN
      CREATE ROLE habiz_rls_tester NOLOGIN NOBYPASSRLS;
    END IF;
  END $$;
  GRANT USAGE ON SCHEMA public, auth TO habiz_rls_tester;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO habiz_rls_tester;
  GRANT EXECUTE ON FUNCTION auth.uid() TO habiz_rls_tester;
`);

await upgradeDb.exec('BEGIN');
await upgradeDb.exec(`SET LOCAL ROLE habiz_rls_tester`);
await upgradeDb.exec(`SELECT set_config('request.jwt.claim.sub', '${USER_B}', true)`);

const crossTenantHabits = Number((await upgradeDb.query(`SELECT count(*) AS c FROM public.habits WHERE user_id = '${USER_A}'`)).rows[0].c);
const crossTenantNotes = Number((await upgradeDb.query(`SELECT count(*) AS c FROM public.learning_notes WHERE user_id = '${USER_A}'`)).rows[0].c);
const crossJobRuns = Number((await upgradeDb.query(`SELECT count(*) AS c FROM public.job_runs`)).rows[0].c);

let rlsBlockedWrite = false;
try {
  await upgradeDb.exec(`INSERT INTO public.goals(user_id, goal_name, target_date) VALUES ('${USER_A}', 'Stolen', '2026-12-31')`);
} catch {
  rlsBlockedWrite = true;
}
await upgradeDb.exec('ROLLBACK');

if (crossTenantHabits !== 0 || crossTenantNotes !== 0 || crossJobRuns !== 0 || !rlsBlockedWrite) {
  failed = true;
  console.log('FAIL two-tenant RLS check:', { crossTenantHabits, crossTenantNotes, crossJobRuns, rlsBlockedWrite });
} else {
  console.log('OK    two-tenant RLS isolation, composite FKs, safe URL trigger & atomic RPCs verified');
}

// ── 5. service_role delete_account_data_atomic check ────────────────────────
const delRes = (await runInRoleTx(upgradeDb, 'service_role', DELETE_ACCOUNT_SQL, { commit: true })).rows[0]?.out;
const delReqRow = (await upgradeDb.query(
  `SELECT status, request_id FROM public.account_deletion_requests WHERE user_id = '${USER_A}'`
)).rows[0];
const userARemaining = (await upgradeDb.query(`
  SELECT
    (SELECT count(*) FROM public.habits WHERE user_id = '${USER_A}') AS habits,
    (SELECT count(*) FROM public.goals WHERE user_id = '${USER_A}') AS goals,
    (SELECT count(*) FROM public.goal_milestones WHERE user_id = '${USER_A}') AS milestones,
    (SELECT count(*) FROM public.learning_journeys WHERE user_id = '${USER_A}') AS journeys,
    (SELECT count(*) FROM public.learning_topics WHERE user_id = '${USER_A}') AS topics,
    (SELECT count(*) FROM public.profiles WHERE id = '${USER_A}') AS profiles
`)).rows[0];
const userBRemaining = (await upgradeDb.query(`
  SELECT
    (SELECT count(*) FROM public.learning_journeys WHERE user_id = '${USER_B}') AS journeys,
    (SELECT count(*) FROM public.learning_topics WHERE user_id = '${USER_B}') AS topics,
    (SELECT count(*) FROM public.profiles WHERE id = '${USER_B}') AS profiles
`)).rows[0];

if (
  delRes?.status !== 'pending_auth_delete' ||
  delReqRow?.status !== 'pending_auth_delete' ||
  delReqRow?.request_id !== 'req-mig-del-1' ||
  Object.values(userARemaining).some((c) => Number(c) !== 0) ||
  Number(userBRemaining?.journeys) !== 1 ||
  Number(userBRemaining?.topics) !== 1 ||
  Number(userBRemaining?.profiles) !== 1
) {
  failed = true;
  console.log('FAIL service_role delete_account_data_atomic check:', { delRes, delReqRow, userARemaining, userBRemaining });
} else {
  console.log('OK    anon/authenticated RPC denial & service_role atomic goal + account deletion verified');
}

console.log(failed ? '\nRESULT: FAIL' : '\nRESULT: PASS');
process.exit(failed ? 1 : 0);
