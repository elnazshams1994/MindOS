import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { measureLabel, ProgressChart, type ProgressPoint } from '../components/ProgressChart';
import { request } from '../lib/api';
import { fmtDateTime, fmtDay } from '../lib/format';
import { navigate } from '../lib/router';

interface CareCase { id: string; careStatus: string; therapistName: string | null; unread: number; openHomework: number }
export interface Homework {
  id: string; kind: 'text' | 'checklist'; status: string; title: string; instructions: string | null; checklist: string[];
  progress: boolean[]; response: string | null; feedback: string | null; dueAt: string | null; submittedAt: string | null; lateSubmission: boolean;
}
interface Goal { id: string; horizon: string; status: string; title: string }
interface MyCare { id: string; careStatus: string; memory: { id: string; content: string; sessionStart: string }[]; goals: Goal[]; homework: Homework[]; progress: ProgressPoint[] }
export interface Message { id: string; senderRole: 'patient' | 'therapist'; body: string | null; createdAt: string; readAt: string | null; crisisFlag?: boolean }
interface Resource { label: string; phone: string }

export const horizonLabel: Record<string, string> = { short: 'کوتاه‌مدت', medium: 'میان‌مدت', long: 'بلندمدت' };
export const goalStatusLabel: Record<string, string> = { active: 'در جریان', achieved: 'به دست آمد', paused: 'متوقف', dropped: 'کنار گذاشته شد' };
export const homeworkStatusLabel: Record<string, string> = {
  assigned: 'جدید', in_progress: 'در حال انجام', submitted: 'ارسال‌شده', reviewed: 'بازبینی‌شده', cancelled: 'لغوشده',
};

function useMyCases() {
  const [cases, setCases] = useState<CareCase[] | null>(null);
  useEffect(() => { request<CareCase[]>('GET', '/my-care').then(setCases).catch(() => setCases([])); }, []);
  return cases;
}

function NoCare() {
  return (
    <div className="card soft">
      <p>وقتی درمانگرتان درخواست شما را بپذیرد، این بخش فعال می‌شود.</p>
      <button className="primary" onClick={() => navigate('/request')}>شروع درمان و انتخاب درمانگر</button>
    </div>
  );
}

function CasePicker({ cases, value, onChange }: { cases: CareCase[]; value: string; onChange: (id: string) => void }) {
  if (cases.length < 2) return null;
  return (
    <div className="segmented" role="tablist">
      {cases.map((c) => <button key={c.id} className={c.id === value ? 'on' : ''} onClick={() => onChange(c.id)}>{c.therapistName}</button>)}
    </div>
  );
}

// =============================================================================================
export function PatientMemory() {
  const cases = useMyCases();
  const [caseId, setCaseId] = useState<string | null>(null);
  const [data, setData] = useState<MyCare | null>(null);
  const [error, setError] = useState('');
  const id = caseId ?? cases?.[0]?.id ?? null;
  const load = useCallback(async () => { if (id) setData(await request<MyCare>('GET', `/my-care/${id}`)); }, [id]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);

  if (cases === null) return null;
  return (
    <section>
      <h2>حافظه درمان</h2>
      {cases.length === 0 ? <NoCare /> : (
        <>
          <CasePicker cases={cases} value={id!} onChange={setCaseId} />
          {error && <p className="error" role="alert">{error}</p>}
          {data && (
            <>
              <h3>از جلسه‌ها</h3>
              {data.memory.length === 0 && <p className="muted">نکته‌هایی که درمانگرتان بعد از هر جلسه با شما به اشتراک بگذارد اینجا می‌آید.</p>}
              {data.memory.map((m) => (
                <article key={m.id} className="card">
                  <p className="small muted">{fmtDay(m.sessionStart)}</p>
                  <p className="pre">{m.content}</p>
                </article>
              ))}

              <h3>اهداف</h3>
              {data.goals.length === 0 && <p className="muted">هنوز هدفی ثبت نشده است.</p>}
              {data.goals.map((g) => (
                <div key={g.id} className="card soft row between">
                  <span>{g.title}</span><span className="small muted">{horizonLabel[g.horizon]} · {goalStatusLabel[g.status]}</span>
                </div>
              ))}

              <h3>تمرین‌ها</h3>
              {data.homework.length === 0 && <p className="muted">تمرینی ندارید.</p>}
              {data.homework.map((h) => <HomeworkCard key={h.id} caseId={data.id} h={h} onChange={load} canEdit={data.careStatus === 'active'} />)}

              <h3>ثبت حال</h3>
              <ProgressLog caseId={data.id} points={data.progress} onSaved={load} canEdit={data.careStatus === 'active'} />
            </>
          )}
        </>
      )}
      <PrivateNotes />
    </section>
  );
}

