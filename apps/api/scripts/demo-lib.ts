// Synthetic clinics, staff and patients for trying the app by hand. Every step goes through the real API (in process),
// so permissions, encryption and state rules are the product's own. SQL is used only to move finished steps into the past
// and to end or pause a relationship, which the API cannot do.
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import type { Config } from '../src/lib/config.ts';
import { createPool } from '../src/lib/db.ts';
import { FieldCrypto, LocalKeyProvider } from '../src/lib/field-crypto.ts';
import { TokenService } from '../src/lib/jwt.ts';
import { addDaysYmd, localYmd, zonedToUtc } from '../src/lib/time.ts';
import { DevLlmEngine, DevSttEngine } from '../src/modules/ai/engines.ts';
import { MemorySms } from '../src/modules/auth/sms.ts';
import { CURRENT_POLICY_VERSIONS, type ConsentType } from '../src/modules/consent/routes.ts';
import { MockGateway } from '../src/modules/payments/gateway.ts';
import { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { provisionClinic } from './provision-lib.ts';

export const DEMO_CLINICS = {
  aramesh: 'کلینیک روان‌درمانی آرامش (آزمایشی)',
  mehrgan: 'مرکز مشاورهٔ خانوادهٔ مهرگان (آزمایشی)',
  hamrah: 'کلینیک آنلاین همراه (آزمایشی)',
  nopa: 'کلینیک تازه‌تأسیس نوپا (آزمایشی)',
} as const;
type Slug = keyof typeof DEMO_CLINICS;
type Mode = 'in_person' | 'online';
type Role = 'patient' | 'therapist' | 'reception' | 'clinic_manager';

/** One person with a role in three clinics, for trying the role switch. */
const MULTI = '09120001900';
const TZ = 'Asia/Tehran';
const DAY = 86_400_000;
const e164 = (phone: string) => '+98' + phone.slice(1);

interface Actor { token: string; membershipId: string }
interface Care { relationshipId: string; caseId: string; appointmentId: string; patient: Actor; therapist: Actor }
interface Slot { start: string; end: string; mode: Mode }

class Demo {
  private n = 0;
  readonly app: FastifyInstance;
  readonly admin: pg.Pool;
  private readonly sms: MemorySms;
  constructor(app: FastifyInstance, admin: pg.Pool, sms: MemorySms) { this.app = app; this.admin = admin; this.sms = sms; }

  async call<T = any>(who: Actor | string | null, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object): Promise<T> {
    const token = typeof who === 'string' ? who : who?.token;
    const r = await this.app.inject({
      method, url: '/api/v1' + url, payload,
      headers: { 'idempotency-key': `demo-${Date.now()}-${++this.n}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (r.statusCode >= 300) throw new Error(`${method} ${url} → ${r.statusCode} ${r.body}`);
    return r.json().data as T;
  }

  private async login(phone: string): Promise<string> {
    const { challengeId } = await this.call(null, 'POST', '/auth/otp/request', { phone });
    const code = this.sms.last(e164(phone))!.match(/\d{6}/)![0];
    return (await this.call(null, 'POST', '/auth/otp/verify', { challengeId, code })).accessToken;
  }

  async signIn(phone: string, slug: Slug, role: Role): Promise<Actor> {
    const token = await this.login(phone);
    const me = await this.call(token, 'GET', '/me');
    const m = me.memberships.find((x: { clinicSlug: string; role: string }) => x.clinicSlug === slug && x.role === role);
    if (!m) throw new Error(`${phone} has no ${role} membership in ${slug}`);
    await this.call(token, 'POST', '/me/active-membership', { membershipId: m.id });
    return { token, membershipId: m.id };
  }

  async staff(manager: Actor, phone: string, role: 'therapist' | 'reception'): Promise<Actor> {
    await this.call(manager, 'POST', '/clinic/invitations', { phone, role });
    const invite = this.sms.last(e164(phone))!.match(/#t=([A-Za-z0-9_-]+)/)![1]!;
    const token = await this.login(phone);
    const { membershipId } = await this.call(token, 'POST', '/invitations/accept', { token: invite });
    return { token, membershipId };
  }

  async therapist(manager: Actor, phone: string, p: {
    name: string; title: string; bio: string; areas: string[]; modes: Mode[]; rules: { weekday: number; start: string; end: string; mode: Mode }[];
    fee?: number; minutes?: number; visible?: boolean;
  }): Promise<Actor> {
    const t = await this.staff(manager, phone, 'therapist');
    await this.call(t, 'PUT', '/therapist/profile', { displayName: p.name, title: p.title, bio: p.bio, supportAreas: p.areas, sessionModes: p.modes });
    await this.call(t, 'PUT', '/therapist/availability', { rules: p.rules });
    await this.manage(manager, t, { visible: p.visible ?? true, accepting: true, fee: p.fee, minutes: p.minutes });
    return t;
  }

  manage(manager: Actor, t: Actor, o: { visible: boolean; accepting: boolean; fee?: number; minutes?: number }) {
    return this.call(manager, 'PUT', '/clinic/therapists/' + t.membershipId,
      { isVisible: o.visible, acceptingNewPatients: o.accepting, sessionFeeRials: o.fee ?? 0, sessionMinutes: o.minutes ?? 50 });
  }

  async patient(slug: Slug, phone: string, firstName: string, lastName: string, jalaliBirthYear: number, consents: ConsentType[] = []): Promise<Actor> {
    const p = await this.register(slug, phone);
    for (const type of ['privacy_policy', 'terms_of_service', 'reminders_notifications', ...consents] as ConsentType[]) {
      await this.call(p, 'POST', '/consents', { consentType: type, decision: 'granted', policyVersion: CURRENT_POLICY_VERSIONS[type] });
    }
    await this.call(p, 'PUT', '/patient/profile', {
      firstName, lastName, birthYear: jalaliBirthYear + 621, occupation: 'کارمند', education: 'bachelor', maritalStatus: 'single',
    });
    return p;
  }

  async register(slug: Slug, phone: string): Promise<Actor> {
    const token = await this.login(phone);
    const { membershipId } = await this.call(token, 'POST', `/clinics/${slug}/patient-registrations`);
    return { token, membershipId };
  }

  async slot(who: Actor, t: Actor, o: { mode?: Mode; fromDay?: number; index?: number } = {}): Promise<Slot> {
    const from = addDaysYmd(localYmd(new Date(), TZ), o.fromDay ?? 0);
    const slots = await this.call<Slot[]>(who, 'GET', `/therapists/${t.membershipId}/slots?days=6&from=${from}${o.mode ? '&mode=' + o.mode : ''}`);
    const s = slots[o.index ?? 0];
    if (!s) throw new Error('no free slot');
    return s;
  }

  /** Patient chooses a therapist; the request then waits for the therapist (and for payment, if the clinic requires it). */
  async request(patient: Actor, t: Actor, areas: string[], o: { mode?: Mode; fromDay?: number } = {}): Promise<{ careRelationshipId: string; appointmentId: string }> {
    const r = await this.call(patient, 'POST', '/therapy-requests', { supportAreas: areas, preferredMode: 'any' });
    const s = await this.slot(patient, t, o);
    return this.call(patient, 'POST', `/therapy-requests/${r.id}/select`, { therapistMembershipId: t.membershipId, start: s.start, mode: s.mode });
  }

  async care(patient: Actor, t: Actor, areas: string[], o: { mode?: Mode; fromDay?: number; pay?: boolean } = {}): Promise<Care> {
    const sel = await this.request(patient, t, areas, o);
    if (o.pay) await this.pay(patient, sel.appointmentId);
    await this.call(t, 'POST', `/care-relationships/${sel.careRelationshipId}/accept`);
    const r = await this.admin.query<{ id: string }>(`select id from therapy_cases where care_relationship_id = $1`, [sel.careRelationshipId]);
    return { relationshipId: sel.careRelationshipId, caseId: r.rows[0]!.id, appointmentId: sel.appointmentId, patient, therapist: t };
  }

  /** Pays at the mock gateway: no money moves. */
  async pay(patient: Actor, appointmentId: string) {
    const { redirectUrl } = await this.call(patient, 'POST', `/appointments/${appointmentId}/payments`);
    const authority = String(redirectUrl).split('/').pop()!;
    for (const url of [`/payments/mock-gateway/${authority}/complete?result=ok`, `/payments/callback?authority=${authority}&Status=OK`]) {
      const r = await this.app.inject({ method: 'GET', url: '/api/v1' + url });
      if (r.statusCode !== 302) throw new Error(`payment ${r.statusCode} ${r.body}`);
    }
  }

  async book(care: Care, o: { desk?: Actor; mode?: Mode; fromDay?: number; index?: number; pay?: boolean } = {}): Promise<string> {
    const s = await this.slot(care.patient, care.therapist, o);
    const body = { therapistMembershipId: care.therapist.membershipId, start: s.start, mode: s.mode };
    const a = o.desk
      ? await this.call(o.desk, 'POST', '/desk/appointments', { ...body, patientMembershipId: care.patient.membershipId })
      : await this.call(care.patient, 'POST', '/appointments', body);
    if (o.pay) await this.pay(care.patient, a.id);
    return a.id;
  }

  /** Moves a confirmed appointment whole weeks into the past (its slot becomes free again) and records how it went. */
  async past(care: Care, appointmentId: string, weeksAgo: number, outcome: 'complete' | 'no-show' = 'complete') {
    await this.admin.query(
      `update appointments set period = tstzrange(lower(period) - $2 * interval '7 days', upper(period) - $2 * interval '7 days', '[)'),
              created_at = created_at - $2 * interval '7 days' where id = $1`, [appointmentId, weeksAgo]);
    await this.admin.query(`update notifications set status = 'skipped' where appointment_id = $1 and status = 'pending'`, [appointmentId]);
    if (outcome === 'complete') await this.call(care.therapist, 'POST', `/appointments/${appointmentId}/start`);
    await this.call(care.therapist, 'POST', `/appointments/${appointmentId}/${outcome}`);
  }

  async backdateCare(care: Care, weeksAgo: number) {
    await this.admin.query(`update care_relationships set created_at = created_at - $2 * interval '7 days', started_at = started_at - $2 * interval '7 days' where id = $1`, [care.relationshipId, weeksAgo]);
    await this.admin.query(`update therapy_cases set opened_at = opened_at - $2 * interval '7 days' where id = $1`, [care.caseId, weeksAgo]);
  }

  async endCare(care: Care, status: 'paused' | 'ended') {
    await this.admin.query(`update care_relationships set status = $2, ended_at = case when $2 = 'ended' then now() end where id = $1`, [care.relationshipId, status]);
    await this.admin.query(
      `update therapy_cases set status = case when $2 = 'ended' then 'completed' else 'suspended' end, closed_at = case when $2 = 'ended' then now() end where id = $1`,
      [care.caseId, status]);
  }

  async summary(care: Care, appointmentId: string, s: { themes: string; interventions: string; plan: string; note: string }, until: 'draft' | 'approved' = 'approved') {
    const base = `/cases/${care.caseId}`;
    const { id } = await this.call(care.therapist, 'PUT', `${base}/sessions/${appointmentId}/summary`,
      { content: { themes: s.themes, interventions: s.interventions, plan: s.plan }, patientNote: s.note });
    if (until === 'draft') return;
    await this.call(care.therapist, 'POST', `${base}/summaries/${id}/submit`);
    await this.call(care.therapist, 'POST', `${base}/summaries/${id}/approve`, { shareWithPatient: true });
  }

  async progress(care: Care, measure: 'mood' | 'anxiety' | 'sleep' | 'stress', scores: number[]) {
    for (const [i, score] of scores.entries()) {
      const { id } = await this.call(care.patient, 'POST', `/my-care/${care.caseId}/progress`, { measure, score });
      await this.admin.query(`update progress_records set recorded_at = recorded_at - $2 * interval '7 days' where id = $1`, [id, scores.length - 1 - i]);
    }
  }

  async message(care: Care, from: 'patient' | 'therapist', body: string, hoursAgo: number) {
    const url = from === 'patient' ? `/my-care/${care.caseId}/messages` : `/cases/${care.caseId}/messages`;
    const { id } = await this.call(care[from], 'POST', url, { body });
    await this.admin.query(`update messages set created_at = created_at - $2 * interval '1 hour' where id = $1`, [id, hoursAgo]);
  }

  async homework(care: Care, h: { title: string; instructions?: string; checklist?: string[]; dueInDays: number }): Promise<string> {
    return (await this.call(care.therapist, 'POST', `/cases/${care.caseId}/homework`, {
      kind: h.checklist ? 'checklist' : 'text', title: h.title, instructions: h.instructions ?? null, checklist: h.checklist ?? [],
      dueAt: new Date(Date.now() + h.dueInDays * DAY).toISOString(),
    })).id;
  }

  settings(manager: Actor, o: { cancelHours: number; lead: number; buffer: number; pay?: boolean }) {
    return this.call(manager, 'PUT', '/clinic/settings', {
      cancellationWindowHours: o.cancelHours, minBookingLeadMinutes: o.lead, bookingHorizonDays: 30, bufferMinutes: o.buffer,
      paymentMode: o.pay ? 'before_confirmation' : 'none', paymentHoldMinutes: 60,
    });
  }

  info(manager: Actor, i: { about: string; address: string | null; hours: string; services: string[]; note: string }) {
    return this.call(manager, 'PUT', '/clinic/info', {
      phone: '021-00000000', address: i.address, mapUrl: null, hours: i.hours, about: i.about, services: i.services,
      faq: [{ q: 'این کلینیک واقعی است؟', a: 'خیر، همهٔ اطلاعات این کلینیک ساختگی و فقط برای آزمایش است.' }], cancellationNote: i.note,
    });
  }
}

/** Weekdays: 0 = Sunday … 6 = Saturday. */
const week = (days: number[], start: string, end: string, mode: Mode) => days.map((weekday) => ({ weekday, start, end, mode }));
const WORKDAYS = [6, 0, 1, 2, 3, 4]; // Saturday to Thursday
const EVERY_DAY = [...WORKDAYS, 5];

// ---- 1. Aramesh: a busy clinic without online payment, with the full clinical picture -------------------------------
async function aramesh(d: Demo) {
  const m = await d.signIn('09120001101', 'aramesh', 'clinic_manager');
  await d.settings(m, { cancelHours: 24, lead: 60, buffer: 10 });
  await d.info(m, { about: 'کلینیک چنددرمانگره با جلسهٔ حضوری و آنلاین.', address: 'تهران، خیابان نمونه، پلاک ۰', hours: 'شنبه تا پنجشنبه، ۹ تا ۲۰',
    services: ['درمان فردی', 'اضطراب و افسردگی', 'زوج‌درمانی', 'سوگ'], note: 'لغو تا ۲۴ ساعت قبل از جلسه رایگان است.' });
  const desk = await d.staff(m, '09120001102', 'reception');
  const both = [...week(WORKDAYS, '09:00', '14:00', 'in_person'), ...week(WORKDAYS, '15:00', '20:00', 'online')];

  const rad = await d.therapist(m, '09120001111', { name: 'دکتر مینا راد', title: 'روان‌شناس بالینی', bio: 'رویکرد شناختی‌رفتاری (CBT) برای اضطراب و استرس.',
    areas: ['anxiety', 'stress', 'depression'], modes: ['in_person', 'online'], rules: both });
  const kian = await d.therapist(m, '09120001112', { name: 'دکتر آرش کیان', title: 'زوج‌درمانگر', bio: 'کار با زوج‌ها و خانواده‌ها.',
    areas: ['relationship', 'family'], modes: ['in_person'], rules: week([6, 1, 3], '10:00', '18:00', 'in_person'), minutes: 80 });
  const full = await d.therapist(m, '09120001113', { name: 'دکتر لیلا بهار', title: 'روان‌درمانگر', bio: 'سوگ و تروما. در حال حاضر مراجع جدید نمی‌پذیرد.',
    areas: ['grief', 'trauma'], modes: ['in_person', 'online'], rules: both });
  await d.therapist(m, '09120001114', { name: 'دکتر سینا پنهان', title: 'روان‌شناس', bio: 'پروفایل هنوز منتشر نشده است.',
    areas: ['self_esteem'], modes: ['online'], rules: week(WORKDAYS, '09:00', '12:00', 'online'), visible: false });
  const suspended = await d.therapist(m, '09120001115', { name: 'دکتر نگار معلق', title: 'روان‌شناس', bio: 'عضویت تعلیق‌شده.',
    areas: ['anxiety'], modes: ['online'], rules: week(WORKDAYS, '09:00', '12:00', 'online') });
  await d.therapist(m, MULTI, { name: 'دکتر نیما چندنقش', title: 'مشاور', bio: 'در سه کلینیک، سه نقش متفاوت دارد.',
    areas: ['self_esteem', 'other'], modes: ['online'], rules: week([0, 2], '16:00', '20:00', 'online') });
  await d.call(m, 'POST', `/clinic/members/${suspended.membershipId}/suspend`);
  const off = addDaysYmd(localYmd(new Date(), TZ), 14);
  await d.call(rad, 'POST', '/therapist/time-off', { start: zonedToUtc(off, '00:00', TZ).toISOString(), end: zonedToUtc(addDaysYmd(off, 3), '00:00', TZ).toISOString() });

  // Sara: eight weeks of therapy.
  const sara = await d.patient('aramesh', '09120001121', 'سارا', 'نمونه', 1372, ['therapist_sharing', 'voice_session', 'long_term_retention']);
  await d.call(sara, 'PUT', '/me/forms/intake', { answers: { reason: 'اضطراب قبل از ارائه‌های کاری و بی‌خوابی.', hopes: 'با آرامش بیشتری ارائه بدهم.', previousTherapy: 'past' } });
  await d.call(sara, 'PUT', '/me/forms/gad7', { answers: { items: [2, 2, 2, 1, 1, 2, 2] } });
  const c1 = await d.care(sara, rad, ['anxiety', 'stress']);
  await d.past(c1, c1.appointmentId, 8);
  await d.summary(c1, c1.appointmentId, { themes: 'آشنایی و شرح مشکل؛ اضطراب عملکرد.', interventions: 'آموزش مدل شناختی.', plan: 'ثبت افکار روزانه.', note: 'این هفته افکارتان را قبل از هر ارائه یادداشت کنید.' });
  const sessions = [
    { ago: 6, themes: 'فکر «همه متوجه می‌شوند بلد نیستم».', interventions: 'بررسی شواهد فکر.', plan: 'تمرین تنفس.', note: 'تمرین تنفس، روزی دو بار.' },
    { ago: 4, themes: 'یک ارائهٔ کوچک با اضطراب کمتر.', interventions: 'مواجههٔ تدریجی.', plan: 'ارائه برای سه همکار.', note: 'قدم بعدی: ارائه برای سه همکار.' },
    { ago: 2, themes: 'بهبود خواب، نگرانی از ارزیابی سالانه.', interventions: 'بهداشت خواب.', plan: 'ادامهٔ مواجهه.', note: 'ساعت خواب ثابت را حفظ کنید.' },
  ];
  for (const s of sessions) {
    const id = await d.book(c1, { desk });
    await d.past(c1, id, s.ago);
    await d.summary(c1, id, s, s.ago === 2 ? 'draft' : 'approved');
  }
  const latest = await d.book(c1, { desk });
  await d.past(c1, latest, 1); // completed, no summary yet
  await d.backdateCare(c1, 9);
  const base = `/cases/${c1.caseId}`;
  const note = await d.call(rad, 'POST', `${base}/notes`, { body: 'فرضیهٔ اولیه: اضطراب اجتماعی محدود به موقعیت کاری.' });
  await d.call(rad, 'PUT', `${base}/notes/${note.id}`, { body: 'فرضیهٔ اولیه: اضطراب عملکرد در موقعیت کاری. خواب در حال بهبود است.', expectedVersion: 1 });
  const goal = await d.call(rad, 'POST', `${base}/goals`, { horizon: 'short', title: 'خواب شبانه بیش از ۶ ساعت' });
  await d.call(rad, 'PUT', `${base}/goals/${goal.id}`, { status: 'achieved' });
  await d.call(rad, 'POST', `${base}/goals`, { horizon: 'medium', title: 'ارائه برای کل تیم بدون اجتناب' });
  await d.call(rad, 'POST', `${base}/goals`, { horizon: 'long', title: 'بررسی کمال‌گرایی', visibleToPatient: false });
  await d.progress(c1, 'anxiety', [8, 8, 7, 7, 6, 5, 5, 4]);
  await d.progress(c1, 'mood', [3, 4, 4, 5, 5, 6, 6, 7]);
  await d.progress(c1, 'sleep', [3, 3, 4, 5, 5, 6, 7, 7]);
  const reviewed = await d.homework(c1, { title: 'ثبت افکار روزانه', instructions: 'سه موقعیت اضطراب‌آور را بنویسید.', dueInDays: 1 });
  await d.call(sara, 'PUT', `/my-care/${c1.caseId}/homework/${reviewed}`, { response: 'سه موقعیت نوشتم؛ سخت‌ترینش جلسهٔ دوشنبه بود.', submit: true });
  await d.call(rad, 'POST', `${base}/homework/${reviewed}/review`, { feedback: 'عالی بود؛ جلسهٔ بعد روی دوشنبه کار می‌کنیم.' });
  const toReview = await d.homework(c1, { title: 'ارائه برای سه همکار', dueInDays: 2 });
  await d.call(sara, 'PUT', `/my-care/${c1.caseId}/homework/${toReview}`, { response: 'انجام شد؛ اضطرابم از ۸ به ۴ رسید.', submit: true });
  const open = await d.homework(c1, { title: 'برنامهٔ خواب', checklist: ['ساعت خواب ثابت', 'بدون گوشی در تخت', 'بدون کافئین بعد از ظهر'], dueInDays: 5 });
  await d.call(sara, 'PUT', `/my-care/${c1.caseId}/homework/${open}`, { progress: [true, false, false] });
  await d.homework(c1, { title: 'فهرست موقعیت‌های اجتناب', dueInDays: -2 }); // overdue
  await d.message(c1, 'patient', 'سلام، برای جلسهٔ بعد یادداشت‌هایم را بیاورم؟', 30);
  await d.message(c1, 'therapist', 'سلام، بله حتماً همراهتان باشد.', 28);
  await d.message(c1, 'patient', 'ممنونم. امروز ارائه‌ام خوب پیش رفت!', 2);
  await d.call(sara, 'POST', '/private-notes', { body: 'این یادداشت را فقط خودم می‌بینم.' });
  await d.book(c1, { fromDay: 1, mode: 'in_person' });
  await d.book(c1, { fromDay: 5, mode: 'online' });

  // Reza: open crisis alert, moderate-severe screening.
  const reza = await d.patient('aramesh', '09120001122', 'رضا', 'هشدار', 1368, ['therapist_sharing']);
  await d.call(reza, 'PUT', '/me/forms/gad7', { answers: { items: [3, 3, 2, 2, 2, 2, 3] } });
  const c2 = await d.care(reza, rad, ['depression'], { fromDay: 1 });
  await d.message(c2, 'patient', 'این روزها حالم خیلی بد است. کاش نبودم.', 1);

  // Neda: waiting for the therapist to accept, forms already filled in.
  const neda = await d.patient('aramesh', '09120001123', 'ندا', 'منتظر', 1379);
  await d.call(neda, 'PUT', '/me/forms/intake', { answers: { reason: 'استرس شروع کار جدید.', previousTherapy: 'none' } });
  await d.call(neda, 'PUT', '/me/forms/gad7', { answers: { items: [1, 1, 1, 0, 1, 1, 0] } });
  await d.request(neda, rad, ['stress'], { fromDay: 2, mode: 'online' });

  // Omid: a no-show, a cancelled appointment and one coming up.
  const omid = await d.patient('aramesh', '09120001124', 'امید', 'غایب', 1365);
  const c3 = await d.care(omid, kian, ['relationship']);
  await d.past(c3, c3.appointmentId, 3);
  await d.past(c3, await d.book(c3, { desk }), 1, 'no-show');
  await d.backdateCare(c3, 4);
  await d.call(omid, 'POST', `/appointments/${await d.book(c3, { fromDay: 1 })}/cancel`, {});
  await d.book(c3, { fromDay: 2 });

  // Mahsa: declined by one therapist, on the waiting list of the full one.
  const mahsa = await d.patient('aramesh', '09120001125', 'مهسا', 'لیست‌انتظار', 1375);
  const declined = await d.request(mahsa, kian, ['grief', 'family']);
  await d.call(kian, 'POST', `/care-relationships/${declined.careRelationshipId}/decline`);
  await d.call(mahsa, 'POST', '/waitlist', { therapistMembershipId: full.membershipId });

  // Babak: therapy finished. Shirin: therapy paused.
  const babak = await d.patient('aramesh', '09120001126', 'بابک', 'پایان‌یافته', 1360);
  const c4 = await d.care(babak, full, ['grief']);
  await d.past(c4, c4.appointmentId, 12);
  await d.summary(c4, c4.appointmentId, { themes: 'جمع‌بندی سوگ.', interventions: 'مرور مسیر.', plan: 'پایان درمان.', note: 'هر زمان لازم شد می‌توانید برگردید.' });
  await d.backdateCare(c4, 13);
  await d.endCare(c4, 'ended');
  const shirin = await d.patient('aramesh', '09120001127', 'شیرین', 'متوقف', 1370);
  const c5 = await d.care(shirin, full, ['trauma']);
  await d.past(c5, c5.appointmentId, 5);
  await d.backdateCare(c5, 6);
  await d.endCare(c5, 'paused');
  await d.manage(m, full, { visible: true, accepting: false });

  await d.patient('aramesh', '09120001128', 'تینا', 'تازه‌وارد', 1382); // no request yet
  await d.register('aramesh', '09120001129'); // has not given the required consents
  await d.call(m, 'POST', '/clinic/invitations', { phone: '09120001119', role: 'therapist' }); // invitation still open
}

// ---- 2. Mehrgan: payment before confirmation ------------------------------------------------------------------------
async function mehrgan(d: Demo) {
  const m = await d.signIn('09120001201', 'mehrgan', 'clinic_manager');
  await d.settings(m, { cancelHours: 48, lead: 120, buffer: 15, pay: true });
  await d.call(m, 'PUT', '/clinic/payment-config', { provider: 'mock', isEnabled: true });
  await d.info(m, { about: 'مشاورهٔ زوج، خانواده و کودک. نوبت پس از پرداخت آنلاین قطعی می‌شود.', address: 'اصفهان، خیابان نمونه، پلاک ۰', hours: 'شنبه تا پنجشنبه، ۱۰ تا ۱۹',
    services: ['زوج‌درمانی', 'مشاورهٔ خانواده', 'کودک و نوجوان'], note: 'لغو کمتر از ۴۸ ساعت مانده به جلسه، دیرهنگام حساب می‌شود.' });
  const desk = await d.staff(m, '09120001202', 'reception');
  const sadr = await d.therapist(m, '09120001211', { name: 'دکتر پریسا صدر', title: 'خانواده‌درمانگر', bio: 'زوج‌درمانی و خانواده‌درمانی.',
    areas: ['family', 'relationship'], modes: ['in_person', 'online'], fee: 12_000_000, minutes: 60,
    rules: [...week(WORKDAYS, '10:00', '15:00', 'in_person'), ...week(WORKDAYS, '16:00', '19:00', 'online')] });
  const noori = await d.therapist(m, '09120001212', { name: 'دکتر کاوه نوری', title: 'روان‌شناس کودک', bio: 'بازی‌درمانی و کار با والدین.',
    areas: ['child_adolescent', 'family'], modes: ['in_person'], fee: 8_500_000, minutes: 45, rules: week(WORKDAYS, '10:00', '19:00', 'in_person') });

  const ali = await d.patient('mehrgan', '09120001221', 'علی', 'پرداخت‌شده', 1364);
  const c1 = await d.care(ali, sadr, ['relationship'], { pay: true });
  await d.past(c1, c1.appointmentId, 2);
  await d.backdateCare(c1, 3);
  await d.book(c1, { fromDay: 4, pay: true }); // paid and confirmed
  await d.book(c1, { desk, fromDay: 5 }); // desk booking: paid at the clinic

  const maryam = await d.patient('mehrgan', '09120001222', 'مریم', 'بازپرداخت', 1371);
  const c2 = await d.care(maryam, noori, ['child_adolescent'], { pay: true, fromDay: 3 });
  await d.call(desk, 'POST', `/appointments/${c2.appointmentId}/cancel`, { reason: 'therapist_unavailable' }); // refund to decide
  const settled = await d.book(c2, { fromDay: 4, pay: true });
  await d.call(maryam, 'POST', `/appointments/${settled}/cancel`, {});
  const refunds = await d.call<{ id: string; cancelReason: string }[]>(m, 'GET', '/clinic/refunds');
  await d.call(m, 'POST', `/clinic/refunds/${refunds.find((r) => r.cancelReason === 'patient_request')!.id}`, { decision: 'refunded', reference: 'DEMO-1' });

  const hamed = await d.patient('mehrgan', '09120001223', 'حامد', 'منتظر', 1377);
  await d.pay(hamed, (await d.request(hamed, sadr, ['family'], { fromDay: 2 })).appointmentId); // paid, therapist has not accepted
  await d.patient('mehrgan', '09120001224', 'زهرا', 'تازه‌وارد', 1380); // free to try booking and paying
}

// ---- 3. Hamrah: online only; one therapist has a slot every half hour, day and night ----------------------------------
async function hamrah(d: Demo) {
  const m = await d.signIn('09120001301', 'hamrah', 'clinic_manager');
  await d.settings(m, { cancelHours: 0, lead: 0, buffer: 0 });
  await d.info(m, { about: 'فقط جلسهٔ صوتی آنلاین، در تمام ساعات شبانه‌روز.', address: null, hours: 'شبانه‌روزی', services: ['جلسهٔ صوتی'], note: 'لغو تا شروع جلسه آزاد است.' });
  await d.staff(m, '09120001302', 'reception');
  const always = await d.therapist(m, '09120001311', { name: 'دکتر یاس همیشه‌آنلاین', title: 'روان‌شناس', bio: 'هر نیم ساعت یک نوبت، برای آزمایش جلسهٔ صوتی.',
    areas: ['anxiety', 'stress', 'other'], modes: ['online'], minutes: 30, rules: week(EVERY_DAY, '00:00', '23:59', 'online') });
  const saba = await d.therapist(m, '09120001312', { name: 'دکتر بهرام صبا', title: 'درمانگر اعتیاد', bio: 'پیشگیری از عود.',
    areas: ['addiction'], modes: ['online'], rules: week(EVERY_DAY, '08:00', '22:00', 'online') });

  const elham = await d.patient('hamrah', '09120001321', 'الهام', 'آنلاین', 1374, ['voice_session', 'therapist_sharing', 'recording', 'speech_to_text', 'ai_processing']);
  const c1 = await d.care(elham, always, ['anxiety']);
  await d.past(c1, c1.appointmentId, 1);
  await d.backdateCare(c1, 2);
  await d.book(c1); // the next free half hour
  const farhad = await d.patient('hamrah', '09120001322', 'فرهاد', 'بی‌رضایت', 1369); // no voice consent: the room must ask for it
  await d.care(farhad, always, ['stress']);
  const nima = await d.patient('hamrah', MULTI, 'نیما', 'چندنقش', 1366, ['voice_session']);
  await d.care(nima, saba, ['addiction'], { fromDay: 1 });
}

// ---- 4. Nopa: an almost empty clinic (empty states, first setup) ------------------------------------------------------
async function nopa(d: Demo) {
  const m = await d.signIn(MULTI, 'nopa', 'clinic_manager');
  await d.staff(m, '09120001411', 'therapist'); // empty profile, no availability
}

const BUILD: Record<Slug, { manager: string; status: 'active' | 'trial'; run: (d: Demo) => Promise<void> }> = {
  aramesh: { manager: '09120001101', status: 'active', run: aramesh },
  mehrgan: { manager: '09120001201', status: 'active', run: mehrgan },
  hamrah: { manager: '09120001301', status: 'active', run: hamrah },
  nopa: { manager: MULTI, status: 'trial', run: nopa },
};

/** Creates the demo clinics that do not exist yet; an existing clinic is never touched. */
export async function seedDemo(config: Config, adminUrl: string): Promise<{ created: Slug[]; skipped: Slug[] }> {
  if (config.isProd) throw new Error('Demo data must never be created outside development');
  if (!config.MINDOS_KEK) throw new Error('MINDOS_KEK is not set');
  const pool = createPool(config.DATABASE_URL);
  const admin = new pg.Pool({ connectionString: adminUrl, max: 4 });
  const sms = new MemorySms(); // nothing reaches the outbox
  const app = await buildApp({
    config: { ...config, otpMaxPerWindow: 1000 }, pool, sms, gateway: new MockGateway(config.API_ORIGIN),
    fieldCrypto: new FieldCrypto(new LocalKeyProvider(config.MINDOS_KEK)), objectStore: new MemoryObjectStore(),
    ai: { stt: new DevSttEngine(), llm: new DevLlmEngine() }, tokens: new TokenService(config.JWT_SECRET, config.accessTokenTtlSec),
    authRateLimitMax: 100_000, globalRateLimitMax: 100_000,
  });
  try {
    const slugs = Object.keys(BUILD) as Slug[];
    const have = new Set((await admin.query<{ slug: string }>(`select slug from tenants where slug = any($1)`, [slugs])).rows.map((r) => r.slug));
    const created = slugs.filter((s) => !have.has(s));
    const d = new Demo(app, admin, sms);
    const started = new Date();
    for (const slug of created) {
      await provisionClinic(adminUrl, { slug, name: DEMO_CLINICS[slug], managerPhoneE164: e164(BUILD[slug].manager), status: BUILD[slug].status });
      await BUILD[slug].run(d);
    }
    // This run's sign-ins must not count towards the code limit of whoever tries these accounts next.
    const phones = [...new Set(sms.sent.map((x) => x.to))];
    await admin.query(`delete from otp_challenges where phone_e164 = any($1) and created_at >= $2`, [phones, started]);
    await admin.query(`update auth_sessions set revoked_at = now(), revoke_reason = 'demo_seed' where revoked_at is null and created_at >= $2
                          and user_id in (select id from users where phone_e164 = any($1))`, [phones, started]);
    return { created, skipped: slugs.filter((s) => have.has(s)) };
  } finally {
    await app.close(); await pool.end(); await admin.end();
  }
}
