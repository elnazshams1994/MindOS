import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import ExcelJS from 'exceljs';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { audit } from '../audit/audit.ts';

/**
 * Clinic manager administration. Everything here is L1/L2 and aggregated: no clinical content,
 * no case lists, no crisis details (only counts that something needs attention).
 */
type Ctx = ReturnType<typeof tenantCtx>;
const M = { preHandler: requirePermission('clinic.admin') };
const Id = z.object({ id: z.string().uuid() });
const n = (v: unknown) => Number(v ?? 0);

// ---- Reports: small in-process cache per tenant + parameters (60 s); RBAC is checked before the cache. ----
const cache = new Map<string, { at: number; rows: Record<string, unknown>[] }>();
const CACHE_MS = 60_000;

const ReportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  format: z.enum(['json', 'xlsx']).default('json'),
}).refine((q) => q.from <= q.to && (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 366, 'Range up to one year');

const REPORTS = {
  // Sessions by therapist and status.
  appointments: {
    title: 'گزارش جلسات',
    columns: [['therapist', 'درمانگر'], ['completed', 'برگزارشده'], ['cancelled', 'لغوشده'], ['lateCancelled', 'لغو دیرهنگام'],
      ['noShow', 'عدم حضور'], ['online', 'آنلاین'], ['inPerson', 'حضوری'], ['total', 'جمع']] as const,
    sql: `select coalesce(tp.display_name, 'درمانگر') as therapist,
                 count(*) filter (where a.status = 'completed')::int as completed,
                 count(*) filter (where a.status = 'cancelled')::int as cancelled,
                 count(*) filter (where a.status = 'cancelled' and a.late_cancellation)::int as "lateCancelled",
                 count(*) filter (where a.status = 'no_show')::int as "noShow",
                 count(*) filter (where a.mode = 'online')::int as online,
                 count(*) filter (where a.mode = 'in_person')::int as "inPerson",
                 count(*)::int as total
            from appointments a left join therapist_profiles tp on tp.membership_id = a.therapist_membership_id
           where a.tenant_id = $1 and lower(a.period) >= $2::date and lower(a.period) < $3::date + 1
           group by tp.display_name order by total desc`,
  },
  // Payments by month (Rials).
  payments: {
    title: 'گزارش پرداخت‌ها',
    columns: [['month', 'ماه (میلادی)'], ['paidCount', 'تعداد موفق'], ['paidRials', 'مبلغ موفق (ریال)'], ['failedCount', 'ناموفق'], ['cancelledCount', 'لغوشده']] as const,
    sql: `select to_char(date_trunc('month', p.created_at at time zone 'Asia/Tehran'), 'YYYY-MM') as month,
                 count(*) filter (where p.status = 'paid')::int as "paidCount",
                 coalesce(sum(p.amount_rials) filter (where p.status = 'paid'), 0)::bigint as "paidRials",
                 count(*) filter (where p.status = 'failed')::int as "failedCount",
                 count(*) filter (where p.status = 'cancelled')::int as "cancelledCount"
            from payments p
           where p.tenant_id = $1 and p.created_at >= $2::date and p.created_at < $3::date + 1
           group by 1 order by 1`,
  },
  // Intake: new patients and therapy requests by month.
  intake: {
    title: 'گزارش پذیرش مراجعان',
    columns: [['month', 'ماه (میلادی)'], ['newPatients', 'مراجع جدید'], ['requests', 'درخواست درمان'], ['firstSessions', 'جلسه‌ی اول برگزارشده']] as const,
    sql: `with months as (select generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month') as m)
          select to_char(months.m, 'YYYY-MM') as month,
                 (select count(*) from clinic_memberships cm where cm.tenant_id = $1 and cm.role = 'patient'
                     and date_trunc('month', cm.created_at) = months.m)::int as "newPatients",
                 (select count(*) from therapy_requests tr where tr.tenant_id = $1 and date_trunc('month', tr.created_at) = months.m)::int as requests,
                 (select count(*) from appointments a where a.tenant_id = $1 and a.status = 'completed' and a.appointment_type = 'initial_consultation'
                     and date_trunc('month', lower(a.period)) = months.m)::int as "firstSessions"
            from months order by 1`,
  },
} as const;
type ReportKind = keyof typeof REPORTS;

async function sendXlsx(reply: FastifyReply, kind: ReportKind, q: { from: string; to: string }, rows: Record<string, unknown>[]) {
  const r = REPORTS[kind];
  const wb = new ExcelJS.Workbook();
  wb.creator = 'MindOS';
  const ws = wb.addWorksheet(r.title, { views: [{ rightToLeft: true }] });
  ws.addRow([`${r.title} — ${q.from} تا ${q.to}`]).font = { bold: true, size: 13 };
  ws.addRow([]);
  ws.addRow(r.columns.map(([, label]) => label)).font = { bold: true };
  for (const row of rows) ws.addRow(r.columns.map(([k]) => row[k] as ExcelJS.CellValue));
  ws.columns.forEach((c) => { c.width = 20; });
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  reply.header('content-disposition', `attachment; filename="mindos-${kind}-${q.from}-${q.to}.xlsx"`);
  reply.header('cache-control', 'no-store');
  return reply.send(buf);
}

export async function adminRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const tx = <R>(req: FastifyRequest, fn: (c: pg.PoolClient, ctx: Ctx) => Promise<R>) => {
    const ctx = tenantCtx(req);
    return withTx(deps.pool, ctx, (c) => fn(c, ctx));
  };

  // ---- Dashboard: eight widgets ----
  app.get('/clinic/dashboard', M, async (req) => tx(req, async (c, ctx) => {
    const T = ctx.tenantId;
    const today = await c.query(
      `select count(*)::int as total,
              count(*) filter (where status in ('confirmed','checked_in'))::int as upcoming,
              count(*) filter (where status = 'in_progress')::int as "inProgress",
              count(*) filter (where status = 'completed')::int as completed,
              count(*) filter (where status = 'cancelled')::int as cancelled,
              count(*) filter (where status = 'no_show')::int as "noShow",
              count(*) filter (where status = 'pending_confirmation')::int as unconfirmed,
              count(*) filter (where mode = 'online' and status <> 'cancelled')::int as online,
              min(lower(period)) filter (where lower(period) > now() and status in ('confirmed','checked_in','pending_confirmation')) as "nextStart"
         from appointments
        where tenant_id = $1 and (lower(period) at time zone 'Asia/Tehran')::date = (now() at time zone 'Asia/Tehran')::date`, [T]);
    const activity = await c.query(
      `select (select count(*) from appointments where tenant_id = $1 and status = 'completed' and lower(period) > now() - interval '30 days')::int as "sessions30d",
              (select count(*) from appointments where tenant_id = $1 and status = 'completed' and lower(period) > now() - interval '60 days'
                 and lower(period) <= now() - interval '30 days')::int as "sessionsPrev30d",
              (select count(*) from clinic_memberships where tenant_id = $1 and role = 'patient' and created_at > now() - interval '30 days')::int as "newPatients30d",
              (select count(*) from therapy_requests where tenant_id = $1 and created_at > now() - interval '30 days')::int as "requests30d",
              (select count(*) from care_relationships where tenant_id = $1 and status = 'active')::int as "activeCare"`, [T]);
    const therapists = await c.query(
      `select m.id, coalesce(tp.display_name, 'درمانگر') as name, m.status, coalesce(tp.is_visible, false) as visible,
              count(a.*) filter (where a.status in ('confirmed','checked_in','pending_confirmation') and lower(a.period) between now() and now() + interval '7 days')::int as "upcoming7d",
              count(a.*) filter (where a.status = 'completed' and lower(a.period) > now() - interval '30 days')::int as "completed30d",
              count(a.*) filter (where a.status in ('cancelled','no_show') and lower(a.period) > now() - interval '30 days')::int as "missed30d",
              (select count(*) from care_relationships cr where cr.therapist_membership_id = m.id and cr.status = 'active')::int as "activeCare"
         from clinic_memberships m
         left join therapist_profiles tp on tp.membership_id = m.id
         left join appointments a on a.therapist_membership_id = m.id
        where m.tenant_id = $1 and m.role = 'therapist' and m.status in ('active','suspended')
        group by m.id, tp.display_name, tp.is_visible order by name`, [T]);
    const status30 = await c.query<{ status: string; n: number }>(
      `select case when status = 'cancelled' and late_cancellation then 'late_cancelled' else status end as status, count(*)::int as n
         from appointments where tenant_id = $1 and lower(period) > now() - interval '30 days' and lower(period) <= now() + interval '1 day'
        group by 1`, [T]);
    const alerts = await c.query(
      `select (select count(*) from therapy_requests where tenant_id = $1 and status in ('submitted','under_review') and created_at < now() - interval '48 hours')::int as "requestsWaiting",
              (select count(*) from appointments where tenant_id = $1 and payment_status = 'pending' and status not in ('cancelled'))::int as "unpaid",
              (select count(*) from invitations where tenant_id = $1 and status = 'pending' and expires_at < now() + interval '24 hours')::int as "invitesExpiring",
              (select count(*) from notifications where tenant_id = $1 and status = 'failed' and created_at > now() - interval '24 hours')::int as "notificationsFailed24h"`, [T]);
    const ops = (await c.query<{ j: Record<string, number> }>(`select app.clinic_ops_counts() as j`)).rows[0]!.j;
    const business = await c.query(
      `select coalesce(sum(amount_rials) filter (where status = 'paid' and created_at > now() - interval '30 days'), 0)::bigint as "paid30dRials",
              count(*) filter (where status = 'paid' and created_at > now() - interval '30 days')::int as "paid30dCount",
              count(*) filter (where status = 'failed' and created_at > now() - interval '30 days')::int as "failed30d",
              coalesce(sum(amount_rials) filter (where status = 'paid' and created_at > now() - interval '60 days' and created_at <= now() - interval '30 days'), 0)::bigint as "paidPrev30dRials"
         from payments where tenant_id = $1`, [T]);
    const settings = await c.query(`select payment_mode, recording_enabled, stt_enabled, ai_enabled from clinic_settings where tenant_id = $1`, [T]);
    const health = await c.query(
      `select (select count(*) from notifications where tenant_id = $1 and status = 'pending')::int as "notificationsPending",
              (select max(ran_at) from retention_runs where tenant_id = $1) as "retentionLastRun"`, [T]);
    await audit(c, { tenantId: T, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.dashboard.view', result: 'success', correlationId: req.id });
    return ok({
      today: today.rows[0],
      activity: activity.rows[0],
      therapists: therapists.rows,
      appointmentStatus30d: Object.fromEntries(status30.rows.map((r) => [r.status, r.n])),
      alerts: { ...alerts.rows[0], aiFailed7d: n(ops.aiFailed7d), crisisUnacknowledged24h: n(ops.openCrisisAlerts),
        pendingDeletion: n(ops.pendingDeletion), pendingSupport: n(ops.pendingSupport) },
      business: { ...business.rows[0], paymentMode: settings.rows[0]?.payment_mode },
      health: {
        ...health.rows[0], aiQueued: n(ops.aiQueued), liveVoice: n(ops.liveVoice),
        features: { recording: settings.rows[0]?.recording_enabled, stt: settings.rows[0]?.stt_enabled, ai: settings.rows[0]?.ai_enabled },
        engines: { stt: !!deps.ai.stt, llm: !!deps.ai.llm }, turn: deps.config.turnUrls.length > 0,
      },
    });
  }));

  // ---- Reports (JSON for the screen and print-to-PDF; XLSX download) ----
  app.get('/clinic/reports/:kind', M, async (req, reply) => {
    const { kind } = parse(z.object({ kind: z.enum(['appointments', 'payments', 'intake']) }), req.params);
    const q = parse(ReportQuery, req.query);
    const ctx = tenantCtx(req);
    const key = `${ctx.tenantId}:${kind}:${q.from}:${q.to}`;
    let hit = cache.get(key);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
      const rows = await withTx(deps.pool, ctx, async (c) => (await c.query(REPORTS[kind].sql, [ctx.tenantId, q.from, q.to])).rows);
      hit = { at: Date.now(), rows: rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && /^\d+$/.test(v) && k.endsWith('Rials') ? Number(v) : v]))) };
      cache.set(key, hit);
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
    }
    await audit(deps.pool, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `clinic.report.${kind}`,
      result: 'success', correlationId: req.id, metadata: { from: q.from, to: q.to, format: q.format } });
    if (q.format === 'xlsx') return sendXlsx(reply, kind, q, hit.rows);
    return ok({ kind, title: REPORTS[kind].title, from: q.from, to: q.to, columns: REPORTS[kind].columns.map(([k, label]) => ({ key: k, label })), rows: hit.rows });
  });

  // ---- Support access: the clinic manager decides ----
  app.get('/clinic/support-access', M, async (req) => tx(req, async (c) => {
    const r = await c.query(
      `select id, ticket_ref as "ticketRef", reason, scope, duration_minutes as "durationMinutes", status, created_at as "createdAt",
              decided_at as "decidedAt", expires_at as "expiresAt", (status = 'approved' and expires_at > now()) as active
         from support_access_requests order by created_at desc limit 50`);
    const reads = await c.query(
      `select action, result, occurred_at as "at" from audit_records
        where tenant_id = app.current_tenant() and actor_role = 'platform_support' order by occurred_at desc limit 50`);
    return ok({ requests: r.rows, accessLog: reads.rows });
  }));

  for (const action of ['approve', 'reject', 'revoke'] as const) {
    app.post(`/clinic/support-access/:id/${action}`, M, async (req) => tx(req, async (c, ctx) => {
      const { id } = parse(Id, req.params);
      const r = await c.query<{ status: string; duration_minutes: number; expires_at: Date | null }>(
        `select status, duration_minutes, expires_at from support_access_requests where id = $1 for update`, [id]);
      const s = r.rows[0];
      if (!s) throw Errors.notFound();
      if (action !== 'revoke' && s.status !== 'pending') throw Errors.conflict();
      if (action === 'revoke' && !(s.status === 'approved' && s.expires_at && s.expires_at > new Date())) throw Errors.conflict();
      const next = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'revoked';
      await c.query(
        `update support_access_requests set status = $2, decided_by = $3, decided_at = now(),
                expires_at = case when $2 = 'approved' then now() + make_interval(mins => duration_minutes) else null end
          where id = $1`, [id, next, ctx.userId]);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: `support.${action}`,
        resourceType: 'support_access', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
      return ok({ id, status: next });
    }));
  }

  // ---- Data-subject requests ----
  app.get('/clinic/data-requests', M, async (req) => tx(req, async (c) => {
    const r = await c.query(
      `select d.id, d.kind, d.status, d.outcome, d.created_at as "createdAt", d.decided_at as "decidedAt",
              pp.first_name as "firstName", pp.last_name as "lastName"
         from data_subject_requests d left join patient_profiles pp on pp.membership_id = d.membership_id
        order by d.status = 'pending' desc, d.created_at desc limit 100`);
    return ok(r.rows);
  }));

  app.post('/clinic/data-requests/:id/approve', M, async (req) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    try { await c.query(`select app.close_patient_account($1)`, [id]); } catch (e) {
      if ((e as { code?: string }).code === 'P0002') throw Errors.notFound();
      throw e;
    }
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'privacy.deletion.approve',
      resourceType: 'data_subject_request', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
    return ok({ id, status: 'completed', outcome: 'account_closed' });
  }));

  app.post('/clinic/data-requests/:id/reject', M, async (req) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ reason: z.enum(['legal_hold', 'identity_unverified', 'duplicate', 'withdrawn_by_patient']) }), req.body);
    const r = await c.query(`update data_subject_requests set status = 'rejected', outcome = $2, decided_by = $3, decided_at = now()
                              where id = $1 and kind = 'deletion' and status = 'pending'`, [id, b.reason, ctx.userId]);
    if (!r.rowCount) throw Errors.notFound();
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'privacy.deletion.reject',
      resourceType: 'data_subject_request', resourceId: id, result: 'success', reason: b.reason, correlationId: req.id, ip: req.ip });
    return ok({ id, status: 'rejected' });
  }));

  // ---- Recording / STT / AI: the manager sees status and approvals and can switch a feature off at once ----
  app.get('/clinic/features', M, async (req) => tx(req, async (c, ctx) => {
    const s = await c.query(`select recording_enabled as recording, stt_enabled as stt, ai_enabled as ai from clinic_settings where tenant_id = $1`, [ctx.tenantId]);
    const a = await c.query(`select feature, legal_ref as "legalRef", legal_approver as "legalApprover", clinical_ref as "clinicalRef",
                                     clinical_approver as "clinicalApprover", created_at as at
                                from feature_approvals where revoked_at is null order by feature`);
    return ok({ flags: s.rows[0], approvals: a.rows });
  }));

  app.post('/clinic/features/:feature/disable', M, async (req) => tx(req, async (c, ctx) => {
    const { feature } = parse(z.object({ feature: z.enum(['recording', 'stt', 'ai']) }), req.params);
    await c.query(`select app.clinic_disable_feature($1)`, [feature]);
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'clinic.feature.disable', result: 'success',
      correlationId: req.id, ip: req.ip, metadata: { feature } });
    return ok({ feature, enabled: false });
  }));

  // ---- Retention policies ----
  app.get('/clinic/retention', M, async (req) => tx(req, async (c) => {
    const p = await c.query(`select data_type as "dataType", retain_days as "retainDays", updated_at as "updatedAt" from retention_policies order by data_type`);
    const runs = await c.query(`select data_type as "dataType", sum(purged)::int as purged, max(ran_at) as "lastRun" from retention_runs group by data_type`);
    return ok({ policies: p.rows, runs: runs.rows });
  }));

  app.put('/clinic/retention', M, async (req) => tx(req, async (c, ctx) => {
    const b = parse(z.object({
      dataType: z.enum(['audio', 'transcript', 'ai_draft', 'message', 'audit']),   // backup rotation belongs to infrastructure
      retainDays: z.number().int().min(1).max(36500).nullable(),
    }), req.body);
    if (b.dataType === 'audit' && (b.retainDays === null || b.retainDays < 1825 || b.retainDays > 3650)) {
      throw Errors.unprocessable('Audit trails are kept between 5 and 10 years');
    }
    const before = await c.query<{ retain_days: number | null }>(`select retain_days from retention_policies where data_type = $1 for update`, [b.dataType]);
    await c.query(`update retention_policies set retain_days = $2, updated_at = now(), updated_by = $3 where data_type = $1`, [b.dataType, b.retainDays, ctx.userId]);
    await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'retention.policy.update', result: 'success',
      correlationId: req.id, ip: req.ip, metadata: { dataType: b.dataType, from: before.rows[0]?.retain_days ?? null, to: b.retainDays } });
    return ok(b);
  }));
}