function HomeworkCard({ caseId, h, onChange, canEdit }: { caseId: string; h: Homework; onChange: () => Promise<void>; canEdit: boolean }) {
  const editable = canEdit && (h.status === 'assigned' || h.status === 'in_progress');
  const [progress, setProgress] = useState<boolean[]>(h.checklist.map((_, i) => !!h.progress[i]));
  const [response, setResponse] = useState(h.response ?? '');
  const [error, setError] = useState('');
  async function save(submit: boolean) {
    setError('');
    try {
      await request('PUT', `/my-care/${caseId}/homework/${h.id}`, { progress: h.kind === 'checklist' ? progress : undefined, response: response.trim() || null, submit });
      await onChange();
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <article className="card">
      <div className="row between"><strong>{h.title}</strong><span className="badge">{homeworkStatusLabel[h.status]}</span></div>
      {h.dueAt && <p className="small muted">مهلت: {fmtDateTime(h.dueAt)}{h.lateSubmission ? ' · با تأخیر ارسال شد' : ''}</p>}
      {h.instructions && <p className="pre">{h.instructions}</p>}
      {h.kind === 'checklist' && h.checklist.map((item, i) => (
        <label key={i} className="consent">
          <input type="checkbox" checked={progress[i]} disabled={!editable}
            onChange={(e) => setProgress(progress.map((v, j) => (j === i ? e.target.checked : v)))} />
          <span>{item}</span>
        </label>
      ))}
      {editable ? (
        <>
          <label htmlFor={'r' + h.id}>یادداشت شما برای درمانگر (اختیاری)</label>
          <textarea id={'r' + h.id} rows={3} value={response} onChange={(e) => setResponse(e.target.value)} maxLength={4000} />
          <div className="row">
            <button className="secondary" onClick={() => save(false)}>ذخیره</button>
            <button className="primary" onClick={() => save(true)}>ارسال برای درمانگر</button>
          </div>
        </>
      ) : h.response && <p className="pre muted">{h.response}</p>}
      {h.feedback && <p className="card soft pre"><strong>بازخورد درمانگر: </strong>{h.feedback}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}

function ProgressLog({ caseId, points, onSaved, canEdit }: { caseId: string; points: ProgressPoint[]; onSaved: () => Promise<void>; canEdit: boolean }) {
  const [measure, setMeasure] = useState('mood');
  const [score, setScore] = useState(5);
  const [msg, setMsg] = useState('');
  async function save() {
    setMsg('');
    try { await request('POST', `/my-care/${caseId}/progress`, { measure, score }); setMsg('ثبت شد.'); await onSaved(); }
    catch (e) { setMsg((e as Error).message); }
  }
  return (
    <div className="card">
      <div className="chips scroll">
        {Object.entries(measureLabel).map(([k, v]) => <button key={k} className={'chip' + (measure === k ? ' on' : '')} onClick={() => setMeasure(k)}>{v}</button>)}
      </div>
      <ProgressChart points={points} measure={measure} />
      {canEdit && (
        <>
          <label htmlFor="score">امروز {measureLabel[measure]} شما از ۰ تا ۱۰: <strong>{new Intl.NumberFormat('fa-IR').format(score)}</strong></label>
          <input id="score" type="range" min={0} max={10} value={score} onChange={(e) => setScore(Number(e.target.value))} />
          <button className="secondary" onClick={save}>ثبت</button>
        </>
      )}
      {msg && <p className="small muted" role="status">{msg}</p>}
    </div>
  );
}

function PrivateNotes() {
  const [notes, setNotes] = useState<{ id: string; body: string; updatedAt: string }[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => request<typeof notes>('GET', '/private-notes').then(setNotes), []);
  useEffect(() => { load().catch(() => {}); }, [load]);
  async function add(e: FormEvent) {
    e.preventDefault(); setError('');
    try { await request('POST', '/private-notes', { body: draft }); setDraft(''); await load(); } catch (err) { setError((err as Error).message); }
  }
  async function remove(id: string) {
    if (!confirm('این یادداشت حذف شود؟')) return;
    try { await request('DELETE', `/private-notes/${id}`); await load(); } catch (err) { setError((err as Error).message); }
  }
  return (
    <>
      <h3 className="mt">یادداشت‌های من</h3>
      <p className="small muted">🔒 فقط خودتان این یادداشت‌ها را می‌بینید؛ درمانگر و کلینیک به آن دسترسی ندارند.</p>
      <form onSubmit={add} className="card">
        <textarea rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={10000} aria-label="یادداشت جدید" required />
        <button className="secondary">افزودن</button>
      </form>
      {notes.map((n) => (
        <article key={n.id} className="card soft">
          <p className="pre">{n.body}</p>
          <div className="row between"><span className="small muted">{fmtDateTime(n.updatedAt)}</span><button className="link" onClick={() => remove(n.id)}>حذف</button></div>
        </article>
      ))}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

// =============================================================================================
export function EmergencyNotice({ resources, strong }: { resources: Resource[]; strong?: boolean }) {
  return (
    <div className={'emergency' + (strong ? ' strong' : '')} role={strong ? 'alert' : 'note'}>
      {strong ? <p><strong>اگر در خطر هستید یا به آسیب زدن به خود فکر می‌کنید، همین حالا تماس بگیرید:</strong></p>
        : <p className="small">پیام‌ها همیشه فوری خوانده نمی‌شوند. در شرایط اضطراری تماس بگیرید:</p>}
      <div className="row">
        {resources.map((r) => <a key={r.phone} className="chip" href={`tel:${r.phone}`}>{r.label} · <span dir="ltr">{r.phone}</span></a>)}
      </div>
    </div>
  );
}

export function Thread({ messages, me }: { messages: Message[]; me: 'patient' | 'therapist' }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages.length]);
  return (
    <div className="thread" aria-live="polite">
      {messages.length === 0 && <p className="muted small">هنوز پیامی رد و بدل نشده است.</p>}
      {messages.map((m) => (
        <div key={m.id} className={'bubble ' + (m.senderRole === me ? 'mine' : 'theirs') + (m.crisisFlag ? ' flagged' : '')}>
          {m.crisisFlag && <span className="small">⚠ نشانه‌ی احتمالی بحران</span>}
          {m.body === null ? <p className="muted small">این پیام طبق سیاست نگهداری داده‌ی کلینیک حذف شده است.</p> : <p className="pre">{m.body}</p>}
          <span className="small muted">{fmtDateTime(m.createdAt)}{m.senderRole === me && m.readAt ? ' · خوانده شد' : ''}</span>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

export function PatientMessages() {
  const cases = useMyCases();
  const [caseId, setCaseId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [resources, setResources] = useState<Resource[]>(EMERGENCY_RESOURCES);
  const [crisis, setCrisis] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const id = caseId ?? cases?.[0]?.id ?? null;
  const active = cases?.find((c) => c.id === id)?.careStatus === 'active';

  const load = useCallback(async () => {
    if (!id) return;
    setMessages(await request<Message[]>('GET', `/my-care/${id}/messages`));
  }, [id]);
  useEffect(() => {
    load().catch((e) => setError(e.message));
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load().catch(() => {}); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);

  async function send(e: FormEvent) {
    e.preventDefault(); setError('');
    try {
      const r = await request<{ crisis: { resources: Resource[] } | null }>('POST', `/my-care/${id}/messages`, { body: draft });
      setDraft('');
      if (r.crisis) { setCrisis(true); setResources(r.crisis.resources); }
      await load();
    } catch (err) { setError((err as Error).message); }
  }

  if (cases === null) return null;
  return (
    <section className="messages">
      <h2>پیام‌ها</h2>
      {cases.length === 0 ? <NoCare /> : (
        <>
          <CasePicker cases={cases} value={id!} onChange={setCaseId} />
          {resources.length > 0 && <EmergencyNotice resources={resources} strong={crisis} />}
          {crisis && <p className="card soft">پیام شما برای درمانگرتان با اولویت فوری علامت خورد. اگر همین حالا در خطر هستید، منتظر پاسخ نمانید و با یکی از شماره‌های بالا تماس بگیرید.</p>}
          <Thread messages={messages} me="patient" />
          {active ? (
            <form onSubmit={send} className="composer">
              <textarea rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={4000} aria-label="متن پیام" required />
              <button className="primary">ارسال</button>
            </form>
          ) : <p className="muted small">رابطه‌ی درمانی فعال نیست؛ ارسال پیام ممکن نیست.</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

/** Same list the API returns with every thread and with a crisis response. */
const EMERGENCY_RESOURCES: Resource[] = [
  { label: 'اورژانس اجتماعی', phone: '123' }, { label: 'صدای مشاور بهزیستی', phone: '1480' },
  { label: 'اورژانس پزشکی', phone: '115' }, { label: 'پلیس', phone: '110' },
];
