// Load test (Phase 7). Targets from the build plan: opening a case < 2 s, search < 1 s (p95).
//   npx tsx scripts/load-test.ts [--patients 3000] [--therapists 30]
// Runs against a throwaway PostgreSQL cluster filled with SYNTHETIC data only (never a real database):
// a clinic with thousands of patients and tens of thousands of past sessions, plus one long case
// (two years of weekly sessions with notes, summaries, scores, goals and messages, all encrypted).
// Requests go over real HTTP through the full stack (auth, RLS, decryption, audit).
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/lib/config.ts';
import { FieldCrypto, LocalKeyProvider } from '../src/lib/field-crypto.ts';
import { TokenService } from '../src/lib/jwt.ts';
import type { Deps } from '../src/lib/types.ts';
import { DevLlmEngine, DevSttEngine } from '../src/modules/ai/engines.ts';
import { MemorySms } from '../src/modules/auth/sms.ts';
import { MockGateway } from '../src/modules/payments/gateway.ts';
import { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { runMigrations } from './migrate-lib.ts';
import { bootstrapRolesAndDatabase, startCluster } from './pg-cluster.ts';
import { provisionClinic } from './provision-lib.ts';

const arg = (name: string, d: number) => { const i = process.argv.indexOf('--' + name); return i > 0 ? Number(process.argv[i + 1]) : d; };
const PATIENTS = arg('patients', 3000);
const THERAPISTS = arg('therapists', 30);
const SESSIONS_PER_PATIENT = 15;
const HEAVY_WEEKS = 100;
const TARGET = { caseOpenP95Ms: 2000, searchP95Ms: 1000 };

const FIRST = ['آرین', 'سارا', 'مریم', 'علی', 'نیلوفر', 'رضا', 'شیما', 'کاوه', 'لیلا', 'بهرام', 'پریسا', 'امید', 'ترانه', 'سینا', 'یاسمن', 'حامد'];
const LAST = ['آزمایشی', 'نمونه‌ای', 'فرضی', 'ساختگی', 'تستی', 'مثالی', 'نمادین', 'آزمونی'];

function pct(xs: number[], p: number) { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!; }
const ms = (n: number) => Math.round(n);

async function main() {
  const port = 54449 + Math.floor(Math.random() * 100);
  const opts = { dataDir: path.join(os.tmpdir(), `mindos-load-${process.pid}`), port, persistent: true, database: 'mindos_load',
    adminPassword: 'load_admin_' + port, appPassword: 'load_app_' + port };
  console.log(`starting throwaway cluster on ${port}…`);
  const cluster = await startCluster(opts, true);
  try {
    await bootstrapRolesAndDatabase(opts);
    const adminUrl = `postgres://mindos_admin:${opts.adminPassword}@127.0.0.1:${port}/${opts.database}`;
    const appUrl = `postgres://mindos_app:${opts.appPassword}@127.0.0.1:${port}/${opts.database}`;
    await runMigrations(adminUrl, () => {});
    const clinic = await provisionClinic(adminUrl, { slug: 'load-clinic', name: 'کلینیک آزمون بار (ساختگی)', managerPhoneE164: '+989120009999' });
    const T = clinic.tenantId;
    const admin = new pg.Pool({ connectionString: adminUrl, max: 4 });

    // ---- Bulk synthetic data (SQL) ----
    const t0 = performance.now();
    await admin.query(`
      insert into users (phone_e164) select '+98935' || lpad(i::text, 7, '0') from generate_series(1, $1) i;
      `.replace('$1', String(THERAPISTS + PATIENTS + 1)));
    await admin.query(`
      insert into clinic_memberships (tenant_id, user_id, role, status, joined_via)
      select $1, u.id, case when n <= $2 then 'therapist' when n = $2 + 1 then 'reception' else 'patient' end, 'active', case when n <= $2 + 1 then 'invitation' else 'self_registration' end
        from (select id, row_number() over (order by phone_e164) as n from users where phone_e164 like '+98935%') u`, [T, THERAPISTS]);
    await admin.query(`
      insert into therapist_profiles (tenant_id, membership_id, display_name, is_visible, support_areas)
      select $1, m.id, 'درمانگر ساختگی ' || row_number() over (order by m.id), true, '{anxiety,stress}'
        from clinic_memberships m where m.tenant_id = $1 and m.role = 'therapist'`, [T]);
    await admin.query(`
      insert into patient_profiles (tenant_id, membership_id, user_id, first_name, last_name)
      select $1, m.id, m.user_id, ($2::text[])[1 + (n % $4)], ($3::text[])[1 + ((n / $4) % $5)] || ' ' || n
        from (select id, user_id, row_number() over (order by id) as n from clinic_memberships where tenant_id = $1 and role = 'patient') m`,
      [T, FIRST, LAST, FIRST.length, LAST.length]);
    await admin.query(`
      with p as (select id, row_number() over (order by id) as n from clinic_memberships where tenant_id = $1 and role = 'patient'),
           t as (select id, row_number() over (order by id) - 1 as k from clinic_memberships where tenant_id = $1 and role = 'therapist')
      insert into care_relationships (tenant_id, patient_membership_id, therapist_membership_id, status, started_at)
      select $1, p.id, t.id, 'active', now() - interval '120 days' from p join t on t.k = p.n % $2`, [T, THERAPISTS]);
    await admin.query(`
      insert into therapy_cases (tenant_id, care_relationship_id, patient_membership_id, therapist_membership_id)
      select tenant_id, id, patient_membership_id, therapist_membership_id from care_relationships where tenant_id = $1`, [T]);
    await admin.query(`
      insert into appointments (tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id, appointment_type, mode, period, status)
      select cr.tenant_id, cr.patient_membership_id, cr.therapist_membership_id, cr.id,
             case when w = 1 then 'initial_consultation' else 'follow_up' end, case when w % 3 = 0 then 'online' else 'in_person' end,
             tstzrange(now() - make_interval(days => 7 * w) + (row_number() over (partition by cr.therapist_membership_id, w order by cr.id)) * interval '1 hour',
                       now() - make_interval(days => 7 * w) + (row_number() over (partition by cr.therapist_membership_id, w order by cr.id)) * interval '1 hour' + interval '50 minutes', '[)'),
             case when w % 11 = 0 then 'no_show' when w % 13 = 0 then 'cancelled' else 'completed' end
        from care_relationships cr cross join generate_series(1, $2) w where cr.tenant_id = $1`, [T, SESSIONS_PER_PATIENT]);
    await admin.query('analyze');
    const bulkSec = (performance.now() - t0) / 1000;

    // ---- One long case, encrypted exactly as the app does ----
    const t1 = performance.now();
    const fc = new FieldCrypto(new LocalKeyProvider(Buffer.alloc(32, 9).toString('base64')));
    const heavy = (await admin.query<{ id: string; care_relationship_id: string; patient_membership_id: string; therapist_membership_id: string }>(
      `select id, care_relationship_id, patient_membership_id, therapist_membership_id from therapy_cases where tenant_id = $1 order by opened_at, id limit 1`, [T])).rows[0]!;
    const c = await admin.connect();
    try {
      await c.query('begin');
      const enc = (table: string, column: string, rowId: string, v: string) => fc.encrypt(c, { tenantId: T, table, column, rowId }, v);
      for (let w = SESSIONS_PER_PATIENT + 1; w <= HEAVY_WEEKS; w++) {
        await c.query(`insert into appointments (tenant_id, patient_membership_id, therapist_membership_id, care_relationship_id, appointment_type, mode, period, status)
                       values ($1,$2,$3,$4,'follow_up','in_person', tstzrange(now() - make_interval(days => 7 * $5) - interval '3 hours', now() - make_interval(days => 7 * $5) - interval '2 hours', '[)'), 'completed')`,
          [T, heavy.patient_membership_id, heavy.therapist_membership_id, heavy.care_relationship_id, w]);
      }
      const appts = (await c.query<{ id: string }>(`select id from appointments where care_relationship_id = $1 and status = 'completed'`, [heavy.care_relationship_id])).rows;
      const text = 'متن ساختگی یادداشت جلسه برای آزمون بار. '.repeat(30);
      for (const a of appts) {
        const nid = randomUUID();
        await c.query(`insert into clinical_notes (id, tenant_id, therapy_case_id, appointment_id, therapist_membership_id) values ($1,$2,$3,$4,$5)`, [nid, T, heavy.id, a.id, heavy.therapist_membership_id]);
        await c.query(`insert into clinical_note_versions (note_id, tenant_id, therapy_case_id, version, body_enc, created_by) values ($1,$2,$3,1,$4,$5)`,
          [nid, T, heavy.id, await enc('clinical_note_versions', 'body', `${nid}:1`, text), clinic.managerUserId]);
        const sid = randomUUID();
        await c.query(`insert into session_summaries (id, tenant_id, therapy_case_id, appointment_id, therapist_membership_id, status) values ($1,$2,$3,$4,$5,'approved')`,
          [sid, T, heavy.id, a.id, heavy.therapist_membership_id]);
        await c.query(`insert into session_summary_versions (summary_id, tenant_id, therapy_case_id, version, content_enc, patient_note_enc, created_by) values ($1,$2,$3,1,$4,$5,$6)`,
          [sid, T, heavy.id, await enc('session_summary_versions', 'content', `${sid}:1`, JSON.stringify({ themes: 'ساختگی', interventions: 'ساختگی', plan: 'ساختگی' })),
           await enc('session_summary_versions', 'patient_note', `${sid}:1`, 'نکته‌ی ساختگی'), clinic.managerUserId]);
      }
      for (let i = 0; i < 200; i++) {
        const id = randomUUID();
        await c.query(`insert into progress_records (id, tenant_id, therapy_case_id, measure, score, recorded_by, note_enc, recorded_at) values ($1,$2,$3,$4,$5,'patient',$6, now() - make_interval(days => $7))`,
          [id, T, heavy.id, ['mood', 'anxiety', 'sleep', 'stress'][i % 4], i % 11, await enc('progress_records', 'note', id, 'یادداشت ساختگی'), i * 3]);
      }
      for (let i = 0; i < 12; i++) {
        const id = randomUUID();
        await c.query(`insert into goals (id, tenant_id, therapy_case_id, horizon, title_enc) values ($1,$2,$3,'short',$4)`, [id, T, heavy.id, await enc('goals', 'title', id, 'هدف ساختگی ' + i)]);
      }
      for (let i = 0; i < 300; i++) {
        const id = randomUUID();
        await c.query(`insert into messages (id, tenant_id, therapy_case_id, sender_role, sender_membership_id, body_enc, created_at) values ($1,$2,$3,$4,$5,$6, now() - make_interval(hours => $7))`,
          [id, T, heavy.id, i % 2 ? 'patient' : 'therapist', i % 2 ? heavy.patient_membership_id : heavy.therapist_membership_id,
           await enc('messages', 'body', id, 'پیام ساختگی ' + i), i * 5]);
      }
      await c.query('commit');
    } finally { c.release(); }
    await admin.query('analyze');
    const heavySec = (performance.now() - t1) / 1000;
    const counts = (await admin.query(`select (select count(*) from clinic_memberships where tenant_id = $1 and role = 'patient')::int as patients,
                                              (select count(*) from appointments where tenant_id = $1)::int as appointments`, [T])).rows[0];
    console.log(`data: ${counts.patients} patients, ${counts.appointments} appointments (bulk ${bulkSec.toFixed(1)} s, long case ${heavySec.toFixed(1)} s)`);

    // ---- The real app over HTTP ----
    const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: appUrl, JWT_SECRET: 'load-test-secret-load-test-secret-0000', OTP_PEPPER: 'load-test-pepper-00',
      SMS_PROVIDER: 'memory', MINDOS_KEK: Buffer.alloc(32, 9).toString('base64') });
    config.otpMaxPerWindow = 1000;
    const pool = new pg.Pool({ connectionString: appUrl, max: 20 });
    const sms = new MemorySms();
    const deps: Deps = { config, pool, sms, gateway: new MockGateway(config.API_ORIGIN), fieldCrypto: fc, objectStore: new MemoryObjectStore(),
      ai: { stt: new DevSttEngine(), llm: new DevLlmEngine() }, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec),
      authRateLimitMax: 1_000_000, globalRateLimitMax: 1_000_000 };
    const app = await buildApp(deps);
    const base = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
    const call = async (method: string, url: string, token?: string, body?: unknown) => {
      const r = await fetch(base + url, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({})) as { data?: any; error?: { code: string } };
      if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${j.error?.code}`);
      return j.data;
    };
    const loginAs = async (phone: string, role: string) => {
      const { challengeId } = await call('POST', '/auth/otp/request', undefined, { phone });
      const code = sms.last(phone)!.match(/(\d{6})/)![1];
      const { accessToken } = await call('POST', '/auth/otp/verify', undefined, { challengeId, code });
      const me = await call('GET', '/me', accessToken);
      await call('POST', '/me/active-membership', accessToken, { membershipId: me.memberships.find((m: { role: string }) => m.role === role).id });
      return accessToken as string;
    };
    const phoneOf = async (membershipId: string) => (await admin.query(`select u.phone_e164 as p from clinic_memberships m join users u on u.id = m.user_id where m.id = $1`, [membershipId])).rows[0].p;
    const therapist = await loginAs(await phoneOf(heavy.therapist_membership_id), 'therapist');
    const receptionPhone = (await admin.query(`select u.phone_e164 as p from clinic_memberships m join users u on u.id = m.user_id where m.tenant_id = $1 and m.role = 'reception'`, [T])).rows[0].p;
    const reception = await loginAs(receptionPhone, 'reception');
    const manager = await loginAs('+989120009999', 'clinic_manager');

    async function measure(name: string, n: number, concurrency: number, fn: (i: number) => Promise<unknown>) {
      await fn(0); // warm-up
      const times: number[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (next < n) { const i = next++; const s = performance.now(); await fn(i); times.push(performance.now() - s); }
      }));
      return { name, n, concurrency, p50: ms(pct(times, 50)), p95: ms(pct(times, 95)), max: ms(Math.max(...times)) };
    }
    const queries = [...FIRST, ...LAST.map((l) => l.slice(0, 4)), '۱۲', 'سارا آز'.slice(0, 4)];
    const results = [
      await measure('open long case (therapist)', 60, 1, () => call('GET', `/cases/${heavy.id}`, therapist)),
      await measure('open long case, 10 at once', 100, 10, () => call('GET', `/cases/${heavy.id}`, therapist)),
      await measure('case list (therapist)', 60, 5, () => call('GET', '/cases', therapist)),
      await measure('patient search (reception)', 200, 1, (i) => call('GET', `/desk/patients?q=${encodeURIComponent(queries[i % queries.length]!)}`, reception)),
      await measure('patient search, 10 at once', 300, 10, (i) => call('GET', `/desk/patients?q=${encodeURIComponent(queries[i % queries.length]!)}`, reception)),
      await measure('manager dashboard', 40, 4, () => call('GET', '/clinic/dashboard', manager)),
    ];
    console.table(results);
    const caseP95 = Math.max(results[0]!.p95, results[1]!.p95);
    const searchP95 = Math.max(results[3]!.p95, results[4]!.p95);
    const pass = caseP95 < TARGET.caseOpenP95Ms && searchP95 < TARGET.searchP95Ms;
    console.log(JSON.stringify({ pass, caseOpenP95Ms: caseP95, targetCaseMs: TARGET.caseOpenP95Ms, searchP95Ms: searchP95, targetSearchMs: TARGET.searchP95Ms,
      patients: counts.patients, appointments: counts.appointments }));
    await app.close(); await pool.end(); await admin.end();
    process.exitCode = pass ? 0 : 1;
  } finally {
    await cluster.stop();
    await rm(opts.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

await main();
