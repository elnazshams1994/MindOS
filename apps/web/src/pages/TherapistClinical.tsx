import { DatePicker } from '../components/DatePicker';
import { today } from '../lib/jalali';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Icon } from '../components/Icon';
import { canEnterVoice } from './PatientCare';
import { ProgressAnalysis, SessionAi } from './TherapistAi';
import { measureLabel, ProgressChart, type ProgressPoint } from '../components/ProgressChart';
import { request } from '../lib/api';
import { ageOf, educationLabel, genderLabel, maritalLabel, type PatientProfile } from './PatientProfile';
import { apptStatusLabel, fmtDateTime, fmtDay, fmtTime, modeLabel } from '../lib/format';
import { isVoice, uploadVoice, VoiceNotes, VoiceRecorder } from '../components/VoiceNote';
import { AttachButton, AttachmentList } from '../components/Attachments';
import { goalStatusLabel, homeworkStatusLabel, horizonLabel, Thread, type Homework, type Message } from './PatientClinical';

const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);
const name = (f?: string | null, l?: string | null) => [f, l].filter(Boolean).join(' ') || 'مراجع';
const crisisLabel: Record<string, string> = { suicidal_ideation: 'افکار خودکشی', self_harm: 'آسیب به خود', harm_to_others: 'آسیب به دیگران' };
const summaryStatusLabel: Record<string, string> = { draft: 'پیش‌نویس', under_review: 'در انتظار بازبینی', approved: 'تأییدشده', rejected: 'ردشده' };

interface Dashboard {
  today: { id: string; start: string; end: string; status: string; mode: string; type: string; caseId: string | null; patientFirstName: string | null; patientLastName: string | null }[];
  crisisAlerts: { id: string; caseId: string; categories: string[]; status: string; createdAt: string; patientFirstName: string | null; patientLastName: string | null }[];
  unreadMessages: number; homeworkToReview: number; summariesPending: number;
}

export function TherapistDashboard({ openCase, joinVoice }: { openCase: (id: string) => void; joinVoice?: (appointmentId: string) => void }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => request<Dashboard>('GET', '/therapist/dashboard').then(setD), []);
  useEffect(() => {
    load().catch((e) => setError(e.message));
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load().catch(() => {}); }, 30_000);
    return () => clearInterval(timer);
  }, [load]);
  async function alert(id: string, action: 'acknowledge' | 'resolve') {
    try { await request('POST', `/crisis-alerts/${id}/${action}`); await load(); } catch (e) { setError((e as Error).message); }
  }
  if (!d) return error ? <p className="error">{error}</p> : null;
  return (
    <>
      {d.crisisAlerts.length > 0 && (
        <section className="card span2 crisis" role="alert">
          <h3 className="with-icon"><Icon name="alert" size={20} />هشدار فوری</h3>
          {d.crisisAlerts.map((a) => (
            <div key={a.id} className="row between">
              <span><strong>{name(a.patientFirstName, a.patientLastName)}</strong> · {a.categories.map((c) => crisisLabel[c] ?? c).join('، ')} · {fmtDateTime(a.createdAt)}
                {a.status === 'acknowledged' && <span className="badge"> دیده شد</span>}</span>
              <span className="row">
                <button className="secondary" onClick={() => openCase(a.caseId)}>باز کردن پرونده</button>
                {a.status === 'open' && <button className="link" onClick={() => alert(a.id, 'acknowledge')}>دیدم</button>}
                <button className="link" onClick={() => confirm('هشدار پیگیری شد و بسته شود؟') && alert(a.id, 'resolve')}>پیگیری شد</button>
              </span>
            </div>
          ))}
        </section>
      )}
      <section className="card">
        <h3>امروز</h3>
        {d.today.length === 0 && <p className="muted">امروز جلسه‌ای ندارید.</p>}
        {d.today.map((a) => (
          <div key={a.id} className="today-item">
            <button className="list-button" onClick={() => a.caseId && openCase(a.caseId)} disabled={!a.caseId}>
              <span>{fmtTime(a.start)} · {name(a.patientFirstName, a.patientLastName)}</span>
              <span className="small muted">{modeLabel[a.mode]} · {apptStatusLabel[a.status]}</span>
            </button>
            {joinVoice && canEnterVoice(a) && <button className="primary" onClick={() => joinVoice(a.id)}>ورود به جلسه‌ی آنلاین</button>}
          </div>
        ))}
      </section>
      <section className="card">
        <h3>کارهای باز</h3>
        <p>پیام خوانده‌نشده: <strong>{fa(d.unreadMessages)}</strong></p>
        <p>تمرین در انتظار بازبینی: <strong>{fa(d.homeworkToReview)}</strong></p>
        <p>جلسه‌ی بدون خلاصه‌ی تأییدشده: <strong>{fa(d.summariesPending)}</strong></p>
      </section>
    </>
  );
}

