import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTx } from '../../lib/db.ts';
import type { Deps } from '../../lib/types.ts';
import { detectCrisis } from '../clinical/crisis.ts';
import { CURRENT_POLICY_VERSIONS } from '../consent/routes.ts';
import { EngineError, type AiEngines } from './engines.ts';

export type JobKind = 'stt' | 'session_summary' | 'progress_analysis';

/** The consent chain each step needs from the patient (current policy versions). */
export const CONSENT_CHAIN: Record<JobKind, (keyof typeof CURRENT_POLICY_VERSIONS)[]> = {
  stt: ['voice_session', 'recording', 'speech_to_text'],
  session_summary: ['voice_session', 'recording', 'speech_to_text', 'ai_processing'],
  progress_analysis: ['ai_processing'],
};
export const PROMPT_VERSION: Record<Exclude<JobKind, 'stt'>, string> = {
  session_summary: 'summary-fa-1',
  progress_analysis: 'progress-fa-1',
};

export type GateFailure = 'feature_disabled' | 'consent_missing' | 'engine_unavailable';

/** Tenant flag + patient consent chain. Checked when a job is requested and again right before it runs. */
export async function checkGate(c: pg.PoolClient, caseId: string, kind: JobKind): Promise<{ ok: true } | { ok: false; code: GateFailure; missing?: string[] }> {
  const f = await c.query<{ stt_enabled: boolean; ai_enabled: boolean; recording_enabled: boolean }>(
    `select stt_enabled, ai_enabled, recording_enabled from clinic_settings where tenant_id = app.current_tenant()`);
  const s = f.rows[0];
  const enabled = kind === 'stt' ? s?.stt_enabled && s.recording_enabled
    : kind === 'session_summary' ? s?.stt_enabled && s.ai_enabled && s.recording_enabled
    : s?.ai_enabled;
  if (!enabled) return { ok: false, code: 'feature_disabled' };
  const missing: string[] = [];
  for (const type of CONSENT_CHAIN[kind]) {
    const r = await c.query<{ ok: boolean }>(`select app.patient_consent($1, $2, $3) as ok`, [caseId, type, CURRENT_POLICY_VERSIONS[type]]);
    if (!r.rows[0]?.ok) missing.push(type);
  }
  return missing.length ? { ok: false, code: 'consent_missing', missing } : { ok: true };
}

export class GateError extends Error {
  constructor(readonly code: GateFailure | 'already_queued' | 'not_ready', readonly missing?: string[]) { super(code); }
}

