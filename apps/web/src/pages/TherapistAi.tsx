import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, fetchBinary, request } from '../lib/api';
import { streamAudio } from '../lib/stream-audio';
import { fmtDateTime } from '../lib/format';

const consentName: Record<string, string> = {
  voice_session: 'جلسه‌ی صوتی', recording: 'ضبط', speech_to_text: 'تبدیل گفتار به متن', ai_processing: 'پیش‌نویس هوش مصنوعی',
};
const crisisName: Record<string, string> = { suicidal_ideation: 'افکار خودکشی', self_harm: 'آسیب به خود', harm_to_others: 'آسیب به دیگران' };
const jobKind: Record<string, string> = { stt: 'تبدیل به متن', session_summary: 'پیش‌نویس خلاصه', progress_analysis: 'تحلیل روند' };
const jobStatus: Record<string, string> = { queued: 'در صف', running: 'در حال پردازش', succeeded: 'انجام شد', failed: 'ناموفق', cancelled: 'لغو شد' };
const jobError: Record<string, string> = {
  engine_unavailable: 'سرور پردازش داخلی در دسترس نیست', engine_timeout: 'پردازش بیش از حد طول کشید', engine_bad_response: 'پاسخ نامعتبر از سرور پردازش',
  validation_failed: 'خروجی مدل با قالب لازم جور نبود و ذخیره نشد', consent_missing: 'رضایت مراجع پس گرفته شد', feature_disabled: 'این قابلیت برای کلینیک خاموش شد',
  input_not_ready: 'داده‌ی ورودی آماده نبود', requester_lost_access: 'دسترسی درخواست‌دهنده پایان یافت', internal_error: 'خطای داخلی',
};
const trendName: Record<string, string> = { improving: 'رو به بهبود', stable: 'پایدار', worsening: 'رو به افت', unclear: 'نامشخص (داده‌ی کافی نیست)' };

interface Gate { ok: boolean; code?: string; missing?: string[] }
interface Job { id: string; kind: string; status: string; errorCode: string | null; attempts: number }
interface SummaryContent { themes: string; interventions: string; plan: string; patientTakeaway: string }
interface Draft<C> { id: string; status: 'pending_review' | 'accepted' | 'rejected'; model: string; content: C; createdAt: string; purged?: boolean }
interface SessionAiData {
  enabled: { recording: boolean; stt: boolean; ai: boolean };
  engines: { stt: string | false; llm: string | false };
  gates: { stt: Gate; summary: Gate };
  recordings: { id: string; status: string; createdAt: string; bytes: number }[];
  jobs: Job[];
  transcript: { id: string; status: 'draft' | 'approved'; version: number; source: string; crisisStatus: 'clear' | 'flagged' | 'unknown'; crisisCategories: string[]; model: string; text: string | null; purged?: boolean } | null;
  drafts: Draft<SummaryContent>[];
}

function gateText(g: Gate) {
  if (g.ok) return '';
  if (g.code === 'feature_disabled') return 'این قابلیت برای کلینیک فعال نیست.';
  if (g.code === 'consent_missing') return `مراجع این رضایت‌ها را نداده است: ${(g.missing ?? []).map((m) => consentName[m] ?? m).join('، ')}.`;
  return 'در حال حاضر ممکن نیست.';
}
const modelLabel = (m: string) => (m.startsWith('dev-synthetic') ? 'موتور آزمایشی (خروجی ساختگی)' : m);
const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);
const live = (jobs: Job[]) => jobs.some((j) => j.status === 'queued' || j.status === 'running');

function JobLine({ j, onRetry }: { j: Job; onRetry: () => void }) {
  return (
    <p className="small">
      {jobKind[j.kind]}: <span className="badge">{jobStatus[j.status]}</span>
      {j.errorCode && <span className="muted"> · {jobError[j.errorCode] ?? j.errorCode}</span>}
      {(j.status === 'failed' || j.status === 'cancelled') && <button className="link" onClick={onRetry}>تلاش دوباره</button>}
    </p>
  );
}

