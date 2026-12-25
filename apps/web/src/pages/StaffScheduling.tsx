import { DataTable } from '../components/DataTable';
import { PatientFormsViewer } from './PreSessionForms';
import { ReceivePayment, remainingRials, toman } from './CashDesk';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { canEnterVoice } from './PatientCare';
import { WeekGrid } from '../components/WeekGrid';
import { SlotPicker } from '../components/SlotPicker';
import { WaitlistForm } from '../components/WaitlistForm';
import { DatePicker } from '../components/DatePicker';
import { midnight, today } from '../lib/jalali';
import { request, type ApiError } from '../lib/api';
import {
  apptStatusLabel, dayKey, fmtDay, fmtTime, fmtToman, modeLabel, paymentLabel, supportAreaLabel, weekdayLabel, weekdayOrder,
  type Appointment, type Slot, type Therapist,
} from '../lib/format';

const DAY = 86_400_000;

/** Week schedule. Therapist: own appointments. Desk (reception/manager): whole clinic. L2 data only. */
export function ScheduleView({ desk, joinVoice }: { desk: boolean; joinVoice?: (appointmentId: string) => void }) {
  const [weekStart, setWeekStart] = useState(() => Date.parse(midnight(today())));
  const [items, setItems] = useState<Appointment[]>([]);
  const [view, setView] = useState<'list' | 'grid'>('list');
  const [therapist, setTherapist] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [moving, setMoving] = useState<Appointment | null>(null);
  const [paying, setPaying] = useState<Appointment | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const from = new Date(weekStart).toISOString(), to = new Date(weekStart + 7 * DAY).toISOString();
    setItems(await request<Appointment[]>('GET', `/schedule?from=${from}&to=${to}`));
  }, [weekStart]);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);

  async function act(id: string, path: string) {
    setError('');
    try { await request('POST', `/appointments/${id}/${path}`, path === 'cancel' ? { reason: 'clinic' } : undefined); await load(); }
    catch (e) { setError((e as Error).message); }
  }

  // Desk only: the old appointment is cancelled as "rescheduled" and a settled payment moves along.
  async function move(slot: Slot) {
    if (!moving) return;
    setError('');
    try { await request('POST', `/appointments/${moving.id}/reschedule`, { start: slot.start, mode: slot.mode }, { idempotent: true }); setMoving(null); setSelected(null); await load(); }
    catch (e) { setError((e as Error).message); }
  }

  const therapists = [...new Map(items.map((a) => [a.therapistMembershipId, a.therapistName ?? 'درمانگر'])).entries()];
  const shown = therapist ? items.filter((a) => a.therapistMembershipId === therapist) : items;
  const byDay = new Map<string, Appointment[]>();
  for (const a of shown) byDay.set(dayKey(a.start), [...(byDay.get(dayKey(a.start)) ?? []), a]);
  const now = Date.now();
  const nameOf = (a: Appointment) => [a.patientFirstName, a.patientLastName].filter(Boolean).join(' ') || 'مراجع';
  const status = (a: Appointment) => <><span className="badge">{apptStatusLabel[a.status]}</span> {paymentLabel[a.paymentStatus] && <span className="small muted">{paymentLabel[a.paymentStatus]}</span>}
    {desk && remainingRials(a) > 0 && <span className="small muted"> مانده {toman(remainingRials(a))}</span>}</>;
  const actions = (a: Appointment) => {
    const started = new Date(a.start).getTime() <= now;
    return <>
      {joinVoice && canEnterVoice(a) && <button className="primary" onClick={() => joinVoice(a.id)}>ورود به جلسه‌ی آنلاین</button>}
      {desk && remainingRials(a) > 0 && <button className="link" onClick={() => { setPaying(a); setMoving(null); setError(''); }}>دریافت وجه</button>}
      {desk && a.status === 'confirmed' && <button className="link" onClick={() => act(a.id, 'check-in')}>پذیرش</button>}
      {['confirmed', 'checked_in'].includes(a.status) && started && <button className="link" onClick={() => act(a.id, 'start')}>شروع جلسه</button>}
      {['checked_in', 'in_progress'].includes(a.status) && <button className="link" onClick={() => act(a.id, 'complete')}>برگزار شد</button>}
      {a.status === 'confirmed' && started && <button className="link" onClick={() => act(a.id, 'no-show')}>عدم حضور</button>}
      {['pending_confirmation', 'confirmed'].includes(a.status) && !started && <>
        {desk && <button className="link" onClick={() => { setMoving(a); setPaying(null); setError(''); }}>تغییر زمان</button>}
        <button className="link" onClick={() => confirm('نوبت لغو شود؟') && act(a.id, 'cancel')}>لغو</button>
      </>}
    </>;
  };
  const picked = shown.find((a) => a.id === selected);

  return (
    <section className="card span2">
      <div className="row between">
        <h3>برنامه هفته</h3>
        <div className="row">
          {desk && therapists.length > 1 && (
            <select aria-label="درمانگر" value={therapist} onChange={(e) => setTherapist(e.target.value)}>
              <option value="">همه‌ی درمانگران</option>
              {therapists.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
            </select>
          )}
          <div className="segmented" role="group" aria-label="نوع نمایش">
            {([['list', 'فهرست'], ['grid', 'تقویم']] as const).map(([k, l]) => <button key={k} className={view === k ? 'on' : ''} aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}
          </div>
          <button className="link" onClick={() => setWeekStart(weekStart - 7 * DAY)}>هفته قبل</button>
          <DatePicker label="شروع هفته" value={dayKey(new Date(weekStart).toISOString())} onChange={(d) => setWeekStart(Date.parse(midnight(d)))} />
          <button className="link" onClick={() => setWeekStart(weekStart + 7 * DAY)}>هفته بعد</button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {paying && <ReceivePayment key={paying.id} appointment={paying} name={nameOf(paying)} onCancel={() => setPaying(null)} onDone={() => { setPaying(null); load().catch((e) => setError(e.message)); }} />}
      {moving && (
        <div className="card soft">
          <h4>زمان تازه برای {nameOf(moving)} (اکنون: {fmtDay(moving.start)} ساعت {fmtTime(moving.start)})</h4>
          <SlotPicker therapistId={moving.therapistMembershipId} modes={moving.mode === 'online' ? ['online', 'in_person'] : ['in_person', 'online']} onPick={move} />
          <button className="link" onClick={() => setMoving(null)}>انصراف</button>
        </div>
      )}
      {view === 'grid' ? (
        <>
          <WeekGrid from={weekStart} items={shown} desk={desk} selected={selected} onSelect={(id) => setSelected(id === selected ? null : id)} />
          {picked && (
            <div className="week-detail">
              <p><strong>{nameOf(picked)}</strong> · {fmtDay(picked.start)} ساعت {fmtTime(picked.start)}{desk && <> · {picked.therapistName}</>} · {modeLabel[picked.mode]} {status(picked)}</p>
              <div className="row">{actions(picked)}</div>
            </div>
          )}
        </>
      ) : (
        <>
          {shown.length === 0 && <p className="muted">در این هفته نوبتی ثبت نشده است.</p>}
          {[...byDay.entries()].map(([k, list]) => (
            <div key={k}>
              <h4>{fmtDay(list[0]!.start)}</h4>
              <DataTable className="agenda">
                <tbody>
                  {list.map((a) => (
                    <tr key={a.id} className={a.status === 'cancelled' ? 'muted' : ''}>
                      <td>{fmtTime(a.start)}</td>
                      <td>{nameOf(a)}</td>
                      {desk && <td>{a.therapistName}</td>}
                      <td>{modeLabel[a.mode]}{a.type === 'initial_consultation' ? ' · جلسه اول' : ''}</td>
                      <td>{status(a)}</td>
                      <td className="actions">{actions(a)}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

interface CareRow { id: string; status: string; patientFirstName: string | null; patientLastName: string | null; supportAreas: string[] | null; preferredMode: string | null }

export function CareRequests() {
  const [rows, setRows] = useState<CareRow[]>([]);
  const [error, setError] = useState('');
  const load = useCallback(() => request<CareRow[]>('GET', '/care-relationships').then(setRows), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  async function act(id: string, a: 'accept' | 'decline') {
    setError('');
    try { await request('POST', `/care-relationships/${id}/${a}`); await load(); } catch (e) { setError((e as Error).message); }
  }
  const pending = rows.filter((r) => r.status === 'pending');
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="card">
      <h3>درخواست‌های درمان</h3>
      {pending.length === 0 && <p className="muted">درخواست جدیدی ندارید.</p>}
      {pending.map((r) => (
        <div key={r.id} className="card soft">
          <p><strong>{[r.patientFirstName, r.patientLastName].filter(Boolean).join(' ') || 'مراجع جدید'}</strong></p>
          <p className="small">{(r.supportAreas ?? []).map((a) => supportAreaLabel[a]).join('، ')}{r.preferredMode ? ` · ${r.preferredMode === 'any' ? 'حضوری یا آنلاین' : modeLabel[r.preferredMode]}` : ''}</p>
          <div className="row">
            <button className="primary" onClick={() => act(r.id, 'accept')}>پذیرش</button>
            <button className="link" onClick={() => act(r.id, 'decline')}>رد</button>
            <button className="link" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
              {open === r.id ? 'بستن فرم‌ها' : 'فرم‌های پیش از جلسه'}
            </button>
          </div>
          {open === r.id && <PatientFormsViewer careId={r.id} />}
        </div>
      ))}
      <p className="muted small">مراجعان فعال: {rows.filter((r) => r.status === 'active').length.toLocaleString('fa-IR')}</p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

interface Rule { weekday: number; start: string; end: string; mode: string }

export function AvailabilityEditor({ path }: { path: string }) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { request<{ rules: Rule[] }>('GET', path).then((r) => setRules(r.rules)).catch((e) => setError(e.message)); }, [path]);

  const update = (i: number, patch: Partial<Rule>) => setRules(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  async function save() {
    setMsg(''); setError('');
    try { await request('PUT', path, { rules }); setMsg('ساعات کاری ذخیره شد.'); } catch (e) { setError((e as Error).message); }
  }
  return (
    <section className="card span2">
      <h3>ساعات کاری هفتگی</h3>
      {rules.length === 0 && <p className="muted">هنوز ساعتی ثبت نشده؛ تا وقتی ساعت کاری ندارید، برای مراجعان نوبتی نمایش داده نمی‌شود.</p>}
      {rules.map((r, i) => (
        <div key={i} className="row rule">
          <select value={r.weekday} onChange={(e) => update(i, { weekday: Number(e.target.value) })} aria-label="روز">
            {weekdayOrder.map((d) => <option key={d} value={d}>{weekdayLabel[d]}</option>)}
          </select>
          <input type="time" value={r.start} onChange={(e) => update(i, { start: e.target.value })} aria-label="از" />
          <input type="time" value={r.end} onChange={(e) => update(i, { end: e.target.value })} aria-label="تا" />
          <select value={r.mode} onChange={(e) => update(i, { mode: e.target.value })} aria-label="نوع">
            <option value="in_person">حضوری</option><option value="online">آنلاین</option>
          </select>
          <button className="link" onClick={() => setRules(rules.filter((_, j) => j !== i))}>حذف</button>
        </div>
      ))}
      <div className="row">
        <button className="secondary" onClick={() => setRules([...rules, { weekday: 6, start: '09:00', end: '13:00', mode: 'in_person' }])}>افزودن بازه</button>
        <button className="primary" onClick={save}>ذخیره</button>
      </div>
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

export function TherapistProfileForm() {
  const [f, setF] = useState<{ displayName: string; title: string; bio: string; supportAreas: string[]; sessionModes: string[] } | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    request<Therapist>('GET', '/therapist/profile').then((p) => setF({
      displayName: p.displayName ?? '', title: p.title ?? '', bio: p.bio ?? '', supportAreas: p.supportAreas, sessionModes: p.sessionModes,
    })).catch((e) => setError(e.message));
  }, []);
  if (!f) return null;
  const toggle = (key: 'supportAreas' | 'sessionModes', v: string) =>
    setF({ ...f, [key]: f[key].includes(v) ? f[key].filter((x) => x !== v) : [...f[key], v] });
  async function save(e: FormEvent) {
    e.preventDefault(); setMsg(''); setError('');
    try {
      await request('PUT', '/therapist/profile', { ...f!, title: f!.title || null, bio: f!.bio || null });
      setMsg('پروفایل ذخیره شد. نمایش شما به مراجعان را مدیر کلینیک فعال می‌کند.');
    } catch (err) { setError((err as Error).message); }
  }
  return (
    <form className="card span2" onSubmit={save}>
      <h3>پروفایل عمومی</h3>
      <label htmlFor="dn">نام نمایشی</label>
      <input id="dn" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} required minLength={2} />
      <label htmlFor="tt">عنوان</label>
      <input id="tt" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="مثلاً روان‌شناس بالینی" />
      <label htmlFor="bio">معرفی کوتاه</label>
      <textarea id="bio" rows={4} value={f.bio} onChange={(e) => setF({ ...f, bio: e.target.value })} maxLength={1500} />
      <p>زمینه‌های کاری</p>
      <div className="chips wrap">
        {Object.entries(supportAreaLabel).map(([k, v]) => (
          <button type="button" key={k} className={'chip' + (f.supportAreas.includes(k) ? ' on' : '')} aria-pressed={f.supportAreas.includes(k)} onClick={() => toggle('supportAreas', k)}>{v}</button>
        ))}
      </div>
      <p>نوع جلسه</p>
      <div className="chips">
        {Object.entries(modeLabel).map(([k, v]) => (
          <button type="button" key={k} className={'chip' + (f.sessionModes.includes(k) ? ' on' : '')} aria-pressed={f.sessionModes.includes(k)} onClick={() => toggle('sessionModes', k)}>{v}</button>
        ))}
      </div>
      <button className="primary" disabled={f.sessionModes.length === 0}>ذخیره</button>
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

interface PatientHit { membershipId: string; firstName: string | null; lastName: string | null; phone: string; therapists: { membershipId: string; name: string | null }[] }

/** Reception: find or register a patient, then book a follow-up or the first session with a therapist. */
export function DeskBooking() {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<PatientHit[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [patient, setPatient] = useState<PatientHit | null>(null);
  const [therapists, setTherapists] = useState<Therapist[]>([]);
  const [therapist, setTherapist] = useState('');
  const [queueing, setQueueing] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { request<Therapist[]>('GET', '/therapists').then(setTherapists).catch((e) => setError(e.message)); }, []);

  const pick = (h: PatientHit) => { setPatient(h); setAdding(false); setTherapist(h.therapists[0]?.membershipId ?? ''); setMsg(''); };
  async function search(e: FormEvent) {
    e.preventDefault(); setError(''); setMsg(''); setPatient(null); setAdding(false);
    try { setHits(await request<PatientHit[]>('GET', `/desk/patients?q=${encodeURIComponent(q)}`)); } catch (err) { setError((err as Error).message); }
  }
  const known = !!patient?.therapists.some((t) => t.membershipId === therapist);
  async function book(s: Slot) {
    setError(''); setMsg('');
    try {
      await request('POST', '/desk/appointments', { patientMembershipId: patient!.membershipId, therapistMembershipId: therapist, start: s.start, mode: s.mode, firstSession: !known }, { idempotent: true });
      setMsg(known ? 'نوبت ثبت شد.' : 'نوبت جلسه‌ی اول ثبت شد و پس از پذیرش درمانگر قطعی می‌شود.'); setTherapist('');
    } catch (err) { setError((err as Error).message); }
  }
  const name = (h: PatientHit) => [h.firstName, h.lastName].filter(Boolean).join(' ') || 'بدون نام';
  const fresh = therapists.filter((t) => !patient?.therapists.some((p) => p.membershipId === t.membershipId));
  const others = fresh.filter((t) => t.acceptingNewPatients !== false);
  const full = fresh.filter((t) => t.acceptingNewPatients === false);
  const onlyQueue = full.some((t) => t.membershipId === therapist);
  const modes = therapists.find((t) => t.membershipId === therapist)?.sessionModes ?? ['in_person'];

  return (
    <section className="card span2">
      <h3>پذیرش و ثبت نوبت</h3>
      <form onSubmit={search} className="row search-row">
        <input aria-label="نام یا شماره موبایل مراجع" value={q} onChange={(e) => setQ(e.target.value)} placeholder="نام یا شماره موبایل" minLength={2} required />
        <button className="secondary">جست‌وجو</button>
        {!adding && <button type="button" className="link" onClick={() => { setAdding(true); setPatient(null); setMsg(''); setError(''); }}>مراجع جدید</button>}
      </form>
      {adding && <NewPatient phone={/^[\d۰-۹+]+$/.test(q.trim()) ? q.trim() : ''} onCancel={() => setAdding(false)} onDone={(h, created) => {
        pick(h); setMsg(created ? 'مراجع ثبت شد.' : 'این شماره از قبل در کلینیک ثبت شده است.');
      }} />}
      {!patient && !adding && hits?.length === 0 && <p className="muted">مراجعی پیدا نشد. می‌توانید او را با «مراجع جدید» ثبت کنید.</p>}
      {!patient && !adding && hits?.map((h) => (
        <button key={h.membershipId} className="list-button" onClick={() => pick(h)}>
          <span>{name(h)}</span><span dir="ltr" className="small">{h.phone}</span>
        </button>
      ))}
      {patient && (
        <>
          <p><strong>{name(patient)}</strong> <button className="link" onClick={() => setPatient(null)}>تغییر</button></p>
          <label htmlFor="desk-therapist">درمانگر</label>
          <select id="desk-therapist" value={therapist} onChange={(e) => { setTherapist(e.target.value); setQueueing(false); setMsg(''); }}>
            <option value="">انتخاب کنید</option>
            {patient.therapists.length > 0 && <optgroup label="درمانگران فعلی">{patient.therapists.map((t) => <option key={t.membershipId} value={t.membershipId}>{t.name ?? 'درمانگر'}</option>)}</optgroup>}
            {others.length > 0 && <optgroup label="جلسه‌ی اول با">{others.map((t) => <option key={t.membershipId} value={t.membershipId}>{t.displayName ?? 'درمانگر'}</option>)}</optgroup>}
            {full.length > 0 && <optgroup label="ظرفیت پر؛ فقط لیست انتظار">{full.map((t) => <option key={t.membershipId} value={t.membershipId}>{t.displayName ?? 'درمانگر'}</option>)}</optgroup>}
          </select>
          {therapist && !known && !onlyQueue && <p className="small muted">این جلسه‌ی اول با این درمانگر است و پس از پذیرش او قطعی می‌شود.</p>}
          {therapist && !onlyQueue && <SlotPicker key={therapist} therapistId={therapist} modes={modes} onPick={book} />}
          {therapist && (onlyQueue || queueing
            ? <WaitlistForm key={`q-${therapist}`} therapistId={therapist} modes={modes} patientId={patient.membershipId}
                onJoined={() => { setMsg(`${name(patient)} در لیست انتظار قرار گرفت.`); setTherapist(''); setQueueing(false); }} />
            : <button className="link" onClick={() => setQueueing(true)}>زمان مناسبی نیست؛ افزودن به لیست انتظار</button>)}
        </>
      )}
      {msg && <p className="ok" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function NewPatient({ phone: initial, onDone, onCancel }: { phone: string; onDone: (h: PatientHit, created: boolean) => void; onCancel: () => void }) {
  const [f, setF] = useState({ phone: initial, firstName: '', lastName: '' });
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setError('');
    try {
      const r = await request<{ membershipId: string; created: boolean }>('POST', '/desk/patients', f);
      const hit = (await request<PatientHit[]>('GET', `/desk/patients?q=${encodeURIComponent(f.phone)}`)).find((h) => h.membershipId === r.membershipId);
      if (hit) onDone(hit, r.created);
    } catch (err) {
      const x = err as ApiError;
      setError(x.code === 'CONFLICT' ? 'حساب این مراجع بسته یا معلق است. با مدیر کلینیک هماهنگ کنید.' : x.code === 'UNPROCESSABLE' ? 'نام و شماره‌ی موبایل را بررسی کنید.' : x.message);
    }
  }
  return (
    <form className="card soft" onSubmit={submit}>
      <h4>ثبت مراجع جدید</h4>
      <div className="form-cols">
        <label htmlFor="np-first">نام<input id="np-first" value={f.firstName} maxLength={80} required onChange={(e) => setF({ ...f, firstName: e.target.value })} /></label>
        <label htmlFor="np-last">نام خانوادگی<input id="np-last" value={f.lastName} maxLength={80} required onChange={(e) => setF({ ...f, lastName: e.target.value })} /></label>
        <label htmlFor="np-phone">موبایل خود مراجع<input id="np-phone" dir="ltr" inputMode="tel" value={f.phone} maxLength={20} required onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
      </div>
      <p className="small muted">مراجع بعداً با همین شماره وارد برنامه می‌شود، رضایت‌نامه‌ها را تأیید و اطلاعات پروفایلش را خودش کامل می‌کند. تا آن زمان پیامک یادآوری برایش فرستاده نمی‌شود.</p>
      <div className="row"><button className="primary">ثبت مراجع</button><button type="button" className="link" onClick={onCancel}>انصراف</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

export function TherapistsAdmin() {
  const [list, setList] = useState<Therapist[]>([]);
  const [error, setError] = useState('');
  const load = useCallback(() => request<Therapist[]>('GET', '/therapists').then(setList), []);
  useEffect(() => { load().catch((e) => setError(e.message)); }, [load]);
  async function save(t: Therapist, patch: Partial<Therapist>) {
    setError('');
    const n = { ...t, ...patch };
    try {
      await request('PUT', `/clinic/therapists/${t.membershipId}`, {
        isVisible: n.isVisible, acceptingNewPatients: n.acceptingNewPatients, sessionFeeRials: n.sessionFeeRials, sessionMinutes: n.sessionMinutes,
      });
      await load();
    } catch (e) { setError((e as Error).message); }
  }
  return (
    <section className="card span2">
      <h3>درمانگران</h3>
      <DataTable>
        <thead><tr><th>نام</th><th>نمایش به مراجع</th><th>پذیرش مراجع جدید</th><th>مدت جلسه (دقیقه)</th><th>هزینه (تومان)</th></tr></thead>
        <tbody>
          {list.map((t) => (
            <tr key={t.membershipId}>
              <td>{t.displayName ?? '—'}</td>
              <td><input type="checkbox" checked={!!t.isVisible} onChange={(e) => save(t, { isVisible: e.target.checked })} /></td>
              <td><input type="checkbox" checked={!!t.acceptingNewPatients} onChange={(e) => save(t, { acceptingNewPatients: e.target.checked })} /></td>
              <td><input type="number" min={20} max={180} defaultValue={t.sessionMinutes} onBlur={(e) => save(t, { sessionMinutes: Number(e.target.value) })} /></td>
              <td><input type="number" min={0} step={10000} defaultValue={t.sessionFeeRials / 10} onBlur={(e) => save(t, { sessionFeeRials: Number(e.target.value) * 10 })} />
                <span className="small muted"> {fmtToman(t.sessionFeeRials)}</span></td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

interface Settings {
  cancellationWindowHours: number; minBookingLeadMinutes: number; bookingHorizonDays: number; bufferMinutes: number;
  paymentMode: 'none' | 'before_confirmation'; paymentHoldMinutes: number; paymentsEnabled: boolean;
  paymentProvider: string; paymentNeedsMerchant: boolean; paymentMerchantSet: boolean;
}

export function ClinicSettingsForm() {
  const [s, setS] = useState<Settings | null>(null);
  const [merchant, setMerchant] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { request<Settings>('GET', '/clinic/settings').then(setS).catch((e) => setError(e.message)); }, []);
  if (!s) return null;
  const num = (k: keyof Settings) => (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: Number(e.target.value) });
  async function save(e: FormEvent) {
    e.preventDefault(); setMsg(''); setError('');
    try {
      const { paymentsEnabled, paymentProvider: _p, paymentNeedsMerchant: _n, paymentMerchantSet: _m, ...body } = s!;
      await request('PUT', '/clinic/settings', body);
      await request('PUT', '/clinic/payment-config', { isEnabled: paymentsEnabled, merchantId: merchant.trim() || undefined });
      if (merchant.trim()) { setS({ ...s!, paymentMerchantSet: true }); setMerchant(''); }
      setMsg('تنظیمات ذخیره شد.');
    } catch (err) { setError((err as Error).message); }
  }
  return (
    <form className="card span2" onSubmit={save}>
      <h3>تنظیمات نوبت‌دهی و پرداخت</h3>
      <div className="grid">
        <div><label>مهلت لغو بدون جریمه (ساعت)</label><input type="number" value={s.cancellationWindowHours} onChange={num('cancellationWindowHours')} /></div>
        <div><label>حداقل فاصله رزرو تا جلسه (دقیقه)</label><input type="number" value={s.minBookingLeadMinutes} onChange={num('minBookingLeadMinutes')} /></div>
        <div><label>بازه رزرو (روز آینده)</label><input type="number" value={s.bookingHorizonDays} onChange={num('bookingHorizonDays')} /></div>
        <div><label>فاصله بین جلسات (دقیقه)</label><input type="number" value={s.bufferMinutes} onChange={num('bufferMinutes')} /></div>
        <div>
          <label>پرداخت آنلاین</label>
          <select value={s.paymentMode} onChange={(e) => setS({ ...s, paymentMode: e.target.value as Settings['paymentMode'] })}>
            <option value="none">بدون پرداخت آنلاین (پرداخت در کلینیک)</option>
            <option value="before_confirmation">پرداخت پیش از قطعی‌شدن نوبت</option>
          </select>
        </div>
        <div><label>مهلت پرداخت (دقیقه)</label><input type="number" value={s.paymentHoldMinutes} onChange={num('paymentHoldMinutes')} /></div>
      </div>
      <label className="consent">
        <input type="checkbox" checked={s.paymentsEnabled} onChange={(e) => setS({ ...s, paymentsEnabled: e.target.checked })} />
        <span>اتصال به درگاه فعال باشد <span className="small muted">({s.paymentProvider === 'mock' ? 'درگاه آزمایشی؛ هیچ پولی جابه‌جا نمی‌شود' : 'زرین‌پال؛ مبلغ مستقیم به حساب کلینیک می‌رود'})</span></span>
      </label>
      {s.paymentNeedsMerchant && (
        <div>
          <label htmlFor="merchant">کد پذیرنده‌ی درگاه (Merchant ID)</label>
          <input id="merchant" dir="ltr" autoComplete="off" value={merchant} onChange={(e) => setMerchant(e.target.value)} maxLength={36} pattern="[0-9a-fA-F-]{36}"
            required={s.paymentsEnabled && !s.paymentMerchantSet} placeholder={s.paymentMerchantSet ? 'ثبت شده است؛ فقط برای تغییر وارد کنید' : 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'} />
          <p className="small muted">رمزنگاری‌شده ذخیره می‌شود و دیگر نمایش داده نمی‌شود.</p>
        </div>
      )}
      <button className="primary">ذخیره</button>
      {msg && <p className="ok">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