interface CaseListItem { id: string; careStatus: string; patientFirstName: string | null; patientLastName: string | null; nextAppointment: string | null; unread: number; openAlerts: number }

export function CaseList({ openCase }: { openCase: (id: string) => void }) {
  const [list, setList] = useState<CaseListItem[]>([]);
  useEffect(() => { request<CaseListItem[]>('GET', '/cases').then(setList).catch(() => {}); }, []);
  return (
    <section className="card span2">
      <h3>مراجعان من</h3>
      {list.length === 0 && <p className="muted">هنوز مراجع فعالی ندارید.</p>}
      {list.map((c) => (
        <button key={c.id} className="list-button" onClick={() => openCase(c.id)}>
          <span className="with-icon">{c.openAlerts > 0 && <span className="alert-dot" role="img" aria-label="هشدار باز"><Icon name="alert" size={18} /></span>}{name(c.patientFirstName, c.patientLastName)}{c.careStatus !== 'active' && <span className="small muted"> (غیرفعال)</span>}</span>
          <span className="small muted">
            {c.unread > 0 && `${fa(c.unread)} پیام جدید · `}{c.nextAppointment ? `جلسه بعد: ${fmtDay(c.nextAppointment)}` : 'جلسه‌ای رزرو نشده'}
          </span>
        </button>
      ))}
    </section>
  );
}

// =============================================================================================
/** One line of background from the registration profile; empty for patients who joined before it existed. */
const background = (p: PatientProfile | null) => p ? [
  p.birthYear && `${fa(ageOf(p.birthYear))} ساله`, p.gender && genderLabel[p.gender], p.maritalStatus && maritalLabel[p.maritalStatus],
  p.education && educationLabel[p.education], p.occupation,
].filter(Boolean).join(' · ') : '';

interface Summary { id: string; status: string; version: number; content: { themes: string; interventions: string; plan: string } | null; patientNote: string | null }
interface CaseData {
  id: string; careStatus: string; patient: PatientProfile | null;
  notes: { id: string; appointmentId: string | null; version: number; updatedAt: string; body: string }[];
  sessions: { id: string; start: string; status: string; mode: string; type: string; summary: Summary | null }[];
  goals: { id: string; horizon: string; status: string; title: string; visibleToPatient: boolean }[];
  homework: Homework[];
  progress: ProgressPoint[];
  memory: { id: string; kind: string; visibleToPatient: boolean; sessionStart: string; content: unknown }[];
}

const SECTIONS = [
  { key: 'sessions', label: 'جلسه‌ها و خلاصه' }, { key: 'notes', label: 'یادداشت بالینی' }, { key: 'goals', label: 'اهداف' },
  { key: 'homework', label: 'تمرین' }, { key: 'progress', label: 'پیشرفت' }, { key: 'memory', label: 'حافظه درمان' }, { key: 'messages', label: 'پیام‌ها' },
];