/** Per-session review: machine transcript → therapist correction/approval → AI draft → accept (edited) or reject. */
export function SessionAi({ caseId, appointmentId, writable, onChanged }: { caseId: string; appointmentId: string; writable: boolean; onChanged: () => void }) {
  const [d, setD] = useState<SessionAiData | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    const x = await request<SessionAiData>('GET', `/cases/${caseId}/sessions/${appointmentId}/ai`);
    setD(x);
    setText((t) => (x.transcript && (t === '' || x.transcript.status === 'approved') ? x.transcript.text ?? '' : t));
    return x;
  }, [caseId, appointmentId]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  // While a job is queued or running, check back every few seconds.
  useEffect(() => {
    if (!d || !live(d.jobs)) return;
    const t = setTimeout(() => { load().catch(() => {}); }, 3000);
    return () => clearTimeout(t);
  }, [d, load]);

  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    setError('');
    try { await fn(); await load(); after?.(); } catch (e) { setError((e as Error).message); }
  };
  if (!d) return error ? <p className="error">{error}</p> : null;
  const rec = d.recordings.find((r) => r.status === 'available');
  if (!rec && !d.transcript) return null; // nothing recorded for this session

  const tr = d.transcript;
  const sttJob = d.jobs.find((j) => j.kind === 'stt');
  const sumJob = d.jobs.find((j) => j.kind === 'session_summary');
  const pending = d.drafts.find((x) => x.status === 'pending_review' && !x.purged);
  const retry = (j: Job) => run(() => request('POST', `/ai/jobs/${j.id}/retry`));

  return (
    <div className="ai-panel">
      <h4>متن جلسه و پیش‌نویس هوش مصنوعی</h4>
      <p className="small muted">پردازش فقط روی سرورهای داخلی انجام می‌شود. هیچ خروجی ماشینی بدون تأیید شما در پرونده ثبت نمی‌شود.</p>

      {rec && <Playback recordingId={rec.id} />}

      {!tr && (
        <>
          {sttJob && <JobLine j={sttJob} onRetry={() => retry(sttJob)} />}
          {!sttJob && rec && (d.gates.stt.ok && d.engines.stt
            ? writable && <button className="secondary" onClick={() => run(() => request('POST', `/recordings/${rec.id}/transcribe`))}>تبدیل صدای ضبط‌شده به متن</button>
            : <p className="small muted">{d.engines.stt ? gateText(d.gates.stt) : 'سرور تبدیل گفتار به متن پیکربندی نشده است.'}</p>)}
        </>
      )}

      {tr?.purged && <p className="small muted">متن این جلسه طبق سیاست نگهداری داده‌ی کلینیک حذف شده است.</p>}
      {tr && !tr.purged && tr.text !== null && (
        <section className="ai-block">
          <div className="row between">
            <strong>متن جلسه</strong>
            <span className="small muted">
              {tr.status === 'approved' ? 'تأییدشده توسط شما' : tr.source === 'stt' ? 'پیش‌نویس ماشینی — بازبینی لازم است' : `ویرایش شما (نسخه ${fa(tr.version)})`} · {modelLabel(tr.model)}
            </span>
          </div>
          {tr.crisisStatus === 'flagged' && (
            <p className="crisis-flag" role="alert">نشانه‌ی احتمالی بحران در متن: {tr.crisisCategories.map((c) => crisisName[c] ?? c).join('، ')}. این هشدار در داشبورد هم ثبت شد.</p>
          )}
          {tr.crisisStatus === 'unknown' && (
            <p className="crisis-unknown" role="alert">بررسی خودکار بحران روی این متن انجام نشد. نتیجه «نامشخص» است، نه «بدون بحران»؛ لطفاً متن را خودتان مرور کنید.</p>
          )}
          <label htmlFor={'tr' + tr.id} className="visually-hidden">متن جلسه</label>
          <textarea id={'tr' + tr.id} rows={10} value={text} disabled={!writable || tr.status === 'approved'} onChange={(e) => setText(e.target.value)} />
          {writable && tr.status === 'draft' && (
            <div className="row">
              <button className="secondary" disabled={text.trim() === (tr.text ?? '').trim()} onClick={() => run(() => request('PUT', `/transcripts/${tr.id}`, { text }))}>ذخیره‌ی اصلاحات</button>
              <button className="primary" disabled={text.trim() !== (tr.text ?? '').trim()} onClick={() => run(() => request('POST', `/transcripts/${tr.id}/approve`))}>تأیید متن</button>
              {text.trim() !== (tr.text ?? '').trim() && <span className="small muted">پیش از تأیید، اصلاحات را ذخیره کنید.</span>}
            </div>
          )}
        </section>
      )}

      {tr?.status === 'approved' && (
        <section className="ai-block">
          <p><strong>پیش‌نویس خلاصه‌ی جلسه</strong></p>
          {sumJob && live([sumJob]) && <JobLine j={sumJob} onRetry={() => retry(sumJob)} />}
          {sumJob && !live([sumJob]) && sumJob.status !== 'succeeded' && <JobLine j={sumJob} onRetry={() => retry(sumJob)} />}
          {pending
            ? <SummaryDraftReview key={pending.id} draft={pending} writable={writable}
                onAccept={(content) => run(() => request('POST', `/ai/drafts/${pending.id}/accept`, { content }), onChanged)}
                onReject={() => run(() => request('POST', `/ai/drafts/${pending.id}/reject`))} />
            : !live(d.jobs) && writable && (d.gates.summary.ok && d.engines.llm
              ? <button className="secondary" onClick={() => run(() => request('POST', `/transcripts/${tr.id}/summarize`))}>{d.drafts.length ? 'پیش‌نویس تازه' : 'تهیه‌ی پیش‌نویس خلاصه'}</button>
              : <p className="small muted">{d.engines.llm ? gateText(d.gates.summary) : 'سرور مدل زبانی پیکربندی نشده است.'}</p>)}
          {d.drafts.filter((x) => x.status !== 'pending_review').map((x) => (
            <p key={x.id} className="small muted">پیش‌نویس {fmtDateTime(x.createdAt)}: {x.status === 'accepted' ? 'پذیرفته شد و به خلاصه‌ی جلسه منتقل شد' : 'رد شد'}</p>
          ))}
        </section>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function SummaryDraftReview({ draft, writable, onAccept, onReject }: { draft: Draft<SummaryContent>; writable: boolean; onAccept: (c: SummaryContent) => void; onReject: () => void }) {
  const [c, setC] = useState(draft.content);
  const fields = [['themes', 'موضوعات اصلی'], ['interventions', 'مداخلات'], ['plan', 'برنامه جلسه بعد'], ['patientTakeaway', 'نکته برای مراجع (پیشنهاد)']] as const;
  const valid = fields.every(([k]) => c[k].trim().length > 0);
  return (
    <div className="ai-draft">
      <p className="ai-label">پیش‌نویس هوش مصنوعی · {modelLabel(draft.model)} — تا تأیید شما در پرونده ثبت نمی‌شود</p>
      {fields.map(([k, label]) => (
        <div key={k}>
          <label htmlFor={k + draft.id}>{label}</label>
          <textarea id={k + draft.id} rows={k === 'patientTakeaway' ? 2 : 3} value={c[k]} disabled={!writable} maxLength={k === 'patientTakeaway' ? 1500 : 4000} onChange={(e) => setC({ ...c, [k]: e.target.value })} />
        </div>
      ))}
      {writable && (
        <div className="row">
          <button className="primary" disabled={!valid} onClick={() => onAccept(c)}>تأیید و انتقال به خلاصه‌ی جلسه</button>
          <button className="link" onClick={onReject}>رد پیش‌نویس</button>
        </div>
      )}
      <p className="small muted">پس از انتقال، خلاصه به‌صورت پیش‌نویس در بخش خلاصه‌ی همین جلسه قرار می‌گیرد و تأیید نهایی آن جداگانه با شماست.</p>
    </div>
  );
}

interface ProgressContent { trend: string; observations: string[]; suggestedFocus: string[] }
interface ProgressData { gate: Gate; engine: boolean; job: Job | null; drafts: (Draft<ProgressContent> & { inputRefs: { summaries?: number; scores?: number; goals?: number } })[] }

/** AI trend analysis from approved summaries and scores only; a draft for the therapist, never shown to the patient. */
export function ProgressAnalysis({ caseId, writable }: { caseId: string; writable: boolean }) {
  const [d, setD] = useState<ProgressData | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => request<ProgressData>('GET', `/cases/${caseId}/progress-analysis`).then(setD), [caseId]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  useEffect(() => {
    if (!d?.job || !live([d.job])) return;
    const t = setTimeout(() => { load().catch(() => {}); }, 3000);
    return () => clearTimeout(t);
  }, [d, load]);
  const run = async (fn: () => Promise<unknown>) => { setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };
  if (!d) return error ? <p className="error">{error}</p> : null;
  const latest = d.drafts[0];
  return (
    <div className="card ai-panel">
      <h4>تحلیل روند (هوش مصنوعی)</h4>
      <p className="small muted">فقط از خلاصه‌های تأییدشده، نمره‌های ثبت‌شده و عنوان اهداف فعال استفاده می‌شود. برای مراجع نمایش داده نمی‌شود.</p>
      {d.job && d.job.status !== 'succeeded' && <JobLine j={d.job} onRetry={() => run(() => request('POST', `/ai/jobs/${d.job!.id}/retry`))} />}
      {latest && (
        <div className={latest.status === 'pending_review' ? 'ai-draft' : ''}>
          <p className="ai-label">
            {latest.status === 'pending_review' ? 'پیش‌نویس — بازبینی شما لازم است' : latest.status === 'accepted' ? 'پذیرفته‌شده' : 'ردشده'}
            {' '}· {modelLabel(latest.model)} · بر پایه‌ی {fa(latest.inputRefs.summaries ?? 0)} خلاصه و {fa(latest.inputRefs.scores ?? 0)} نمره
          </p>
          <p><strong>روند:</strong> {trendName[latest.content.trend] ?? latest.content.trend}</p>
          <ul>{latest.content.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>
          {latest.content.suggestedFocus.length > 0 && <><p className="small"><strong>تمرکز پیشنهادی:</strong></p><ul>{latest.content.suggestedFocus.map((o, i) => <li key={i}>{o}</li>)}</ul></>}
          {writable && latest.status === 'pending_review' && (
            <div className="row">
              <button className="primary" onClick={() => run(() => request('POST', `/ai/drafts/${latest.id}/accept`, { content: latest.content }))}>پذیرفتن</button>
              <button className="link" onClick={() => run(() => request('POST', `/ai/drafts/${latest.id}/reject`))}>رد</button>
            </div>
          )}
        </div>
      )}
      {writable && !(d.job && live([d.job])) && (d.gate.ok && d.engine
        ? <button className="secondary" onClick={() => run(() => request('POST', `/cases/${caseId}/progress-analysis`))}>{latest ? 'تحلیل تازه' : 'تهیه‌ی تحلیل روند'}</button>
        : <p className="small muted">{d.engine ? gateText(d.gate) : 'سرور مدل زبانی پیکربندی نشده است.'}</p>)}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** Listen to the session recording. It plays while it downloads, is fetched with the session token and stays in memory. */
function Playback({ recordingId }: { recordingId: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const stop = useRef<AbortController | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [error, setError] = useState('');
  useEffect(() => () => stop.current?.abort(), []);
  const load = async () => {
    const ctl = stop.current = new AbortController();
    setState('loading'); setError('');
    try { await streamAudio(await fetchBinary(`/recordings/${recordingId}/audio`, ctl.signal), audio.current!, ctl.signal); }
    catch (e) {
      if (ctl.signal.aborted) return;
      ctl.abort(); setState('idle');
      setError(e instanceof ApiError ? e.message : 'دریافت صدا قطع شد. دوباره تلاش کنید.');
    }
  };
  return (
    <div className="ai-block">
      <audio ref={audio} hidden={state !== 'ready'} controls autoPlay controlsList="nodownload" className="block" onLoadedMetadata={() => setState('ready')}>مرورگر شما پخش صدا را پشتیبانی نمی‌کند.</audio>
      {state !== 'ready' && <button className="secondary" disabled={state === 'loading'} onClick={load}>{state === 'loading' ? 'در حال آماده‌سازی…' : 'گوش دادن به صدای ضبط‌شده'}</button>}
      <p className="small muted">هر بار گوش دادن در گزارش ممیزی ثبت می‌شود. فایل روی دستگاه ذخیره نمی‌شود.</p>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
