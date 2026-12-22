import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { auditClinical, loadCase, sealer, type Ctx } from '../clinical/access.ts';
import { checkGate, crisisCheck, enqueue, GateError, ProgressDraft, recordCrisis, SummaryDraft } from './pipeline.ts';

const Id = z.object({ id: z.string().uuid() });
const CaseAppt = z.object({ caseId: z.string().uuid(), appointmentId: z.string().uuid() });

function gateHttp(e: unknown): never {
  if (e instanceof GateError) {
    if (e.code === 'already_queued') throw Errors.conflict('A job is already queued');
    if (e.code === 'consent_missing') throw new AppError(409, 'CONSENT_REQUIRED', `Patient consent missing: ${e.missing?.join(',')}`);
    if (e.code === 'engine_unavailable') throw new AppError(503, 'ENGINE_UNAVAILABLE', 'The self-hosted engine is not configured');
    if (e.code === 'feature_disabled') throw new AppError(403, 'FEATURE_DISABLED', 'Not enabled for this clinic');
    throw Errors.conflict();
  }
  throw e;
}

export async function aiRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const T = { preHandler: requirePermission('clinical.therapist') };

  const tx = <R>(req: FastifyRequest, fn: (c: pg.PoolClient, ctx: Ctx, s: ReturnType<typeof sealer>) => Promise<R>) => {
    const ctx = tenantCtx(req) as Ctx;
    return withTx(deps.pool, ctx, (c) => fn(c, ctx, sealer(deps.fieldCrypto, c, ctx.tenantId)));
  };
  const jobView = (j: Record<string, unknown> | undefined) => j && ({
    id: j.id, kind: j.kind, status: j.status, errorCode: j.error_code, attempts: j.attempts, createdAt: j.created_at, finishedAt: j.finished_at,
  });

  // ---- Everything the review screen needs for one session ----
  app.get('/cases/:caseId/sessions/:appointmentId/ai', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId, appointmentId } = parse(CaseAppt, req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    const flags = await c.query<{ stt_enabled: boolean; ai_enabled: boolean; recording_enabled: boolean }>(
      `select stt_enabled, ai_enabled, recording_enabled from clinic_settings where tenant_id = $1`, [ctx.tenantId]);
    const recs = await c.query(
      `select r.id, r.status, r.started_at, r.total_bytes from recordings r join voice_sessions v on v.id = r.voice_session_id
        where v.appointment_id = $1 and r.therapy_case_id = $2 order by r.started_at`, [appointmentId, caseId]);
    const jobs = await c.query(`select * from ai_jobs where therapy_case_id = $1 and (appointment_id = $2 or recording_id = any($3::uuid[]))
      order by created_at desc`, [caseId, appointmentId, recs.rows.map((r) => r.id)]);
    const t = await c.query<{ id: string; status: string; current_version: number; crisis_status: string; crisis_categories: string[];
      model_name: string; model_version: string; duration_sec: number | null; text_enc: Buffer | null; source: string | null; purged_at: Date | null }>(
      `select t.id, t.status, t.current_version, t.crisis_status, t.crisis_categories, t.model_name, t.model_version, t.duration_sec, v.text_enc, v.source, t.purged_at
         from transcripts t left join transcript_versions v on v.transcript_id = t.id and v.version = t.current_version
        where t.appointment_id = $1 and t.therapy_case_id = $2 order by t.created_at desc limit 1`, [appointmentId, caseId]);
    const drafts = await c.query<{ id: string; status: string; content_enc: Buffer; model_name: string; model_version: string; prompt_version: string; created_at: Date; purged_at: Date | null }>(
      `select id, status, content_enc, model_name, model_version, prompt_version, created_at, purged_at from ai_drafts
        where appointment_id = $1 and therapy_case_id = $2 and kind = 'session_summary' order by created_at desc`, [appointmentId, caseId]);
    const gates = {
      stt: await checkGate(c, caseId, 'stt'),
      summary: await checkGate(c, caseId, 'session_summary'),
    };
    const tr = t.rows[0];
    await auditClinical(c, req, ctx, 'ai.session.view', cs, 'appointment', appointmentId);
    return ok({
      enabled: { recording: flags.rows[0]?.recording_enabled ?? false, stt: flags.rows[0]?.stt_enabled ?? false, ai: flags.rows[0]?.ai_enabled ?? false },
      engines: { stt: !!deps.ai.stt && deps.ai.stt.name, llm: !!deps.ai.llm && deps.ai.llm.name },
      gates: Object.fromEntries(Object.entries(gates).map(([k, g]) => [k, g.ok ? { ok: true } : { ok: false, code: g.code, missing: g.missing ?? [] }])),
      recordings: recs.rows.map((r) => ({ id: r.id, status: r.status, createdAt: r.started_at, bytes: Number(r.total_bytes) })),
      jobs: jobs.rows.map(jobView),
      transcript: tr ? {
        id: tr.id, status: tr.status, version: tr.current_version, source: tr.source, crisisStatus: tr.crisis_status, crisisCategories: tr.crisis_categories,
        model: `${tr.model_name}/${tr.model_version}`, durationSec: tr.duration_sec,
        purged: !!tr.purged_at,
        text: tr.purged_at ? null : await s.dec('transcript_versions', 'text', `${tr.id}:${tr.current_version}`, tr.text_enc),
      } : null,
      drafts: await Promise.all(drafts.rows.map(async (d) => ({
        id: d.id, status: d.status, model: `${d.model_name}/${d.model_version}`, promptVersion: d.prompt_version, createdAt: d.created_at,
        purged: !!d.purged_at,
        content: d.purged_at ? null : await s.decJson('ai_drafts', 'content', d.id, d.content_enc),
      }))),
    });
  }));

  // ---- Playback: the therapist of the case listens to a complete recording (decrypted in memory, never cached) ----
  // Streamed: chunks are decrypted one at a time, so server memory stays at one chunk whatever the length.
  app.get('/recordings/:id/audio', T, async (req, reply) => {
    const ctx = tenantCtx(req) as Ctx;
    const { id } = parse(Id, req.params);
    const out = await tx(req, async (c) => {
      const r = await c.query<{ therapy_case_id: string; status: string; mime_type: string; total_bytes: string }>(
        `select therapy_case_id, status, mime_type, total_bytes from recordings where id = $1`, [id]);
      const rec = r.rows[0];
      if (!rec) throw Errors.notFound(); // RLS: therapist of the case only
      const cs = await loadCase(c, req, ctx, rec.therapy_case_id);
      if (rec.status === 'purged') throw Errors.conflict('Removed by the retention policy');
      if (rec.status !== 'available') throw Errors.conflict('Only a complete recording can be played');
      const chunks = await c.query<{ seq: number; object_key: string }>(`select seq, object_key from recording_chunks where recording_id = $1 order by seq`, [id]);
      await auditClinical(c, req, ctx, 'voice.recording.play', cs, 'recording', id);
      return { mime: rec.mime_type, chunks: chunks.rows };
    });
    async function* audio() {
      for (const ch of out.chunks) {
        const sealed = await deps.objectStore.get(ch.object_key);
        // Each chunk in its own short transaction: no connection is held while the client reads.
        yield await withTx(deps.pool, ctx, (c) =>
          deps.fieldCrypto.decryptBytes(c, { tenantId: ctx.tenantId, table: 'recording_chunks', column: 'data', rowId: `${id}:${ch.seq}` }, sealed));
      }
    }
    const stream = Readable.from(audio());
    stream.on('error', (e) => req.log.error({ err: { type: (e as Error).name } }, 'recording stream failed'));
    return reply
      .header('content-type', out.mime)
      .header('cache-control', 'no-store')
      .header('content-disposition', 'inline')
      .header('x-content-type-options', 'nosniff')
      .send(stream);
  });

  // ---- STT ----
  app.post('/recordings/:id/transcribe', T, async (req, reply) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const r = await c.query<{ therapy_case_id: string; status: string; appointment_id: string }>(
      `select r.therapy_case_id, r.status, v.appointment_id from recordings r join voice_sessions v on v.id = r.voice_session_id where r.id = $1`, [id]);
    const rec = r.rows[0];
    if (!rec) throw Errors.notFound();
    if (rec.status !== 'available') throw Errors.conflict('Only a complete recording can be transcribed');
    if ((await c.query(`select 1 from transcripts where recording_id = $1`, [id])).rowCount) throw Errors.conflict('Already transcribed');
    const jobId = await enqueue(c, deps, ctx, { kind: 'stt', caseId: rec.therapy_case_id, recordingId: id, appointmentId: rec.appointment_id, correlationId: req.id }).catch(gateHttp);
    reply.code(202);
    return ok({ jobId });
  }));

  async function loadTranscript(c: pg.PoolClient, id: string) {
    const r = await c.query<{ id: string; therapy_case_id: string; appointment_id: string; status: string; current_version: number }>(
      `select id, therapy_case_id, appointment_id, status, current_version from transcripts where id = $1 for update`, [id]);
    if (!r.rows[0]) throw Errors.notFound(); // RLS: therapist of the case only
    if ((await c.query('select 1 from transcripts where id = $1 and purged_at is not null', [id])).rowCount) throw Errors.conflict('Removed by the retention policy');
    return r.rows[0];
  }

  // The therapist corrects the machine transcript; every version is kept, and the crisis rules run again.
  app.put('/transcripts/:id', T, async (req) => tx(req, async (c, ctx, s) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ text: z.string().trim().min(1).max(200_000) }), req.body);
    const t = await loadTranscript(c, id);
    if (t.status === 'approved') throw Errors.conflict('An approved transcript cannot be changed');
    const v = t.current_version + 1;
    await c.query(`insert into transcript_versions (transcript_id, tenant_id, therapy_case_id, version, source, text_enc, created_by) values ($1,$2,$3,$4,'therapist',$5,$6)`,
      [id, ctx.tenantId, t.therapy_case_id, v, await s.enc('transcript_versions', 'text', `${id}:${v}`, b.text), ctx.userId]);
    const crisis = crisisCheck(b.text);
    await c.query(`update transcripts set current_version = $2, crisis_status = $3, crisis_categories = $4 where id = $1`, [id, v, crisis.status, crisis.categories]);
    if (crisis.status === 'flagged') {
      const open = await c.query(`select 1 from crisis_alerts where transcript_id = $1 and status <> 'resolved'`, [id]);
      if (!open.rowCount) await recordCrisis(c, ctx.tenantId, t.therapy_case_id, id, crisis.categories);
    }
    await c.query(`insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, correlation_id)
      values ($1,$2,'therapist','ai.transcript.edit','transcript',$3,'success',$4)`, [ctx.tenantId, ctx.userId, id, req.id]);
    return ok({ id, version: v, crisisStatus: crisis.status });
  }));

  app.post('/transcripts/:id/approve', T, async (req) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const t = await loadTranscript(c, id);
    if (t.status === 'approved') throw Errors.conflict();
    await c.query(`update transcripts set status = 'approved', approved_at = now(), approved_by = $2 where id = $1`, [id, ctx.userId]);
    await c.query(`insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, correlation_id)
      values ($1,$2,'therapist','ai.transcript.approve','transcript',$3,'success',$4)`, [ctx.tenantId, ctx.userId, id, req.id]);
    // The AI summary is drafted only from an approved transcript, if the clinic and the patient allow it.
    let summaryJob: string | null = null; let summaryBlocked: string | null = null;
    try {
      summaryJob = await enqueue(c, deps, ctx, { kind: 'session_summary', caseId: t.therapy_case_id, transcriptId: id, appointmentId: t.appointment_id, correlationId: req.id });
    } catch (e) { if (e instanceof GateError) summaryBlocked = e.code; else throw e; }
    return ok({ id, status: 'approved', summaryJob, summaryBlocked });
  }));

  app.post('/transcripts/:id/summarize', T, async (req, reply) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const t = await loadTranscript(c, id);
    if (t.status !== 'approved') throw Errors.conflict('Approve the transcript first');
    const jobId = await enqueue(c, deps, ctx, { kind: 'session_summary', caseId: t.therapy_case_id, transcriptId: id, appointmentId: t.appointment_id, correlationId: req.id }).catch(gateHttp);
    reply.code(202);
    return ok({ jobId });
  }));

  // ---- Drafts: explicit accept (optionally edited) or reject. The AI never approves anything. ----
  async function loadDraft(c: pg.PoolClient, id: string) {
    const r = await c.query<{ id: string; kind: string; status: string; therapy_case_id: string; appointment_id: string | null }>(
      `select id, kind, status, therapy_case_id, appointment_id, purged_at from ai_drafts where id = $1 for update`, [id]);
    if (!r.rows[0]) throw Errors.notFound();
    if ((r.rows[0] as { purged_at?: Date | null }).purged_at) throw Errors.conflict('Removed by the retention policy');
    if (r.rows[0].status !== 'pending_review') throw Errors.conflict('Already reviewed');
    return r.rows[0];
  }

  app.post('/ai/drafts/:id/accept', T, async (req) => tx(req, async (c, ctx, s) => {
    const { id } = parse(Id, req.params);
    const d = await loadDraft(c, id);
    const cs = await loadCase(c, req, ctx, d.therapy_case_id, { write: true });
    let summaryId: string | null = null;
    if (d.kind === 'session_summary') {
      // The therapist's (possibly edited) version becomes a summary *draft*; approving it stays a separate step.
      const b = parse(z.object({ content: SummaryDraft }), req.body);
      const a = await c.query(`select 1 from appointments where id = $1 and status = 'completed'`, [d.appointment_id]);
      if (!a.rowCount) throw Errors.conflict('The session is not completed');
      const ex = await c.query<{ id: string; status: string; current_version: number }>(
        `select id, status, current_version from session_summaries where appointment_id = $1 for update`, [d.appointment_id]);
      let v: number;
      if (!ex.rows[0]) {
        summaryId = randomUUID(); v = 1;
        await c.query(`insert into session_summaries (id, tenant_id, therapy_case_id, appointment_id, therapist_membership_id, source) values ($1,$2,$3,$4,$5,'ai')`,
          [summaryId, ctx.tenantId, d.therapy_case_id, d.appointment_id, ctx.membershipId]);
      } else {
        if (ex.rows[0].status === 'approved') throw Errors.conflict('The session summary is already approved');
        summaryId = ex.rows[0].id; v = ex.rows[0].current_version + 1;
        await c.query(`update session_summaries set current_version = $2, status = 'draft', source = 'ai' where id = $1`, [summaryId, v]);
      }
      const { patientTakeaway, ...content } = b.content;
      await c.query(
        `insert into session_summary_versions (summary_id, tenant_id, therapy_case_id, version, content_enc, patient_note_enc, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
        [summaryId, ctx.tenantId, d.therapy_case_id, v, await s.enc('session_summary_versions', 'content', `${summaryId}:${v}`, JSON.stringify(content)),
         await s.enc('session_summary_versions', 'patient_note', `${summaryId}:${v}`, patientTakeaway), ctx.userId]);
      await c.query(`update ai_drafts set content_enc = $2 where id = $1`,
        [id, await s.enc('ai_drafts', 'content', id, JSON.stringify(b.content))]);
    } else {
      const b = parse(z.object({ content: ProgressDraft }), req.body);
      await c.query(`update ai_drafts set content_enc = $2 where id = $1`, [id, await s.enc('ai_drafts', 'content', id, JSON.stringify(b.content))]);
    }
    await c.query(`update ai_drafts set status = 'accepted', reviewed_at = now(), reviewed_by = $2 where id = $1`, [id, ctx.userId]);
    await auditClinical(c, req, ctx, `ai.draft.accept`, cs, 'ai_draft', id);
    return ok({ id, status: 'accepted', summaryId });
  }));

  app.post('/ai/drafts/:id/reject', T, async (req) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const d = await loadDraft(c, id);
    const cs = await loadCase(c, req, ctx, d.therapy_case_id, { write: true });
    await c.query(`update ai_drafts set status = 'rejected', reviewed_at = now(), reviewed_by = $2 where id = $1`, [id, ctx.userId]);
    await auditClinical(c, req, ctx, 'ai.draft.reject', cs, 'ai_draft', id);
    return ok({ id, status: 'rejected' });
  }));

  // ---- Progress analysis (approved data only) ----
  app.get('/cases/:caseId/progress-analysis', T, async (req) => tx(req, async (c, ctx, s) => {
    const { caseId } = parse(z.object({ caseId: z.string().uuid() }), req.params);
    const cs = await loadCase(c, req, ctx, caseId);
    const d = await c.query<{ id: string; status: string; content_enc: Buffer; model_name: string; model_version: string; created_at: Date; input_refs: unknown }>(
      `select id, status, content_enc, model_name, model_version, created_at, input_refs from ai_drafts where therapy_case_id = $1 and kind = 'progress_analysis' and purged_at is null
        order by created_at desc limit 5`, [caseId]);
    const j = await c.query(`select * from ai_jobs where therapy_case_id = $1 and kind = 'progress_analysis' order by created_at desc limit 1`, [caseId]);
    const g = await checkGate(c, caseId, 'progress_analysis');
    await auditClinical(c, req, ctx, 'ai.progress.view', cs, 'therapy_case', caseId);
    return ok({
      gate: g.ok ? { ok: true } : { ok: false, code: g.code, missing: g.missing ?? [] },
      engine: !!deps.ai.llm,
      job: jobView(j.rows[0]) ?? null,
      drafts: await Promise.all(d.rows.map(async (x) => ({
        id: x.id, status: x.status, model: `${x.model_name}/${x.model_version}`, createdAt: x.created_at, inputRefs: x.input_refs,
        content: await s.decJson('ai_drafts', 'content', x.id, x.content_enc),
      }))),
    });
  }));

  app.post('/cases/:caseId/progress-analysis', T, async (req, reply) => tx(req, async (c, ctx) => {
    const { caseId } = parse(z.object({ caseId: z.string().uuid() }), req.params);
    await loadCase(c, req, ctx, caseId, { write: true });
    const jobId = await enqueue(c, deps, ctx, { kind: 'progress_analysis', caseId, correlationId: req.id }).catch(gateHttp);
    reply.code(202);
    return ok({ jobId });
  }));

  // A failed or cancelled job can be retried by the therapist (authorization is checked again).
  app.post('/ai/jobs/:id/retry', T, async (req, reply) => tx(req, async (c, ctx) => {
    const { id } = parse(Id, req.params);
    const r = await c.query<{ kind: 'stt' | 'session_summary' | 'progress_analysis'; status: string; therapy_case_id: string; recording_id: string | null; transcript_id: string | null; appointment_id: string | null }>(
      `select kind, status, therapy_case_id, recording_id, transcript_id, appointment_id from ai_jobs where id = $1`, [id]);
    const j = r.rows[0];
    if (!j) throw Errors.notFound();
    if (!['failed', 'cancelled'].includes(j.status)) throw Errors.conflict();
    const jobId = await enqueue(c, deps, ctx, { kind: j.kind, caseId: j.therapy_case_id, recordingId: j.recording_id ?? undefined,
      transcriptId: j.transcript_id ?? undefined, appointmentId: j.appointment_id ?? undefined, correlationId: req.id }).catch(gateHttp);
    reply.code(202);
    return ok({ jobId });
  }));
}