export async function enqueue(
  c: pg.PoolClient, deps: Deps,
  ctx: { tenantId: string; userId: string; membershipId: string },
  job: { kind: JobKind; caseId: string; recordingId?: string; transcriptId?: string; appointmentId?: string; correlationId?: string },
): Promise<string> {
  const engine = job.kind === 'stt' ? deps.ai.stt : deps.ai.llm;
  if (!engine) throw new GateError('engine_unavailable');
  const g = await checkGate(c, job.caseId, job.kind);
  if (!g.ok) throw new GateError(g.code, g.missing);
  const training = await c.query<{ ok: boolean }>(`select app.patient_consent($1, 'model_training', $2) as ok`,
    [job.caseId, CURRENT_POLICY_VERSIONS.model_training]);
  await c.query('savepoint enqueue');
  try {
    const r = await c.query<{ id: string }>(
      `insert into ai_jobs (tenant_id, therapy_case_id, kind, recording_id, transcript_id, appointment_id,
                            requested_by_membership, requested_by_user, prompt_version, training_eligible, correlation_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [ctx.tenantId, job.caseId, job.kind, job.recordingId ?? null, job.transcriptId ?? null, job.appointmentId ?? null,
       ctx.membershipId, ctx.userId, job.kind === 'stt' ? null : PROMPT_VERSION[job.kind], training.rows[0]?.ok ?? false, job.correlationId ?? null]);
    await c.query('release savepoint enqueue');
    return r.rows[0]!.id;
  } catch (e) {
    await c.query('rollback to savepoint enqueue');
    if ((e as { code?: string }).code === '23505') throw new GateError('already_queued');
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// Minimal input builder: only what the task needs; identifying details replaced before leaving the DB tier.
// ---------------------------------------------------------------------------------------------
export function pseudonymize(text: string, names: string[]): string {
  let out = text;
  for (const n of names.filter((x) => x && x.trim().length >= 2)) {
    out = out.split(n.trim()).join('[مراجع]');
  }
  return out
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[ایمیل]')
    .replace(/(?:\+?98|0)?9[0-9۰-۹]{9}|[0-9۰-۹][0-9۰-۹ -]{8,}[0-9۰-۹]/g, '[شماره]');
}

async function patientNames(c: pg.PoolClient, caseId: string): Promise<string[]> {
  const r = await c.query<{ first_name: string | null; last_name: string | null }>(
    `select pp.first_name, pp.last_name from therapy_cases tc join patient_profiles pp on pp.membership_id = tc.patient_membership_id where tc.id = $1`, [caseId]);
  const p = r.rows[0];
  return p ? [p.first_name && p.last_name ? `${p.first_name} ${p.last_name}` : '', p.first_name ?? '', p.last_name ?? ''] : [];
}

// ---------------------------------------------------------------------------------------------
// Structured output: the model's JSON must match exactly, or nothing is stored.
// ---------------------------------------------------------------------------------------------
const text = (max: number) => z.string().trim().min(1).max(max);
export const SummaryDraft = z.object({
  themes: text(4000), interventions: text(4000), plan: text(4000), patientTakeaway: text(1500),
}).strict();
export const ProgressDraft = z.object({
  trend: z.enum(['improving', 'stable', 'worsening', 'unclear']),
  observations: z.array(text(600)).min(1).max(6),
  suggestedFocus: z.array(text(600)).max(4),
}).strict();
const SCHEMAS = {
  session_summary: {
    zod: SummaryDraft,
    json: { type: 'object', additionalProperties: false, required: ['themes', 'interventions', 'plan', 'patientTakeaway'],
      properties: { themes: { type: 'string' }, interventions: { type: 'string' }, plan: { type: 'string' }, patientTakeaway: { type: 'string' } } },
    system: 'تو دستیار مستندسازی یک روان‌درمانگر هستی. فقط بر اساس متن جلسه، پیش‌نویس خلاصه‌ی بالینی کوتاه و دقیق به فارسی بنویس. ' +
      'چیزی را که در متن نیست اضافه نکن، تشخیص نگذار و دارو پیشنهاد نکن. patientTakeaway جمله‌ای ساده و حمایتگر برای خود مراجع است. ' +
      'خروجی فقط JSON مطابق طرح‌واره.',
  },
  progress_analysis: {
    zod: ProgressDraft,
    json: { type: 'object', additionalProperties: false, required: ['trend', 'observations', 'suggestedFocus'],
      properties: { trend: { type: 'string', enum: ['improving', 'stable', 'worsening', 'unclear'] },
        observations: { type: 'array', items: { type: 'string' }, maxItems: 6 },
        suggestedFocus: { type: 'array', items: { type: 'string' }, maxItems: 4 } } },
    system: 'تو دستیار تحلیل روند درمان برای یک روان‌درمانگر هستی. فقط از داده‌های تأییدشده‌ی داده‌شده استفاده کن، به فارسی و محتاط بنویس، ' +
      'اگر داده کافی نیست trend را unclear بگذار. خروجی فقط JSON مطابق طرح‌واره.',
  },
} as const;

// ---------------------------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------------------------
interface JobRow {
  id: string; tenant_id: string; therapy_case_id: string; kind: JobKind; recording_id: string | null; transcript_id: string | null;
  appointment_id: string | null; attempts: number; max_attempts: number; prompt_version: string | null; correlation_id: string | null;
}
type Prepared =
  | { kind: 'stt'; audio: Buffer; mime: string; appointmentId: string }
  | { kind: 'session_summary' | 'progress_analysis'; system: string; user: string; inputRefs: Record<string, unknown> };

async function aiAudit(c: pg.PoolClient, j: JobRow, event: string, m: Partial<{ model: string; version: string; inputChars: number; outputChars: number; ms: number; code: string }> = {}) {
  await c.query(
    `insert into ai_audit_records (tenant_id, therapy_case_id, job_id, kind, event, model_name, model_version, prompt_version,
       input_chars, output_chars, duration_ms, error_code, correlation_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [j.tenant_id, j.therapy_case_id, j.id, j.kind, event, m.model ?? null, m.version ?? null, j.prompt_version,
     m.inputChars ?? null, m.outputChars ?? null, m.ms ?? null, m.code ?? null, j.correlation_id]);
}

/** Runs due jobs. Exported for tests; the worker loop calls it on every tick. */
export async function runAiTick(deps: Deps, limit = 3): Promise<number> {
  const claimed = await deps.pool.query<{ id: string; tenant_id: string; user_id: string; membership_id: string }>(
    `select * from app.claim_ai_jobs($1)`, [limit]);
  for (const cl of claimed.rows) {
    await runJob(deps, cl).catch(async () => {
      // Unexpected error: requeue (or fail) without recording any content.
      await deps.pool.query(`select app.cancel_ai_job($1, 'internal_error')`, [cl.id]).catch(() => {});
    });
  }
  return claimed.rowCount ?? 0;
}

async function runJob(deps: Deps, cl: { id: string; tenant_id: string; user_id: string; membership_id: string }) {
  const ctx = { tenantId: cl.tenant_id, userId: cl.user_id, membershipId: cl.membership_id };
  // 1. Authorization before execution + minimal input (short transaction).
  const prep = await withTx(deps.pool, ctx, async (c) => {
    const r = await c.query<JobRow>(
      `select id, tenant_id, therapy_case_id, kind, recording_id, transcript_id, appointment_id, attempts, max_attempts, prompt_version, correlation_id
         from ai_jobs where id = $1`, [cl.id]);
    const j = r.rows[0];
    if (!j) return { cancelled: 'requester_lost_access' as const };   // RLS: no longer the therapist of the case
    const g = await checkGate(c, j.therapy_case_id, j.kind);
    if (!g.ok) {
      await c.query(`update ai_jobs set status = 'cancelled', error_code = $2, finished_at = now(), locked_until = null where id = $1`, [j.id, g.code]);
      await aiAudit(c, j, 'denied', { code: g.code });
      return { done: true as const };
    }
    await aiAudit(c, j, 'authorized');
    return { job: j, input: await prepareInput(c, deps, j) };
  });
  if ('cancelled' in prep) { await deps.pool.query(`select app.cancel_ai_job($1, $2)`, [cl.id, prep.cancelled]); return; }
  if ('done' in prep) return;
  const { job, input } = prep;
  if (!input) {
    await finishFailed(deps, ctx, job, 'input_not_ready', true);
    return;
  }

  // 2. Engine call outside any transaction. No fallback: an unavailable engine leaves the job queued/failed.
  const started = Date.now();
  try {
    if (input.kind === 'stt') {
      if (!deps.ai.stt) throw new EngineError('engine_unavailable');
      const out = await deps.ai.stt.transcribe(input.audio, input.mime);
      await saveTranscript(deps, ctx, job, input.appointmentId, out, Date.now() - started, input.audio.length);
    } else {
      const llm = deps.ai.llm;
      if (!llm) throw new EngineError('engine_unavailable');
      const spec = SCHEMAS[input.kind];
      const raw = await llm.complete({ system: input.system, user: input.user, schemaName: input.kind, jsonSchema: spec.json });
      let parsed: unknown;
      try { parsed = spec.zod.parse(JSON.parse(raw)); } catch {
        await withTx(deps.pool, ctx, (c) => aiAudit(c, job, 'validation_failed', { model: llm.name, version: llm.version, inputChars: input.user.length, outputChars: raw.length, ms: Date.now() - started, code: 'schema_mismatch' }));
        await finishFailed(deps, ctx, job, 'validation_failed', false);
        return;
      }
      await saveDraft(deps, ctx, job, input, parsed, raw.length, Date.now() - started);
    }
  } catch (e) {
    const code = e instanceof EngineError ? e.code : 'internal_error';
    await withTx(deps.pool, ctx, (c) => aiAudit(c, job, 'failed', { ms: Date.now() - started, code }));
    await finishFailed(deps, ctx, job, code, false);
  }
}

async function finishFailed(deps: Deps, ctx: object, j: JobRow, code: string, final: boolean) {
  await withTx(deps.pool, ctx, (c) => c.query(
    `update ai_jobs set error_code = $2, locked_until = null,
            status = case when $3 or attempts >= max_attempts then 'failed' else 'queued' end,
            run_after = now() + make_interval(mins => 2 * attempts * attempts),
            finished_at = case when $3 or attempts >= max_attempts then now() end
      where id = $1`, [j.id, code, final]));
}

async function prepareInput(c: pg.PoolClient, deps: Deps, j: JobRow): Promise<Prepared | null> {
  if (j.kind === 'stt') {
    const r = await c.query<{ status: string; mime_type: string; appointment_id: string }>(
      `select r.status, r.mime_type, v.appointment_id from recordings r join voice_sessions v on v.id = r.voice_session_id where r.id = $1`, [j.recording_id]);
    if (r.rows[0]?.status !== 'available') return null; // only complete recordings are transcribed
    const chunks = await c.query<{ seq: number; object_key: string }>(`select seq, object_key from recording_chunks where recording_id = $1 order by seq`, [j.recording_id]);
    const parts: Buffer[] = [];
    for (const ch of chunks.rows) {
      const sealed = await deps.objectStore.get(ch.object_key);
      parts.push(await deps.fieldCrypto.decryptBytes(c, { tenantId: j.tenant_id, table: 'recording_chunks', column: 'data', rowId: `${j.recording_id}:${ch.seq}` }, sealed));
    }
    return { kind: 'stt', audio: Buffer.concat(parts), mime: r.rows[0].mime_type, appointmentId: r.rows[0].appointment_id };
  }
  const names = await patientNames(c, j.therapy_case_id);
  const dec = (table: string, column: string, rowId: string, b: Buffer | null) => deps.fieldCrypto.decrypt(c, { tenantId: j.tenant_id, table, column, rowId }, b);
  if (j.kind === 'session_summary') {
    const t = await c.query<{ status: string; current_version: number; text_enc: Buffer }>(
      `select t.status, t.current_version, v.text_enc from transcripts t join transcript_versions v on v.transcript_id = t.id and v.version = t.current_version where t.id = $1`,
      [j.transcript_id]);
    if (t.rows[0]?.status !== 'approved') return null; // AI runs only on a transcript the therapist approved
    const txt = (await dec('transcript_versions', 'text', `${j.transcript_id}:${t.rows[0].current_version}`, t.rows[0].text_enc))!;
    return {
      kind: 'session_summary', system: SCHEMAS.session_summary.system,
      user: `متن جلسه:\n${pseudonymize(txt, names)}`,
      inputRefs: { transcriptId: j.transcript_id, transcriptVersion: t.rows[0].current_version },
    };
  }
  // Progress analysis: only approved summaries, scores and active goal titles.
  const sums = await c.query<{ id: string; v: number; content_enc: Buffer; start: Date }>(
    `select s.id, s.current_version as v, sv.content_enc, lower(a.period) as start
       from session_summaries s join session_summary_versions sv on sv.summary_id = s.id and sv.version = s.current_version
       join appointments a on a.id = s.appointment_id
      where s.therapy_case_id = $1 and s.status = 'approved' order by lower(a.period) desc limit 8`, [j.therapy_case_id]);
  const scores = await c.query<{ measure: string; score: number; recorded_at: Date }>(
    `select measure, score, recorded_at from progress_records where therapy_case_id = $1 order by recorded_at desc limit 60`, [j.therapy_case_id]);
  const goals = await c.query<{ id: string; title_enc: Buffer }>(`select id, title_enc from goals where therapy_case_id = $1 and status = 'active'`, [j.therapy_case_id]);
  if (!sums.rowCount && !scores.rowCount) return null;
  const lines: string[] = [];
  for (const s of [...sums.rows].reverse()) {
    const ct = JSON.parse((await dec('session_summary_versions', 'content', `${s.id}:${s.v}`, s.content_enc))!) as Record<string, string>;
    lines.push(`جلسه‌ی ${s.start.toISOString().slice(0, 10)}: موضوعات: ${ct.themes ?? ''} | مداخله: ${ct.interventions ?? ''} | برنامه: ${ct.plan ?? ''}`);
  }
  const titles = await Promise.all(goals.rows.map((g) => dec('goals', 'title', g.id, g.title_enc)));
  const user = [
    'خلاصه‌های تأییدشده:', ...lines,
    'نمره‌ها (۰ تا ۱۰):', ...[...scores.rows].reverse().map((s) => `${s.recorded_at.toISOString().slice(0, 10)} ${s.measure}=${s.score}`),
    'اهداف فعال:', ...titles.map((t) => `- ${t}`),
  ].join('\n');
  return { kind: 'progress_analysis', system: SCHEMAS.progress_analysis.system, user: pseudonymize(user, names),
    inputRefs: { summaries: sums.rowCount, scores: scores.rowCount, goals: goals.rowCount } };
}

/** Crisis rules run before any AI step; a failure of the check is 'unknown', never 'clear'. */
export function crisisCheck(textIn: string, detect: (t: string) => string[] = detectCrisis): { status: 'clear' | 'flagged' | 'unknown'; categories: string[] } {
  try {
    const cats = detect(textIn);
    return cats.length ? { status: 'flagged', categories: cats } : { status: 'clear', categories: [] };
  } catch {
    return { status: 'unknown', categories: [] };
  }
}

async function recordCrisis(c: pg.PoolClient, tenantId: string, caseId: string, transcriptId: string, cats: string[]) {
  await c.query(`insert into crisis_alerts (tenant_id, therapy_case_id, transcript_id, categories) values ($1,$2,$3,$4)`,
    [tenantId, caseId, transcriptId, cats]);
}
export { recordCrisis };

async function saveTranscript(deps: Deps, ctx: object, j: JobRow, appointmentId: string,
  out: { text: string; language: string | null; durationSec: number | null }, ms: number, inBytes: number) {
  const stt = deps.ai.stt!;
  await withTx(deps.pool, ctx, async (c) => {
    // Consent may have been withdrawn while the engine was running: then nothing is stored.
    const g = await checkGate(c, j.therapy_case_id, 'stt');
    if (!g.ok) {
      await c.query(`update ai_jobs set status = 'cancelled', error_code = $2, finished_at = now(), locked_until = null where id = $1`, [j.id, g.code]);
      await aiAudit(c, j, 'cancelled', { code: g.code });
      return;
    }
    const id = randomUUID();
    const crisis = crisisCheck(out.text);
    await c.query(
      `insert into transcripts (id, tenant_id, therapy_case_id, recording_id, appointment_id, crisis_status, crisis_categories, language, duration_sec, model_name, model_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, j.tenant_id, j.therapy_case_id, j.recording_id, appointmentId, crisis.status, crisis.categories, out.language, out.durationSec, stt.name, stt.version]);
    await c.query(`insert into transcript_versions (transcript_id, tenant_id, therapy_case_id, version, source, text_enc) values ($1,$2,$3,1,'stt',$4)`,
      [id, j.tenant_id, j.therapy_case_id, await deps.fieldCrypto.encrypt(c, { tenantId: j.tenant_id, table: 'transcript_versions', column: 'text', rowId: `${id}:1` }, out.text)]);
    if (crisis.status === 'flagged') await recordCrisis(c, j.tenant_id, j.therapy_case_id, id, crisis.categories);
    await c.query(`update ai_jobs set status = 'succeeded', finished_at = now(), locked_until = null, error_code = null, model_name = $2, model_version = $3 where id = $1`,
      [j.id, stt.name, stt.version]);
    await aiAudit(c, j, 'succeeded', { model: stt.name, version: stt.version, inputChars: inBytes, outputChars: out.text.length, ms });
  });
}

async function saveDraft(deps: Deps, ctx: object, j: JobRow, input: Extract<Prepared, { system: string }>, content: unknown, outChars: number, ms: number) {
  const llm = deps.ai.llm!;
  await withTx(deps.pool, ctx, async (c) => {
    const g = await checkGate(c, j.therapy_case_id, j.kind);
    if (!g.ok) {
      await c.query(`update ai_jobs set status = 'cancelled', error_code = $2, finished_at = now(), locked_until = null where id = $1`, [j.id, g.code]);
      await aiAudit(c, j, 'cancelled', { code: g.code });
      return;
    }
    const id = randomUUID();
    await c.query(
      `insert into ai_drafts (id, tenant_id, therapy_case_id, kind, job_id, appointment_id, transcript_id, content_enc, input_refs, model_name, model_version, prompt_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, j.tenant_id, j.therapy_case_id, j.kind, j.id, j.kind === 'session_summary' ? j.appointment_id : null, j.transcript_id,
       await deps.fieldCrypto.encrypt(c, { tenantId: j.tenant_id, table: 'ai_drafts', column: 'content', rowId: id }, JSON.stringify(content)),
       JSON.stringify(input.inputRefs), llm.name, llm.version, j.prompt_version]);
    await c.query(`update ai_jobs set status = 'succeeded', finished_at = now(), locked_until = null, error_code = null, model_name = $2, model_version = $3 where id = $1`,
      [j.id, llm.name, llm.version]);
    await aiAudit(c, j, 'succeeded', { model: llm.name, version: llm.version, inputChars: input.user.length, outputChars: outChars, ms });
  });
}

export type { AiEngines };
