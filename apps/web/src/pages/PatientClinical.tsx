import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { measureLabel, ProgressChart, type ProgressPoint } from '../components/ProgressChart';
import { isVoice, VoiceNotes } from '../components/VoiceNote';
import { AttachButton, AttachmentList, type Attachment } from '../components/Attachments';
import { Icon } from '../components/Icon';
import { request } from '../lib/api';
import { fmtDateTime, fmtDay } from '../lib/format';
import { navigate } from '../lib/router';

interface CareCase { id: string; careStatus: string; therapistName: string | null; unread: number; openHomework: number }
export interface Homework {
  id: string; kind: 'text' | 'checklist'; status: string; title: string; instructions: string | null; checklist: string[];
  progress: boolean[]; response: string | null; feedback: string | null; dueAt: string | null; submittedAt: string | null; lateSubmission: boolean;
  attachments?: Attachment[];
}
interface Goal { id: string; horizon: string; status: string; title: string }
interface MyCare { id: string; careStatus: string; memory: { id: string; content: string; sessionStart: string }[]; goals: Goal[]; homework: Homework[]; progress: ProgressPoint[] }
export interface Message { id: string; senderRole: 'patient' | 'therapist'; body: string | null; createdAt: string; readAt: string | null; crisisFlag?: boolean; attachments?: Attachment[] }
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
const memoryTabs = [['path', 'مسیر'], ['goals', 'اهداف'], ['homework', 'تمرین‌ها'], ['mood', 'ثبت حال'], ['notes', 'یادداشت من']] as const;
type MemoryTab = typeof memoryTabs[number][0];
const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);