/** What each section holds right now, shown under its name in the index. `todo` marks work waiting for the therapist. */
function sectionFact(key: string, d: CaseData): { text: string; todo?: boolean } {
  const count = (n: number, what: string) => ({ text: n ? `${fa(n)} ${what}` : 'خالی' });
  if (key === 'sessions') {
    const held = d.sessions.filter((s) => s.status === 'completed');
    const left = held.filter((s) => s.summary?.status !== 'approved').length;
    return left ? { text: `${fa(left)} خلاصه‌ی ناتمام`, todo: true } : count(held.length, 'جلسه‌ی برگزارشده');
  }
  if (key === 'notes') return count(d.notes.length, 'یادداشت');
  if (key === 'goals') return count(d.goals.filter((g) => g.status === 'active').length, 'هدف فعال');
  if (key === 'homework') {
    const waiting = d.homework.filter((h) => h.status === 'submitted').length;
    return waiting ? { text: `${fa(waiting)} منتظر بازبینی`, todo: true } : count(d.homework.filter((h) => ['assigned', 'in_progress'].includes(h.status)).length, 'تمرین باز');
  }
  if (key === 'progress') return count(d.progress.length, 'ثبت');
  if (key === 'memory') return count(d.memory.length, 'مورد');
  if (key === 'messages') return { text: 'گفتگو با مراجع' };
  return { text: '' };
}

