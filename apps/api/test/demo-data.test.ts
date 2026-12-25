import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEMO_CLINICS, seedDemo } from '../scripts/demo-lib.ts';
import { api, loginAs, makeApp, type TestCtx } from './helpers.ts';

describe('demo data', () => {
  let t: TestCtx;
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); });

  it('creates every clinic once and leaves the promised situations', async () => {
    const all = Object.keys(DEMO_CLINICS);
    expect(await seedDemo(t.deps.config, inject('adminUrl'))).toEqual({ created: all, skipped: [] });
    expect(await seedDemo(t.deps.config, inject('adminUrl'))).toEqual({ created: [], skipped: all });

    // Demo clinics only: the other test files share this database.
    const count = async (sql: string) => Number((await t.admin.query(
      `select count(*) as n from ${sql} and tenant_id in (select id from tenants where slug = any($1))`, [all])).rows[0].n);
    const by = async (slug: string, col: string, table: string) => Object.fromEntries((await t.admin.query(
      `select x.${col} as k, count(*)::int as n from ${table} x join tenants t on t.id = x.tenant_id where t.slug = $1 group by 1`, [slug])).rows.map((r) => [r.k, r.n]));
    expect(await by('aramesh', 'status', 'care_relationships')).toEqual({ active: 3, pending: 1, cancelled: 1, ended: 1, paused: 1 });
    expect(await by('aramesh', 'status', 'appointments')).toMatchObject({ completed: 8, no_show: 1 });
    expect(await by('mehrgan', 'status', 'payments')).toEqual({ paid: 4, refunded: 1 });
    expect(await count(`crisis_alerts where status = 'open'`)).toBe(1);
    expect(await count(`appointments where status in ('completed','no_show') and upper(period) > now()`)).toBe(0);
    expect(await count(`appointments where status in ('confirmed','pending_confirmation') and lower(period) < now()`)).toBe(0);

    // The accounts work through the normal sign-in, and encrypted content is readable by its owner.
    const sara = await loginAs(t, '+989120001121', 'patient');
    const [care] = (await api(t, sara).get('/my-care')).json().data;
    const file = (await api(t, sara).get('/my-care/' + care.id)).json().data;
    expect(file.homework).toHaveLength(4);
    expect(file.memory.length).toBeGreaterThan(0);
    const manager = await loginAs(t, '+989120001201', 'clinic_manager');
    expect((await api(t, manager).get('/clinic/refunds')).json().data.map((r: { decision: string | null }) => r.decision)).toEqual([null, 'refunded']);
    const multi = await loginAs(t, '+989120001900');
    expect((await api(t, multi).get('/me')).json().data.memberships).toHaveLength(3);
  }, 120_000);
});