export function PatientMemory() {
  const [tab, setTab] = useState<MemoryTab>(() => {
    const t = new URLSearchParams(location.search).get('tab');
    return memoryTabs.find(([k]) => k === t)?.[0] ?? 'path';
  });
  const cases = useMyCases();
  const [caseId, setCaseId] = useState<string | null>(null);
  const [data, setData] = useState<MyCare | null>(null);
  const [error, setError] = useState('');
  const id = caseId ?? cases?.[0]?.id ?? null;
  const load = useCallback(async () => { if (id) setData(await request<MyCare>('GET', `/my-care/${id}`)); }, [id]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);

  const loading = <p className="muted" role="status">در حال بارگذاری…</p>;
  const memory = data ? [...data.memory].sort((a, b) => b.sessionStart.localeCompare(a.sessionStart)) : [];
  const openHomework = data?.homework.filter((h) => h.status === 'assigned' || h.status === 'in_progress').length ?? 0;
  return (
    <section>
      <h2 style={{ marginBottom: 4 }}>حافظه درمان</h2>
      <p className="p-privacy" style={{ margin: '0 0 14px' }}><Icon name="lock" size={15} />درمانگرتان تعیین می‌کند چه بخش‌هایی اینجا نمایش داده شود</p>
      <div className="p-seg" role="group" aria-label="بخش‌های حافظه درمان">
        {memoryTabs.map(([k, v]) => (
          <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{v}{k === 'homework' && openHomework > 0 ? ` (${fa(openHomework)})` : ''}</button>
        ))}
      </div>
      {tab === 'notes' ? <PrivateNotes /> : cases === null ? loading : cases.length === 0 ? <NoCare /> : (
        <>
          <CasePicker cases={cases} value={id!} onChange={setCaseId} />
          {error && <p className="error" role="alert">{error}</p>}
          {!data && !error && loading}
          {data && tab === 'path' && (
            <>
              {data.goals.some((g) => g.status === 'active') && (
                <div className="card">
                  <div className="p-card-head"><h3>اهداف فعلی</h3></div>
                  {data.goals.filter((g) => g.status === 'active').map((g) => (
                    <div key={g.id} className="p-goal"><div><b>{g.title}</b><small>{horizonLabel[g.horizon]}</small></div></div>
                  ))}
                </div>
              )}
              <div className="p-section-title"><h3>مسیر درمان</h3>{memory.length > 0 && <span className="small muted">{fa(memory.length)} جلسه</span>}</div>
              {memory.length === 0
                ? <div className="card soft"><p className="muted small" style={{ margin: 0 }}>نکته‌هایی که درمانگرتان بعد از هر جلسه با شما به اشتراک بگذارد اینجا، به ترتیب زمان، جمع می‌شود.</p></div>
                : (
                  <div className="p-timeline">
                    {memory.map((m, i) => (
                      <article key={m.id} className={'p-tl' + (i === 0 ? ' now' : '')}>
                        <span className="date">{fmtDay(m.sessionStart)}</span>
                        <p className="pre p-note">{m.content}</p>
                        <span className="p-approved"><Icon name="shield" size={14} />تأییدشده توسط درمانگر</span>
                      </article>
                    ))}
                  </div>
                )}
            </>
          )}
          {data && tab === 'goals' && (
            data.goals.length === 0 ? <div className="card soft"><p className="muted small" style={{ margin: 0 }}>هنوز هدفی ثبت نشده است. اهداف را درمانگرتان همراه با شما تعیین می‌کند.</p></div> : (
              <div className="card">
                {data.goals.map((g) => (
                  <div key={g.id} className="p-goal">
                    <div><b>{g.title}</b><small>{horizonLabel[g.horizon]}</small></div>
                    <span className={'p-chip ' + (g.status === 'achieved' ? 'ok' : g.status === 'active' ? 'wait' : '')}>
                      {g.status === 'achieved' && <Icon name="check" size={14} />}{goalStatusLabel[g.status]}
                    </span>
                  </div>
                ))}
              </div>
            )
          )}
          {data && tab === 'homework' && (
            <>
              {data.homework.length === 0 && <div className="card soft"><p className="muted small" style={{ margin: 0 }}>تمرینی ندارید.</p></div>}
              {data.homework.map((h) => <HomeworkCard key={h.id} caseId={data.id} h={h} onChange={load} canEdit={data.careStatus === 'active'} />)}
            </>
          )}
          {data && tab === 'mood' && <ProgressLog caseId={data.id} points={data.progress} onSaved={load} canEdit={data.careStatus === 'active'} />}
        </>
      )}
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
    <article className="card hw-card">
      <div className="row between"><strong>{h.title}</strong><span className="badge">{homeworkStatusLabel[h.status]}</span></div>
      {h.dueAt && <p className="small muted">مهلت: {fmtDateTime(h.dueAt)}{h.lateSubmission ? ' · با تأخیر ارسال شد' : ''}</p>}
      {h.instructions && <p className="pre">{h.instructions}</p>}
      <VoiceNotes items={h.attachments} />
      {h.kind === 'checklist' && h.checklist.map((item, i) => (
        <label key={i} className="consent">
          <input type="checkbox" checked={progress[i]} disabled={!editable}
            onChange={(e) => setProgress(progress.map((v, j) => (j === i ? e.target.checked : v)))} />
          <span>{item}</span>
        </label>
      ))}
      <AttachmentList items={h.attachments?.filter((a) => !isVoice(a))} />
      {editable ? (
        <>
          <div className="hw-attach"><AttachButton path={`/my-care/${caseId}/homework/${h.id}/files`} label="افزودن فایل یا عکس" onDone={onChange} onError={setError} /></div>
          <label htmlFor={'r' + h.id}>یادداشت شما برای درمانگر (اختیاری)</label>
          <textarea id={'r' + h.id} rows={3} value={response} onChange={(e) => setResponse(e.target.value)} maxLength={4000} />
          <div className="hw-submit">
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
        {Object.entries(measureLabel).map(([k, v]) => <button key={k} className={'chip' + (measure === k ? ' on' : '')} aria-pressed={measure === k} onClick={() => setMeasure(k)}>{v}</button>)}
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
      <h3>یادداشت‌های من</h3>
      <p className="p-privacy" style={{ marginTop: 0 }}><Icon name="lock" size={15} />فقط خودتان این یادداشت‌ها را می‌بینید؛ درمانگر و کلینیک به آن دسترسی ندارند.</p>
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
        {resources.map((r) => <a key={r.phone} className="chip" href={`tel:${r.phone}`}>{r.label} <b dir="ltr">{r.phone.replace(/\d/g, (d) => fa(Number(d)))}</b></a>)}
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
          {m.crisisFlag && <span className="small with-icon"><Icon name="alert" size={16} />نشانه‌ی احتمالی بحران</span>}
          {m.body === null ? <p className="muted small">این پیام طبق سیاست نگهداری داده‌ی کلینیک حذف شده است.</p> : <p className="pre">{m.body}</p>}
          <AttachmentList items={m.attachments} />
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
              <div className="col">
                <button className="primary">ارسال</button>
                <AttachButton<{ crisis: { resources: Resource[] } | null }> path={`/my-care/${id}/messages/files`} caption={draft} label="پیوست"
                  onDone={async (r) => { setDraft(''); if (r.crisis) { setCrisis(true); setResources(r.crisis.resources); } await load(); }} onError={setError} />
              </div>
            </form>
          ) : <p className="muted small">رابطه‌ی درمانی فعال نیست؛ ارسال پیام ممکن نیست.</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

/** Same list the API returns with every thread and with a crisis response. */
export const EMERGENCY_RESOURCES: Resource[] = [
  { label: 'اورژانس اجتماعی', phone: '123' }, { label: 'صدای مشاور بهزیستی', phone: '1480' },
  { label: 'اورژانس پزشکی', phone: '115' }, { label: 'پلیس', phone: '110' },
];