/** Index of the patient's file, joined to the open sheet. On a phone it folds into one line naming the open section. */
function CaseIndex({ d, current, onSelect }: { d: CaseData; current: string; onSelect: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <nav className={'case-index' + (open ? ' open' : '')} aria-label="بخش‌های پرونده">
      <button type="button" className="case-now" aria-expanded={open} aria-controls="case-sections" onClick={() => setOpen(!open)}>
        <b>{SECTIONS.find((s) => s.key === current)?.label}</b><span>{open ? 'بستن فهرست' : 'بخش‌های دیگر پرونده'}</span>
      </button>
      <ul id="case-sections">
        {SECTIONS.map((s) => {
          const fact = sectionFact(s.key, d);
          return (
            <li key={s.key}>
              <button type="button" aria-current={s.key === current ? 'true' : undefined} onClick={() => { onSelect(s.key); setOpen(false); }}>
                <b>{s.label}</b>{fact.text && <span className={fact.todo ? 'todo' : ''}>{fact.text}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function CaseView({ caseId, back }: { caseId: string; back: () => void }) {
  const [d, setD] = useState<CaseData | null>(null);
  const [section, setSection] = useState('sessions');
  const [error, setError] = useState('');
  const load = useCallback(() => request<CaseData>('GET', `/cases/${caseId}`).then(setD), [caseId]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try { await fn(); await load(); } catch (e) { setError((e as Error).message); }
  };
  if (!d) return error ? <p className="error">{error}</p> : null;
  const writable = d.careStatus === 'active';
  return (
    <section className="span2">
      <div className="row between">
        <h2>{name(d.patient?.firstName, d.patient?.lastName)}</h2>
        <button className="link" onClick={back}>بازگشت به فهرست</button>
      </div>
      {background(d.patient) && <p className="muted small">{background(d.patient)}</p>}
      {!writable && <p className="card soft">رابطه‌ی درمانی فعال نیست؛ پرونده فقط‌خواندنی است.</p>}
      <div className="case-file">
      <CaseIndex d={d} current={section} onSelect={setSection} />
      <div className="case-sheet">
      {error && <p className="error" role="alert">{error}</p>}
      {section === 'sessions' && d.sessions.map((s) => <SessionSummary key={s.id + ':' + (s.summary?.version ?? 0)} caseId={caseId} s={s} run={run} writable={writable} />)}
      {section === 'notes' && <Notes d={d} run={run} writable={writable} />}
      {section === 'goals' && <Goals d={d} run={run} writable={writable} />}
      {section === 'homework' && <HomeworkAdmin d={d} run={run} writable={writable} />}
      {section === 'progress' && <><ProgressAdmin d={d} run={run} writable={writable} /><ProgressAnalysis caseId={caseId} writable={writable} /></>}
      {section === 'memory' && <MemoryAdmin d={d} run={run} writable={writable} />}
      {section === 'messages' && <TherapistMessages caseId={caseId} writable={writable} />}
      </div>
      </div>
    </section>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

function SessionSummary({ caseId, s, run, writable }: { caseId: string; s: CaseData['sessions'][number]; run: Run; writable: boolean }) {
  const sm = s.summary;
  const [f, setF] = useState({ themes: sm?.content?.themes ?? '', interventions: sm?.content?.interventions ?? '', plan: sm?.content?.plan ?? '', patientNote: sm?.patientNote ?? '' });
  const [share, setShare] = useState(true);
  const [open, setOpen] = useState(false);
  const locked = !writable || sm?.status === 'approved';
  const save = () => run(() => request('PUT', `/cases/${caseId}/sessions/${s.id}/summary`,
    { content: { themes: f.themes, interventions: f.interventions, plan: f.plan }, patientNote: f.patientNote.trim() || null }));
  const act = (a: string, body?: unknown) => run(() => request('POST', `/cases/${caseId}/summaries/${sm!.id}/${a}`, body));
  return (
    <article className="card">
      <div className="row between">
        <strong>{fmtDateTime(s.start)}</strong>
        <span className="small muted">{apptStatusLabel[s.status]}{sm ? ` · خلاصه: ${summaryStatusLabel[sm.status]} (نسخه ${fa(sm.version)})` : ''}</span>
      </div>
      {s.status !== 'completed' ? <p className="small muted">خلاصه بعد از برگزاری جلسه نوشته می‌شود.</p> : (
        <>
          <button className="link" onClick={() => setOpen(!open)}>{open ? 'بستن' : sm ? 'مشاهده خلاصه' : 'نوشتن خلاصه'}</button>
          {open && (
            <div>
              {([['themes', 'موضوعات اصلی'], ['interventions', 'مداخلات'], ['plan', 'برنامه جلسه بعد']] as const).map(([k, label]) => (
                <div key={k}><label htmlFor={k + s.id}>{label}</label>
                  <textarea id={k + s.id} rows={3} value={f[k]} disabled={locked} onChange={(e) => setF({ ...f, [k]: e.target.value })} maxLength={4000} /></div>
              ))}
              <label htmlFor={"pn" + s.id}>نکته برای مراجع (در حافظه‌ی درمان مراجع نمایش داده می‌شود، فقط اگر اجازه دهید)</label>
              <textarea id={"pn" + s.id} rows={2} value={f.patientNote} disabled={locked} onChange={(e) => setF({ ...f, patientNote: e.target.value })} maxLength={4000} />
              {!locked && (
                <div className="row">
                  <button className="secondary" onClick={save}>ذخیره پیش‌نویس</button>
                  {sm?.status === 'draft' && <button className="secondary" onClick={() => act('submit')}>آماده‌ی بازبینی</button>}
                  {sm?.status === 'under_review' && (
                    <>
                      <label className="consent"><input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} /><span>نکته با مراجع به اشتراک گذاشته شود</span></label>
                      <button className="primary" onClick={() => act('approve', { shareWithPatient: share })}>تأیید نهایی</button>
                      <button className="link" onClick={() => act('reject')}>رد</button>
                    </>
                  )}
                </div>
              )}
              {sm?.status === 'approved' && <p className="small muted">خلاصه‌ی تأییدشده قابل تغییر نیست.</p>}
            </div>
          )}
          <SessionAi caseId={caseId} appointmentId={s.id} writable={writable} onChanged={() => run(async () => {})} />
        </>
      )}
    </article>
  );
}

/** Earlier versions of a note (append-only). Loaded on request, because every look is audited. */
function NoteHistory({ caseId, noteId }: { caseId: string; noteId: string }) {
  const [list, setList] = useState<{ version: number; createdAt: string; body: string }[] | null>(null);
  const [error, setError] = useState('');
  if (!list) return <>
    <button className="link" onClick={() => request<{ version: number; createdAt: string; body: string }[]>('GET', `/cases/${caseId}/notes/${noteId}/versions`).then(setList).catch((e) => setError(e.message))}>نسخه‌های قبلی</button>
    {error && <span className="error small" role="alert">{error}</span>}
  </>;
  return (
    <div className="card soft">
      <div className="row between"><strong>نسخه‌های قبلی</strong><button className="link" onClick={() => setList(null)}>بستن</button></div>
      {list.slice(1).map((v) => <div key={v.version}><p className="small muted">نسخه {fa(v.version)} · {fmtDateTime(v.createdAt)}</p><p className="pre">{v.body}</p></div>)}
    </div>
  );
}

function Notes({ d, run, writable }: { d: CaseData; run: Run; writable: boolean }) {
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; body: string; version: number } | null>(null);
  return (
    <>
      <p className="p-privacy"><Icon name="lock" size={15} />یادداشت بالینی فقط برای شما قابل مشاهده است و رمزنگاری‌شده ذخیره می‌شود. هر ویرایش نسخه‌ی جدید می‌سازد.</p>
      {writable && (
        <form className="card" onSubmit={(e: FormEvent) => { e.preventDefault(); run(() => request('POST', `/cases/${d.id}/notes`, { body: draft })).then(() => setDraft('')); }}>
          <textarea rows={4} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="یادداشت جدید" required maxLength={20000} />
          <button className="primary">ثبت یادداشت</button>
        </form>
      )}
      {d.notes.map((n) => (
        <article key={n.id} className="card">
          <p className="small muted">{fmtDateTime(n.updatedAt)} · نسخه {fa(n.version)}</p>
          {editing?.id === n.id ? (
            <>
              <textarea rows={5} value={editing.body} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
              <div className="row">
                <button className="primary" onClick={() => run(() => request('PUT', `/cases/${d.id}/notes/${n.id}`, { body: editing.body, expectedVersion: editing.version })).then(() => setEditing(null))}>ذخیره نسخه جدید</button>
                <button className="link" onClick={() => setEditing(null)}>انصراف</button>
              </div>
            </>
          ) : (
            <>
              <p className="pre">{n.body}</p>
              {writable && <button className="link" onClick={() => setEditing({ id: n.id, body: n.body, version: n.version })}>ویرایش</button>}
              {n.version > 1 && <NoteHistory key={n.version} caseId={d.id} noteId={n.id} />}
            </>
          )}
        </article>
      ))}
    </>
  );
}

function Goals({ d, run, writable }: { d: CaseData; run: Run; writable: boolean }) {
  const [f, setF] = useState({ horizon: 'short', title: '', visibleToPatient: true });
  const put = (id: string, body: unknown) => run(() => request('PUT', `/cases/${d.id}/goals/${id}`, body));
  return (
    <>
      {writable && (
        <form className="card row" onSubmit={(e) => { e.preventDefault(); run(() => request('POST', `/cases/${d.id}/goals`, f)).then(() => setF({ ...f, title: '' })); }}>
          <select value={f.horizon} onChange={(e) => setF({ ...f, horizon: e.target.value })} aria-label="بازه">
            {Object.entries(horizonLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="هدف جدید" required maxLength={500} />
          <label className="consent"><input type="checkbox" checked={f.visibleToPatient} onChange={(e) => setF({ ...f, visibleToPatient: e.target.checked })} /><span>نمایش به مراجع</span></label>
          <button className="primary">افزودن</button>
        </form>
      )}
      {d.goals.map((g) => (
        <div key={g.id} className="card row between">
          <span>{g.title} <span className="small muted">({horizonLabel[g.horizon]}{g.visibleToPatient ? '' : ' · فقط درمانگر'})</span></span>
          {writable ? (
            <span className="row">
              <select value={g.status} onChange={(e) => put(g.id, { status: e.target.value })} aria-label="وضعیت">
                {Object.entries(goalStatusLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <button className="link" onClick={() => put(g.id, { visibleToPatient: !g.visibleToPatient })}>{g.visibleToPatient ? 'پنهان از مراجع' : 'نمایش به مراجع'}</button>
            </span>
          ) : <span className="badge">{goalStatusLabel[g.status]}</span>}
        </div>
      ))}
    </>
  );
}

const MAX_OPTIONS = 20; // same limit as the API

/** One field per checklist option. Enter moves to the next option; pasting several lines fills several options. */
function ChecklistEditor({ items, onChange }: { items: string[]; onChange: (items: string[]) => void }) {
  const full = items.length >= MAX_OPTIONS;
  const add = () => { if (!full) onChange([...items, '']); };
  return (
    <fieldset className="options">
      <legend>گزینه‌های چک‌لیست</legend>
      <p className="small muted">مراجع هر گزینه را بعد از انجام تیک می‌زند.</p>
      {items.map((item, i) => (
        <div key={i} className="option">
          <Icon name="square" size={20} />
          <input value={item} aria-label={`گزینه ${fa(i + 1)}`} placeholder={i === 0 ? 'مثلاً: ۵ دقیقه تنفس شکمی' : `گزینه ${fa(i + 1)}`}
            autoFocus={i > 0} required={i === 0 && items.every((x) => !x.trim())} maxLength={300}
            onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              const next = e.currentTarget.closest('.option')?.nextElementSibling?.querySelector<HTMLInputElement>('.option > input');
              if (next) next.focus(); else if (item.trim()) add();
            }}
            onPaste={(e) => {
              const lines = e.clipboardData.getData('text').split(/\r?\n/).map((x) => x.trim().slice(0, 300)).filter(Boolean);
              if (lines.length < 2) return;
              e.preventDefault();
              onChange([...items.slice(0, i), ...(item.trim() ? [item] : []), ...lines, ...items.slice(i + 1)].slice(0, MAX_OPTIONS));
            }} />
          {items.length > 1 && (
            <button type="button" className="link" aria-label={`حذف گزینه ${fa(i + 1)}`} onClick={() => onChange(items.filter((_, j) => j !== i))}><Icon name="x" size={20} /></button>
          )}
        </div>
      ))}
      <button type="button" className="secondary" onClick={add} disabled={full}><span className="with-icon"><Icon name="plus" size={20} />افزودن گزینه</span></button>
      {full && <p className="small muted">حداکثر {fa(MAX_OPTIONS)} گزینه می‌شود اضافه کرد.</p>}
    </fieldset>
  );
}

/** Adds a voice explanation to homework that is already assigned. */
function HomeworkVoice({ path, initial, onSent }: { path: string; initial?: Blob; onSent: () => Promise<unknown> }) {
  const [voice, setVoice] = useState<Blob | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initial ? 'تمرین ثبت شد، ولی توضیح صوتی ارسال نشد. دوباره بفرستید.' : '');
  async function send() {
    if (!voice) return;
    setBusy(true); setError('');
    try { await uploadVoice(path, voice); setVoice(null); await onSent(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="hw-voice">
      <VoiceRecorder value={voice} onChange={setVoice} disabled={busy} />
      {voice && <button type="button" className="primary" disabled={busy} onClick={send}>{busy ? 'در حال ارسال…' : 'ارسال توضیح صوتی'}</button>}
      {error && <p className="error small" role="alert">{error}</p>}
    </div>
  );
}

function HomeworkAdmin({ d, run, writable }: { d: CaseData; run: Run; writable: boolean }) {
  const [f, setF] = useState({ kind: 'text' as 'text' | 'checklist', title: '', instructions: '', items: [''], due: '', dueTime: '23:59' });
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [voice, setVoice] = useState<Blob | null>(null);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Recordings whose upload failed after the homework itself was saved: offered again on its card. */
  const [unsent, setUnsent] = useState<Record<string, Blob>>({});
  async function send() {
    const { id } = await request<{ id: string }>('POST', `/cases/${d.id}/homework`, {
      kind: f.kind, title: f.title, instructions: f.instructions.trim() || null,
      checklist: f.kind === 'checklist' ? f.items.map((s) => s.trim()).filter(Boolean) : [],
      dueAt: f.due ? new Date(`${f.due}T${f.dueTime || '23:59'}:00+03:30`).toISOString() : null, // clinic time
    });
    if (voice) {
      try { await uploadVoice(`/cases/${d.id}/homework/${id}/files`, voice); } catch { setUnsent((u) => ({ ...u, [id]: voice })); }
    }
    setF({ ...f, title: '', instructions: '', items: [''] });
    setVoice(null);
  }
  function assign(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    run(send).finally(() => setBusy(false));
  }
  return (
    <>
      {writable && (
        <form className="card hw-form" onSubmit={assign}>
          <div className="segmented">
            <button type="button" className={f.kind === 'text' ? 'on' : ''} onClick={() => setF({ ...f, kind: 'text' })}>متنی</button>
            <button type="button" className={f.kind === 'checklist' ? 'on' : ''} onClick={() => setF({ ...f, kind: 'checklist' })}>چک‌لیست</button>
          </div>
          <input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="عنوان تمرین" required maxLength={300} />
          <textarea rows={2} value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} placeholder="توضیحات" maxLength={4000} />
          {f.kind === 'checklist' && <ChecklistEditor items={f.items} onChange={(items) => setF({ ...f, items })} />}
          <div className="hw-extras">
            <div role="group" aria-labelledby="hwvoice">
              <span id="hwvoice" className="hw-label">توضیح صوتی (اختیاری)</span>
              <VoiceRecorder value={voice} onChange={setVoice} disabled={busy} onActive={setRecording} />
            </div>
            <div>
              <label htmlFor="hwdue" className="hw-label">مهلت (اختیاری)</label>
              <div className="date-time">
                <DatePicker id="hwdue" label="مهلت تمرین" placeholder="بدون مهلت" clearable min={today()} value={f.due} onChange={(due) => setF({ ...f, due })} />
                {f.due && <input type="time" aria-label="ساعت مهلت" value={f.dueTime} onChange={(e) => setF({ ...f, dueTime: e.target.value })} />}
              </div>
            </div>
          </div>
          <button className="primary" disabled={busy || recording}>{busy ? 'در حال ارسال…' : 'ارسال تمرین'}</button>
        </form>
      )}
      {d.homework.map((h) => (
        <article key={h.id} className="card hw-card">
          <div className="row between"><strong>{h.title}</strong><span className="badge">{homeworkStatusLabel[h.status]}{h.lateSubmission ? ' · با تأخیر' : ''}</span></div>
          {h.dueAt && <p className="small muted">مهلت: {fmtDateTime(h.dueAt)}</p>}
          {h.instructions && <p className="pre">{h.instructions}</p>}
          <VoiceNotes items={h.attachments} />
          {h.kind === 'checklist' && <ul className="checklist small">{h.checklist.map((c, i) => (
            <li key={i} className={h.progress[i] ? 'done' : ''}><Icon name={h.progress[i] ? 'checkSquare' : 'square'} size={18} />{c}<span className="visually-hidden">{h.progress[i] ? ' (انجام شد)' : ' (انجام نشده)'}</span></li>
          ))}</ul>}
          {h.response && <p className="pre card soft">{h.response}</p>}
          {h.feedback && <p className="small muted">بازخورد شما: {h.feedback}</p>}
          <AttachmentList items={h.attachments?.filter((a) => !isVoice(a))} />
          {writable && h.status === 'submitted' && (
            <div className="row hw-review">
              <input value={feedback[h.id] ?? ''} onChange={(e) => setFeedback({ ...feedback, [h.id]: e.target.value })} placeholder="بازخورد (اختیاری)" maxLength={4000} />
              <button className="secondary" onClick={() => run(() => request('POST', `/cases/${d.id}/homework/${h.id}/review`, { feedback: feedback[h.id]?.trim() || null }))}>بازبینی شد</button>
            </div>
          )}
          {writable && (
            <div className="hw-tools">
              <HomeworkVoice path={`/cases/${d.id}/homework/${h.id}/files`} initial={unsent[h.id]} onSent={() => run(async () => {})} />
              {h.status !== 'cancelled' && (
                <AttachButton path={`/cases/${d.id}/homework/${h.id}/files`} label="افزودن فایل راهنما" onDone={() => run(async () => {})} onError={(m) => alert(m)} />
              )}
              {['assigned', 'in_progress'].includes(h.status) &&
                <button type="button" className="secondary" onClick={() => confirm('تمرین لغو شود؟') && run(() => request('POST', `/cases/${d.id}/homework/${h.id}/cancel`))}><span className="with-icon"><Icon name="x" size={18} />لغو تمرین</span></button>}
            </div>
          )}
        </article>
      ))}
    </>
  );
}

function ProgressAdmin({ d, run, writable }: { d: CaseData; run: Run; writable: boolean }) {
  const [measure, setMeasure] = useState('mood');
  const [score, setScore] = useState(5);
  return (
    <div className="card">
      <div className="chips scroll">
        {Object.entries(measureLabel).map(([k, v]) => <button key={k} className={'chip' + (measure === k ? ' on' : '')} aria-pressed={measure === k} onClick={() => setMeasure(k)}>{v}</button>)}
      </div>
      <ProgressChart points={d.progress} measure={measure} />
      {writable && (
        <div className="row">
          <label htmlFor="ts">ثبت درمانگر: {new Intl.NumberFormat('fa-IR').format(score)}</label>
          <input id="ts" type="range" min={0} max={10} value={score} onChange={(e) => setScore(Number(e.target.value))} />
          <button className="secondary" onClick={() => run(() => request('POST', `/cases/${d.id}/progress`, { measure, score }))}>ثبت</button>
        </div>
      )}
    </div>
  );
}

function MemoryAdmin({ d, run, writable }: { d: CaseData; run: Run; writable: boolean }) {
  if (d.memory.length === 0) return <p className="muted">حافظه‌ی درمان فقط از خلاصه‌های تأییدشده ساخته می‌شود.</p>;
  return (
    <>
      {d.memory.map((m) => (
        <article key={m.id} className="card">
          <p className="small muted">{fmtDay(m.sessionStart)} · {m.kind === 'clinical_summary' ? 'خلاصه بالینی (فقط درمانگر)' : m.visibleToPatient ? 'نکته‌ی مراجع · قابل مشاهده برای مراجع' : 'نکته‌ی مراجع · پنهان'}</p>
          {m.kind === 'clinical_summary' ? (() => {
            const c = m.content as { themes: string; interventions: string; plan: string };
            return <><p className="pre"><strong>موضوعات: </strong>{c.themes}</p><p className="pre"><strong>مداخلات: </strong>{c.interventions}</p><p className="pre"><strong>برنامه: </strong>{c.plan}</p></>;
          })() : <p className="pre">{String(m.content)}</p>}
          {writable && m.kind === 'session_takeaway' &&
            <button className="link" onClick={() => run(() => request('PUT', `/cases/${d.id}/memory/${m.id}`, { visibleToPatient: !m.visibleToPatient }))}>
              {m.visibleToPatient ? 'پنهان کردن از مراجع' : 'نمایش به مراجع'}</button>}
        </article>
      ))}
    </>
  );
}

function TherapistMessages({ caseId, writable }: { caseId: string; writable: boolean }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => request<Message[]>('GET', `/cases/${caseId}/messages`).then(setMessages), [caseId]);
  useEffect(() => {
    load().catch((e) => setError(e.message));
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load().catch(() => {}); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);
  async function send(e: FormEvent) {
    e.preventDefault(); setError('');
    try { await request('POST', `/cases/${caseId}/messages`, { body: draft }); setDraft(''); await load(); } catch (err) { setError((err as Error).message); }
  }
  return (
    <div className="card messages">
      <Thread messages={messages} me="therapist" />
      {writable && (
        <form onSubmit={send} className="composer">
          <textarea rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={4000} aria-label="متن پیام" required />
          <div className="col">
            <button className="primary">ارسال</button>
            <AttachButton path={`/cases/${caseId}/messages/files`} caption={draft} label="پیوست" onDone={async () => { setDraft(''); await load(); }} onError={setError} />
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
