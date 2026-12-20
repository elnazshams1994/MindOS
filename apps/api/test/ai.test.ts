// Phase 5: STT/AI consent chain, crisis-first, structured output, no external engines, review-only drafts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx } from '../src/lib/db.ts';
import { assertInternalHost, EngineError, type LlmEngine } from '../src/modules/ai/engines.ts';
import { crisisCheck, pseudonymize, runAiTick } from '../src/modules/ai/pipeline.ts';
import type { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { activeCare, api, idem, makeApp, newPatient, setupTherapist, type Session, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const POLICY = '2026-12-draft-1';
const consent = (s: Session, type: string, decision = 'granted') =>
  api(t, s).post('/consents', { consentType: type, decision, policyVersion: POLICY }, idem());
const flags = (tenant: string, f: { recording?: boolean; stt?: boolean; ai?: boolean }) => t.admin.query(
  `update clinic_settings set recording_enabled = coalesce($2, recording_enabled), stt_enabled = coalesce($3, stt_enabled), ai_enabled = coalesce($4, ai_enabled) where tenant_id = $1`,
  [tenant, f.recording ?? null, f.stt ?? null, f.ai ?? null]);

/** A completed online session with a complete, encrypted recording (as Phase 4 leaves it). */
async function recordedSession() {
  const th = await setupTherapist(t);
  const p = await newPatient(t);
  const care = await activeCare(t, p, th, 0);
  await t.admin.query(`update appointments set mode = 'online', status = 'completed' where id = $1`, [care.appointmentId]);
  const a = (await t.admin.query(`select tenant_id, patient_membership_id, therapist_membership_id from appointments where id = $1`, [care.appointmentId])).rows[0];
  const caseId = (await api(t, th.s).get('/cases')).json().data[0].id as string;
  const vs = (await t.admin.query(
    `insert into voice_sessions (tenant_id, appointment_id, patient_membership_id, therapist_membership_id, status, recording_state, recording_consent_version)
     values ($1,$2,$3,$4,'ended','stopped',$5) returning id`, [a.tenant_id, care.appointmentId, a.patient_membership_id, a.therapist_membership_id, POLICY])).rows[0].id;
  const rid = (await t.admin.query(
    `insert into recordings (tenant_id, voice_session_id, therapy_case_id, mime_type, patient_consent_version, status, chunk_count, total_bytes)
     values ($1,$2,$3,'audio/webm',$4,'available',2,2000) returning id`, [a.tenant_id, vs, caseId, POLICY])).rows[0].id;
  const c = await t.admin.connect();
  try {
    await c.query('begin');
    for (const seq of [0, 1]) {
      const data = Buffer.alloc(1000, seq + 1);
      const key = `${a.tenant_id}/${rid}/${seq}`;
      await (t.deps.objectStore as MemoryObjectStore).put(key, await t.deps.fieldCrypto.encryptBytes(c, { tenantId: a.tenant_id, table: 'recording_chunks', column: 'data', rowId: `${rid}:${seq}` }, data));
      await c.query(`insert into recording_chunks (recording_id, tenant_id, seq, bytes, sha256, object_key) values ($1,$2,$3,1000,$4,$5)`, [rid, a.tenant_id, seq, Buffer.alloc(32), key]);
    }
    await c.query('commit');
  } finally { c.release(); }
  return { th, p, appointmentId: care.appointmentId as string, caseId, recordingId: rid as string, tenant: a.tenant_id as string };
}
async function fullConsent(p: Session, types = ['voice_session', 'recording', 'speech_to_text', 'ai_processing']) {
  for (const ty of types) expect((await consent(p, ty)).statusCode).toBe(201);
}
const view = async (f: { th: { s: Session }; caseId: string; appointmentId: string }) => {
  const r = await api(t, f.th.s).get(`/cases/${f.caseId}/sessions/${f.appointmentId}/ai`);
  if (r.statusCode !== 200) throw new Error(`view ${r.statusCode} ${r.body}`);
  return r.json().data;
};

describe('recording playback', () => {
  it('the therapist of the case hears the decrypted recording; nobody else can; every play is audited; never cached', async () => {
    const f = await recordedSession();
    const r = await api(t, f.th.s).get(`/recordings/${f.recordingId}/audio`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('audio/webm');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.rawPayload.equals(Buffer.concat([Buffer.alloc(1000, 1), Buffer.alloc(1000, 2)]))).toBe(true);
    const audited = await t.admin.query(`select count(*)::int as n from audit_records where action = 'voice.recording.play' and resource_id = $1`, [f.recordingId]);
    expect(audited.rows[0].n).toBe(1);

    expect((await api(t, f.p).get(`/recordings/${f.recordingId}/audio`)).statusCode).toBe(403);   // patients do not get the recording here
    const other = await setupTherapist(t);
    expect((await api(t, other.s).get(`/recordings/${f.recordingId}/audio`)).statusCode).toBe(404);

    await t.admin.query(`update recordings set status = 'incomplete' where id = $1`, [f.recordingId]);
    expect((await api(t, f.th.s).get(`/recordings/${f.recordingId}/audio`)).statusCode).toBe(409);
  });
});

describe('consent chain and tenant flags', () => {
  it('STT needs the clinic flag and voice → recording → speech_to_text consent from the patient', async () => {
    const f = await recordedSession();
    const go = () => api(t, f.th.s).post(`/recordings/${f.recordingId}/transcribe`);
    expect((await go()).json().error.code).toBe('FEATURE_DISABLED');
    await flags(f.tenant, { recording: true, stt: true });
    await fullConsent(f.p, ['voice_session', 'recording']);
    const r = await go();
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('CONSENT_REQUIRED');
    await consent(f.p, 'speech_to_text');
    expect((await go()).statusCode).toBe(202);
    expect((await go()).statusCode).toBe(409); // one live job per recording

    expect((await api(t, f.p).post(`/recordings/${f.recordingId}/transcribe`)).statusCode).toBe(403);
    const other = await setupTherapist(t);
    expect((await api(t, other.s).post(`/recordings/${f.recordingId}/transcribe`)).statusCode).toBe(404);
    await flags(f.tenant, { recording: false, stt: false });
  });

  it('a consent withdrawn before the job runs cancels it and stores nothing', async () => {
    const f = await recordedSession();
    await flags(f.tenant, { recording: true, stt: true });
    await fullConsent(f.p);
    await api(t, f.th.s).post(`/recordings/${f.recordingId}/transcribe`);
    await consent(f.p, 'speech_to_text', 'revoked');
    await runAiTick(t.deps, 50);
    const j = (await t.admin.query(`select status, error_code from ai_jobs where recording_id = $1`, [f.recordingId])).rows[0];
    expect(j).toEqual({ status: 'cancelled', error_code: 'consent_missing' });
    expect((await t.admin.query(`select count(*)::int as n from transcripts where recording_id = $1`, [f.recordingId])).rows[0].n).toBe(0);
    const ev = await t.admin.query(`select event from ai_audit_records where job_id = (select id from ai_jobs where recording_id = $1)`, [f.recordingId]);
    expect(ev.rows.map((r) => r.event)).toEqual(['denied']);
    await flags(f.tenant, { recording: false, stt: false });
  });
});

describe('pipeline: STT → therapist review → crisis → AI draft → therapist decision', () => {
  it('runs end to end and the AI never approves anything', async () => {
    const f = await recordedSession();
    await flags(f.tenant, { recording: true, stt: true });
    await fullConsent(f.p);
    await api(t, f.th.s).post(`/recordings/${f.recordingId}/transcribe`);
    await runAiTick(t.deps, 50);

    let v = await view(f);
    expect(v.transcript).toMatchObject({ status: 'draft', version: 1, source: 'stt', crisisStatus: 'clear', model: 'dev-synthetic/dev-stt-1' });
    expect(v.transcript.text).toContain('جدول افکار');
    // Encrypted at rest.
    const raw = (await t.admin.query(`select text_enc from transcript_versions where transcript_id = $1`, [v.transcript.id])).rows[0].text_enc as Buffer;
    expect(raw.includes(Buffer.from('جدول'))).toBe(false);

    // The therapist corrects and approves; AI is not enabled yet, so no summary is drafted.
    const edited = v.transcript.text + '\nمراجع: هفته‌ی بعد درباره‌ی خانواده صحبت کنیم.';
    expect((await api(t, f.th.s).put(`/transcripts/${v.transcript.id}`, { text: edited })).json().data).toMatchObject({ version: 2, crisisStatus: 'clear' });
    const appr = await api(t, f.th.s).post(`/transcripts/${v.transcript.id}/approve`);
    expect(appr.json().data).toMatchObject({ status: 'approved', summaryJob: null, summaryBlocked: 'feature_disabled' });
    expect((await api(t, f.th.s).put(`/transcripts/${v.transcript.id}`, { text: 'x' })).statusCode).toBe(409);

    await flags(f.tenant, { ai: true });
    expect((await api(t, f.th.s).post(`/transcripts/${v.transcript.id}/summarize`)).statusCode).toBe(202);
    await runAiTick(t.deps, 50);
    v = await view(f);
    expect(v.drafts).toHaveLength(1);
    expect(v.drafts[0]).toMatchObject({ status: 'pending_review', model: 'dev-synthetic/dev-llm-1', promptVersion: 'summary-fa-1' });
    // Nothing reaches the session summary until the therapist accepts.
    expect((await t.admin.query(`select count(*)::int as n from session_summaries where appointment_id = $1`, [f.appointmentId])).rows[0].n).toBe(0);

    const content = { ...v.drafts[0].content, plan: 'برنامه‌ی ویرایش‌شده توسط درمانگر.' };
    const acc = await api(t, f.th.s).post(`/ai/drafts/${v.drafts[0].id}/accept`, { content });
    expect(acc.statusCode).toBe(200);
    const sum = (await t.admin.query(`select status, source from session_summaries where appointment_id = $1`, [f.appointmentId])).rows[0];
    expect(sum).toEqual({ status: 'draft', source: 'ai' }); // still a draft: approval is the therapist's separate act
    const cv = await api(t, f.th.s).get(`/cases/${f.caseId}`);
    const sess = cv.json().data.sessions.find((x: { id: string }) => x.id === f.appointmentId);
    expect(sess.summary.content.plan).toBe('برنامه‌ی ویرایش‌شده توسط درمانگر.');
    expect((await api(t, f.th.s).post(`/ai/drafts/${v.drafts[0].id}/reject`)).statusCode).toBe(409);

    // AI audit: metadata only.
    const au = await t.admin.query(`select event, model_name, input_chars, output_chars from ai_audit_records where therapy_case_id = $1 order by id`, [f.caseId]);
    expect(au.rows.map((r) => r.event)).toEqual(['authorized', 'succeeded', 'authorized', 'succeeded']);
    const cols = (await t.admin.query(`select column_name from information_schema.columns where table_name = 'ai_audit_records'`)).rows.map((r) => r.column_name);
    expect(cols.some((c) => /text|content|prompt$|output$/.test(c))).toBe(false);

    // The patient can see none of it.
    const pm = (await t.admin.query(`select patient_membership_id from appointments where id = $1`, [f.appointmentId])).rows[0].patient_membership_id;
    const pu = (await t.admin.query(`select user_id from clinic_memberships where id = $1`, [pm])).rows[0].user_id;
    const seen = await withTx(t.pool, { tenantId: f.tenant, userId: pu, membershipId: pm }, async (c) => ({
      transcripts: (await c.query(`select count(*)::int as n from transcripts`)).rows[0].n,
      drafts: (await c.query(`select count(*)::int as n from ai_drafts`)).rows[0].n,
      jobs: (await c.query(`select count(*)::int as n from ai_jobs`)).rows[0].n,
    }));
    expect(seen).toEqual({ transcripts: 0, drafts: 0, jobs: 0 });
    expect((await api(t, f.p).get(`/cases/${f.caseId}/sessions/${f.appointmentId}/ai`)).statusCode).toBe(403);
    await flags(f.tenant, { recording: false, stt: false, ai: false });
  });

  it('crisis rules run on the transcript before any AI step, and a detector error is "unknown", not "clear"', async () => {
    expect(crisisCheck('سلام', () => { throw new Error('boom'); })).toEqual({ status: 'unknown', categories: [] });
    const f = await recordedSession();
    await flags(f.tenant, { recording: true, stt: true });
    await fullConsent(f.p);
    await api(t, f.th.s).post(`/recordings/${f.recordingId}/transcribe`);
    await runAiTick(t.deps, 50);
    const tr = (await view(f)).transcript;
    const r = await api(t, f.th.s).put(`/transcripts/${tr.id}`, { text: tr.text + '\nمراجع: گاهی فکر می‌کنم کاش مرده بودم.' });
    expect(r.json().data.crisisStatus).toBe('flagged');
    const al = await t.admin.query(`select categories, message_id from crisis_alerts where transcript_id = $1`, [tr.id]);
    expect(al.rows).toEqual([{ categories: ['suicidal_ideation'], message_id: null }]);
    expect((await view(f)).transcript.crisisCategories).toEqual(['suicidal_ideation']);
    await flags(f.tenant, { recording: false, stt: false });
  });
});

describe('engine failures and output validation', () => {
  async function approvedTranscript() {
    const f = await recordedSession();
    await flags(f.tenant, { recording: true, stt: true, ai: true });
    await fullConsent(f.p);
    await api(t, f.th.s).post(`/recordings/${f.recordingId}/transcribe`);
    await runAiTick(t.deps, 50);
    const tr = (await view(f)).transcript;
    // Approving queues the summary job automatically now that AI is enabled.
    expect((await api(t, f.th.s).post(`/transcripts/${tr.id}/approve`)).json().data.summaryJob).toBeTruthy();
    return { ...f, transcriptId: tr.id as string };
  }
  const withLlm = async (llm: LlmEngine, fn: () => Promise<void>) => {
    const real = t.deps.ai.llm; t.deps.ai.llm = llm;
    try { await fn(); } finally { t.deps.ai.llm = real; }
  };

  it('output that does not match the schema is never stored', async () => {
    const f = await approvedTranscript();
    await withLlm({ name: 'bad', version: '1', complete: async () => JSON.stringify({ themes: 'x', interventions: 'y', plan: 'z', patientTakeaway: 'w', diagnosis: 'F41' }) },
      () => runAiTick(t.deps, 50).then(() => undefined));
    const j = (await t.admin.query(`select status, error_code, attempts from ai_jobs where transcript_id = $1`, [f.transcriptId])).rows[0];
    expect(j).toMatchObject({ status: 'queued', error_code: 'validation_failed', attempts: 1 });
    expect((await t.admin.query(`select count(*)::int as n from ai_drafts where transcript_id = $1`, [f.transcriptId])).rows[0].n).toBe(0);
    const au = await t.admin.query(`select event, error_code from ai_audit_records where job_id = (select id from ai_jobs where transcript_id = $1) order by id`, [f.transcriptId]);
    expect(au.rows.map((r) => r.event)).toEqual(['authorized', 'validation_failed']);
  });

  it('an unavailable engine leaves the job waiting, then failed — with no fallback anywhere', async () => {
    const f = await approvedTranscript();
    let calls = 0;
    await withLlm({ name: 'down', version: '1', complete: async () => { calls++; throw new EngineError('engine_unavailable'); } }, async () => {
      for (let i = 0; i < 3; i++) {
        await runAiTick(t.deps, 50);
        await t.admin.query(`update ai_jobs set run_after = now() where transcript_id = $1 and status = 'queued'`, [f.transcriptId]);
      }
    });
    expect(calls).toBe(3);
    const j = (await t.admin.query(`select status, error_code, attempts from ai_jobs where transcript_id = $1`, [f.transcriptId])).rows[0];
    expect(j).toEqual({ status: 'failed', error_code: 'engine_unavailable', attempts: 3 });
    // The therapist can retry once the engine is back.
    const jid = (await t.admin.query(`select id from ai_jobs where transcript_id = $1`, [f.transcriptId])).rows[0].id;
    expect((await api(t, f.th.s).post(`/ai/jobs/${jid}/retry`)).statusCode).toBe(202);
    await runAiTick(t.deps, 50);
    expect((await t.admin.query(`select count(*)::int as n from ai_drafts where transcript_id = $1`, [f.transcriptId])).rows[0].n).toBe(1);
  });

  it('engine hosts must be internal; external AI providers are refused outright', () => {
    expect(() => assertInternalHost('https://api.openai.com/v1', [])).toThrow(/external provider/);
    expect(() => assertInternalHost('https://api.anthropic.com', ['api.anthropic.com'])).toThrow(/external provider/);
    expect(() => assertInternalHost('https://ai.example.com', [])).toThrow(/not an internal/);
    expect(() => assertInternalHost('http://10.0.0.20:8000', [])).not.toThrow();
    expect(() => assertInternalHost('http://192.168.1.5', [])).not.toThrow();
    expect(() => assertInternalHost('http://whisper.internal:9000', [])).not.toThrow();
    expect(() => assertInternalHost('https://gpu1.clinic-dc.ir', ['gpu1.clinic-dc.ir'])).not.toThrow();
  });

  it('the minimal input builder replaces names, phone numbers and e-mails', () => {
    const out = pseudonymize('نگار رضایی گفت با 09121234567 یا negar@example.com تماس بگیرید. نگار خسته بود.', ['نگار رضایی', 'نگار', 'رضایی']);
    expect(out).not.toMatch(/نگار|رضایی|0912|example/);
    expect(out).toContain('[مراجع]');
  });
});

describe('progress analysis', () => {
  it('uses only approved data and stays a draft for the therapist', async () => {
    const th = await setupTherapist(t);
    const p = await newPatient(t);
    const care = await activeCare(t, p, th, 0);
    const caseId = (await api(t, th.s).get('/cases')).json().data[0].id as string;
    const tenant = (await t.admin.query(`select tenant_id from therapy_cases where id = $1`, [caseId])).rows[0].tenant_id;
    await flags(tenant, { ai: true });
    expect((await api(t, th.s).post(`/cases/${caseId}/progress-analysis`)).json().error.code).toBe('CONSENT_REQUIRED');
    await consent(p, 'ai_processing');

    await t.admin.query(`update appointments set status = 'completed' where id = $1`, [care.appointmentId]);
    await api(t, th.s).put(`/cases/${caseId}/sessions/${care.appointmentId}/summary`, { content: { themes: 'خواب', interventions: 'بهداشت خواب', plan: 'ثبت خواب' }, patientNote: null });
    for (const score of [3, 5, 7]) await api(t, p).post(`/my-care/${caseId}/progress`, { measure: 'mood', score }, idem());

    expect((await api(t, th.s).post(`/cases/${caseId}/progress-analysis`)).statusCode).toBe(202);
    await runAiTick(t.deps, 50);
    let pa = (await api(t, th.s).get(`/cases/${caseId}/progress-analysis`)).json().data;
    expect(pa.drafts[0]).toMatchObject({ status: 'pending_review', inputRefs: { summaries: 0, scores: 3 } }); // the draft summary was not used

    expect((await api(t, th.s).post(`/ai/drafts/${pa.drafts[0].id}/accept`, { content: { ...pa.drafts[0].content, trend: 'stable' } })).statusCode).toBe(200);
    pa = (await api(t, th.s).get(`/cases/${caseId}/progress-analysis`)).json().data;
    expect(pa.drafts[0]).toMatchObject({ status: 'accepted', content: { trend: 'stable' } });
    await flags(tenant, { ai: false });
  });
});
