// Phase 10: background jobs in their own process(es), Jalali-month reports, streamed playback.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withJobLock } from '../src/jobs/lock.ts';
import { jobs, runJobOnce } from '../src/jobs/runner.ts';
import { monthKey, monthKeys } from '../src/lib/jalali.ts';
import { api, loginAs, login, makeApp, MANAGER_A, newPatient, newPhone, type Session, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

async function platformOwner(): Promise<Session> {
  const phone = newPhone();
  await t.admin.query(`insert into users (phone_e164) values ($1)`, [phone]);
  await t.admin.query(`insert into platform_staff (user_id, role) select id, 'platform_owner' from users where phone_e164 = $1`, [phone]);
  return login(t, phone);
}

describe('Jalali months', () => {
  it('maps days to Jalali months across Nowruz and year ends', () => {
    expect(monthKey('2026-12-21', 'jalali')).toBe('1405-09'); // 30 Azar 1405
    expect(monthKey('2026-03-15', 'jalali')).toBe('1404-12');
    expect(monthKey('2026-03-25', 'jalali')).toBe('1405-01');
    expect(monthKey('2026-03-25', 'gregorian')).toBe('2026-03');
    expect(monthKeys('2026-03-15', '2026-05-01', 'jalali')).toEqual(['1404-12', '1405-01', '1405-02']);
    expect(monthKeys('2026-03-15', '2026-05-01', 'gregorian')).toEqual(['2026-03', '2026-04', '2026-05']);
  });

  it('monthly reports use Jalali months by default, Gregorian on request, with every month listed', async () => {
    const mgr = await loginAs(t, MANAGER_A, 'clinic_manager');
    const j = (await api(t, mgr).get('/clinic/reports/intake?from=2026-03-15&to=2026-05-01')).json().data;
    expect(j.calendar).toBe('jalali');
    expect(j.rows.map((r: { month: string }) => r.month)).toEqual(['1404-12', '1405-01', '1405-02']);
    expect(j.columns[0].label).toBe('ماه (شمسی)');
    for (const r of j.rows) expect(typeof r.newPatients).toBe('number');

    const g = (await api(t, mgr).get('/clinic/reports/payments?from=2026-03-15&to=2026-05-01&calendar=gregorian')).json().data;
    expect(g.rows.map((r: { month: string }) => r.month)).toEqual(['2026-03', '2026-04', '2026-05']);

    // Same days, two calendars: the totals agree.
    await newPatient(t);
    const from = '2025-12-22', to = new Date().toISOString().slice(0, 10);
    const sum = (rows: Record<string, number>[], k: string) => rows.reduce((a, r) => a + r[k]!, 0);
    const a = (await api(t, mgr).get(`/clinic/reports/intake?from=${from}&to=${to}`)).json().data.rows;
    const b = (await api(t, mgr).get(`/clinic/reports/intake?from=${from}&to=${to}&calendar=gregorian`)).json().data.rows;
    expect(sum(a, 'newPatients')).toBe(sum(b, 'newPatients'));
    expect(sum(a, 'newPatients')).toBeGreaterThan(0);
    const x = await api(t, mgr).get(`/clinic/reports/intake?from=2026-03-15&to=2026-05-01&format=xlsx`);
    expect(x.statusCode).toBe(200);
  });
});

describe('job runner', () => {
  it('a singleton job runs in one process at a time', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const first = withJobLock(t.deps.pool, 'test_lock', async () => { await held; return 'first'; });
    await new Promise((r) => setTimeout(r, 50));
    expect(await withJobLock(t.deps.pool, 'test_lock', async () => 'second')).toBeUndefined();
    release();
    expect(await first).toBe('first');
    expect(await withJobLock(t.deps.pool, 'test_lock', async () => 'third')).toBe('third');
  });

  it('records heartbeats; the platform health view shows job status, a failing job is reported by error type only', async () => {
    const [notifications] = jobs(15_000);
    expect(await runJobOnce(t.deps, notifications!)).toBe('ran');
    const failing = { name: 'test_failing', everyMs: 60_000, firstAfterMs: 0, singleton: false,
      run: async () => { const e = new Error('contains +989120000000'); e.name = 'BoomError'; throw e; } };
    await expect(runJobOnce(t.deps, failing)).rejects.toThrow();

    const owner = await platformOwner();
    const h = (await api(t, owner).get('/platform/health')).json().data;
    const n = h.jobs.find((j: { job: string }) => j.job === 'notifications');
    expect(n.stale).toBe(false);
    const f = h.jobs.find((j: { job: string }) => j.job === 'test_failing');
    expect(f).toMatchObject({ stale: true, lastErrorType: 'BoomError' });
    expect(JSON.stringify(h.jobs)).not.toMatch(/\+98/);
    // The app role cannot read or forge heartbeats directly.
    await expect(t.deps.pool.query(`update job_heartbeats set last_ok_at = now()`)).rejects.toThrow();
  });
});
