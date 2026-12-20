// Phase 4: voice session authorization chain, signaling relay, lifecycle and consented recording.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { withTx } from '../src/lib/db.ts';
import type { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { stillAuthorized } from '../src/modules/voice/routes.ts';
import {
  activeCare, api, idem, loginAs, makeApp, MANAGER_A, newPatient, newStaff, setupTherapist, type Session, type TestCtx,
} from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const POLICY = '2026-12-draft-1';
const consent = (s: Session, type: string, decision = 'granted') =>
  api(t, s).post('/consents', { consentType: type, decision, policyVersion: POLICY }, idem());

/** Online appointment happening now, with an active care relationship. */
async function liveFixture(o: { voiceConsent?: boolean; offsetMin?: number } = {}) {
  const th = await setupTherapist(t);
  const p = await newPatient(t);
  const care = await activeCare(t, p, th, 0);
  const off = o.offsetMin ?? -1;
  await t.admin.query(
    `update appointments set mode = 'online',
            period = tstzrange(now() + make_interval(mins => $2), now() + make_interval(mins => $2 + 50)) where id = $1`,
    [care.appointmentId, off]);
  if (o.voiceConsent !== false) expect((await consent(p, 'voice_session')).statusCode).toBe(201);
  const caseId = (await api(t, th.s).get('/cases')).json().data[0].id as string;
  return { th, p, appointmentId: care.appointmentId, caseId };
}

const info = async (s: Session, id: string) => (await api(t, s).get(`/voice/appointments/${id}`));

/** A WebSocket client that buffers messages and lets a test wait for one. */
async function socket(headers: Record<string, string> = { origin: 'http://localhost:5173' }) {
  const ws: WebSocket = await (t.app as unknown as { injectWS: (p: string, o: unknown) => Promise<WebSocket> })
    .injectWS('/api/v1/voice/ws', { headers });
  const inbox: { type: string; [k: string]: unknown }[] = [];
  const waiters: (() => void)[] = [];
  let closed: { code: number } | null = null;
  ws.on('message', (d: Buffer) => { inbox.push(JSON.parse(d.toString())); waiters.splice(0).forEach((w) => w()); });
  ws.on('close', (code: number) => { closed = { code }; waiters.splice(0).forEach((w) => w()); });
  return {
    ws,
    send: (m: unknown) => ws.send(JSON.stringify(m)),
    get closed() { return closed; },
    async next(type: string, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const i = inbox.findIndex((m) => m.type === type);
        if (i >= 0) return inbox.splice(i, 1)[0]!;
        if (closed) throw new Error(`closed before ${type}`);
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${type}; got ${JSON.stringify(inbox)}`);
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 100); });
      }
    },
    async waitClose(timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      return closed;
    },
    inbox,
  };
}
async function joined(s: Session, appointmentId: string) {
  const c = await socket();
  c.send({ type: 'join', token: s.token, appointmentId });
  const j = await c.next('joined');
  return { c, sessionId: j.sessionId as string, j };
}

describe('voice authorization chain', () => {
  it('only the two parties, only online, only in the window, only with the patient voice consent', async () => {
    const f = await liveFixture({ voiceConsent: false });
    expect((await info(f.p, f.appointmentId)).json().data).toMatchObject({ canJoin: false, reason: 'voice_consent_required' });
    expect((await info(f.th.s, f.appointmentId)).json().data).toMatchObject({ canJoin: true, role: 'therapist' });
    await consent(f.p, 'voice_session');
    expect((await info(f.p, f.appointmentId)).json().data.canJoin).toBe(true);

    const otherTherapist = await setupTherapist(t);
    const otherPatient = await newPatient(t);
    expect((await info(otherTherapist.s, f.appointmentId)).statusCode).toBe(404);
    expect((await info(otherPatient, f.appointmentId)).statusCode).toBe(404);
    expect((await info(await newStaff(t, 'reception'), f.appointmentId)).statusCode).toBe(403);
    expect((await info(await loginAs(t, MANAGER_A, 'clinic_manager'), f.appointmentId)).statusCode).toBe(403);

    await t.admin.query(`update appointments set period = tstzrange(now() + interval '2 hours', now() + interval '2 hours 50 minutes') where id = $1`, [f.appointmentId]);
    expect((await info(f.p, f.appointmentId)).json().data.reason).toBe('too_early');
    await t.admin.query(`update appointments set period = tstzrange(now() - interval '2 hours', now() - interval '70 minutes') where id = $1`, [f.appointmentId]);
    expect((await info(f.p, f.appointmentId)).json().data.reason).toBe('too_late');
    await t.admin.query(`update appointments set mode = 'in_person', period = tstzrange(now(), now() + interval '50 minutes') where id = $1`, [f.appointmentId]);
    expect((await info(f.p, f.appointmentId)).json().data.reason).toBe('not_online');
    await t.admin.query(`update appointments set mode = 'online' where id = $1`, [f.appointmentId]);
    await t.admin.query(`update care_relationships cr set status = 'paused' from appointments a where a.id = $1 and cr.id = a.care_relationship_id`, [f.appointmentId]);
    expect((await info(f.p, f.appointmentId)).json().data.reason).toBe('care_inactive');
  });

  it('the WebSocket refuses bad tokens, non-parties, foreign origins and anything before join', async () => {
    const f = await liveFixture();
    const bad = await socket();
    bad.send({ type: 'join', token: 'not-a-token', appointmentId: f.appointmentId });
    expect((await bad.next('error')).code).toBe('unauthorized');
    expect((await bad.waitClose())?.code).toBe(1008);

    const stranger = await newPatient(t);
    const s2 = await socket();
    s2.send({ type: 'join', token: stranger.token, appointmentId: f.appointmentId });
    expect((await s2.next('error')).code).toBe('not_found');

    const evil = await socket({ origin: 'https://evil.example' });
    expect((await evil.waitClose())?.code).toBe(1008);

    const early = await socket();
    early.send({ type: 'signal', data: { sdp: 'x' } });
    expect((await early.next('error')).code).toBe('bad_join');

    const denied = await t.admin.query(`select count(*)::int as n from audit_records where action = 'voice.join' and result = 'denied' and resource_id = $1`, [f.appointmentId]);
    expect(denied.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});

describe('signaling and lifecycle', () => {
  it('the periodic re-check keeps a valid caller connected and drops a revoked session', async () => {
    const f = await liveFixture();
    const m = (await t.admin.query(`select s.id as sid, s.user_id, cm.tenant_id from auth_sessions s join clinic_memberships cm on cm.id = s.active_membership_id where cm.id = $1 order by s.created_at desc limit 1`, [f.th.id])).rows[0];
    const peer = { authSessionId: m.sid, ctx: { tenantId: m.tenant_id, userId: m.user_id, membershipId: f.th.id, role: 'therapist' as const } };
    expect(await stillAuthorized(t.deps, peer)).toBe(true);
    await t.admin.query(`update auth_sessions set revoked_at = now(), revoke_reason = 'logout' where id = $1`, [m.sid]);
    expect(await stillAuthorized(t.deps, peer)).toBe(false);
  });


  it('relays signals only between the two parties and drives the appointment through the session', async () => {
    const f = await liveFixture();
    const th = await joined(f.th.s, f.appointmentId);
    expect(th.j).toMatchObject({ role: 'therapist', peerPresent: false, recordingState: 'off' });
    const pt = await joined(f.p, f.appointmentId);
    expect(pt.sessionId).toBe(th.sessionId);
    expect(pt.j.peerPresent).toBe(true);
    expect((await th.c.next('peer')).present).toBe(true);

    th.c.send({ type: 'signal', data: { sdp: { type: 'offer', sdp: 'v=0 test' } } });
    expect((await pt.c.next('signal')).data).toEqual({ sdp: { type: 'offer', sdp: 'v=0 test' } });
    pt.c.send({ type: 'signal', data: { candidate: { candidate: 'candidate:1' } } });
    expect((await th.c.next('signal')).data).toEqual({ candidate: { candidate: 'candidate:1' } });
    expect(th.c.inbox.filter((m) => m.type === 'signal')).toHaveLength(0); // no echo to the sender

    // The patient was told (in-app + SMS fallback) that the therapist is waiting.
    const n = await t.admin.query(`select channel from notifications where kind = 'voice_session_ready' and appointment_id = $1 order by channel`, [f.appointmentId]);
    expect(n.rows.map((r) => r.channel)).toEqual(['in_app', 'sms']);

    th.c.send({ type: 'media', state: 'connected' });
    await new Promise((r) => setTimeout(r, 300));
    expect((await t.admin.query(`select status from appointments where id = $1`, [f.appointmentId])).rows[0].status).toBe('in_progress');

    // A second tab of the same person replaces the first.
    const pt2 = await joined(f.p, f.appointmentId);
    expect((await pt.c.waitClose())?.code).toBe(4000);

    expect((await api(t, f.p).post(`/voice/sessions/${th.sessionId}/end`)).statusCode).toBe(403); // patient cannot end for both
    const end = await api(t, f.th.s).post(`/voice/sessions/${th.sessionId}/end`);
    expect(end.json().data).toMatchObject({ appointmentStatus: 'completed', caseId: f.caseId });
    expect((await pt2.c.next('ended')).reason).toBe('therapist_ended');
    expect((await t.admin.query(`select status from appointments where id = $1`, [f.appointmentId])).rows[0].status).toBe('completed');

    const again = await socket();
    again.send({ type: 'join', token: f.p.token, appointmentId: f.appointmentId });
    expect((await again.next('error')).code).toBe('not_bookable_status');

    const ev = await t.admin.query(`select event from voice_session_events where voice_session_id = $1 order by id`, [th.sessionId]);
    expect(ev.rows.map((r) => r.event)).toEqual(expect.arrayContaining(['joined', 'media_connected', 'ended']));
    await expect(t.admin.query(`delete from voice_session_events where voice_session_id = $1`, [th.sessionId])).rejects.toThrow(/append-only/);
  });

  it('sessions past their window are ended by the worker sweep', async () => {
    const f = await liveFixture();
    const th = await joined(f.th.s, f.appointmentId);
    await t.admin.query(`update appointments set period = tstzrange(now() - interval '3 hours', now() - interval '2 hours') where id = $1`, [f.appointmentId]);
    await t.pool.query(`select app.end_overdue_voice_sessions(15)`);
    const s = await t.admin.query(`select status, ended_reason from voice_sessions where id = $1`, [th.sessionId]);
    expect(s.rows[0]).toEqual({ status: 'ended', ended_reason: 'time_over' });
  });
});

describe('recording', () => {
  async function liveSession() {
    const f = await liveFixture();
    const th = await joined(f.th.s, f.appointmentId);
    const pt = await joined(f.p, f.appointmentId);
    th.c.send({ type: 'media', state: 'connected' });
    await new Promise((r) => setTimeout(r, 300));
    const tenant = (await t.admin.query(`select tenant_id from appointments where id = $1`, [f.appointmentId])).rows[0].tenant_id;
    return { ...f, th: { ...f.th, ws: th }, pt, sessionId: th.sessionId, tenant };
  }
  const chunk = (n: number) => Buffer.from(`fake-opus-audio-${n}-`.repeat(50));
  const upload = (s: Session, rid: string, seq: number, data: Buffer, sha = createHash('sha256').update(data).digest('hex')) =>
    t.app.inject({ method: 'POST', url: `/api/v1/voice/recordings/${rid}/chunks/${seq}`, payload: data,
      headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha } });

  it('is off unless the clinic allows it, and needs the patient consent and in-session acceptance', async () => {
    const f = await liveSession();
    const base = `/voice/sessions/${f.sessionId}/recording`;
    // Tests share the clinic and run in file order; another file (ai.test) may leave the flag on, so start from "off".
    await t.admin.query(`update clinic_settings set recording_enabled = false where tenant_id = $1`, [f.tenant]);
    expect((await api(t, f.th.s).post(`${base}/request`)).statusCode).toBe(403); // flag off: no recording request
    await t.admin.query(`update clinic_settings set recording_enabled = true where tenant_id = $1`, [f.tenant]);
    expect((await api(t, f.p).post(`${base}/request`)).statusCode).toBe(403); // patient cannot ask
    expect((await api(t, f.th.s).post(`${base}/request`)).statusCode).toBe(200);
    expect((await f.pt.c.next('recording')).state).toBe('requested');
    expect((await api(t, f.th.s).post(`/voice/sessions/${f.sessionId}/recordings`, { mimeType: 'audio/webm' })).statusCode).toBe(403); // not accepted yet
    expect((await api(t, f.th.s).post(`${base}/respond`, { accept: true })).statusCode).toBe(404); // therapist cannot accept for the patient
    const noConsent = await api(t, f.p).post(`${base}/respond`, { accept: true });
    expect(noConsent.json().error.code).toBe('CONSENT_REQUIRED');
    await consent(f.p, 'recording');
    expect((await api(t, f.p).post(`${base}/respond`, { accept: true })).json().data.recordingState).toBe('recording');
    expect((await f.th.ws.c.next('recording')).state).toBe('requested');
    expect((await f.th.ws.c.next('recording')).state).toBe('recording');
    await t.admin.query(`update clinic_settings set recording_enabled = false where tenant_id = $1`, [f.tenant]);
  });

  it('chunks are verified, encrypted at rest, and only a complete, finalised recording becomes available', async () => {
    const f = await liveSession();
    const base = `/voice/sessions/${f.sessionId}/recording`;
    await t.admin.query(`update clinic_settings set recording_enabled = true where tenant_id = $1`, [f.tenant]);
    await consent(f.p, 'recording');
    await api(t, f.th.s).post(`${base}/request`);
    await api(t, f.p).post(`${base}/respond`, { accept: true });
    const rid = (await api(t, f.th.s).post(`/voice/sessions/${f.sessionId}/recordings`, { mimeType: 'audio/webm' })).json().data.id as string;

    expect((await upload(f.p, rid, 0, chunk(0))).statusCode).toBe(403); // patients never upload
    expect((await upload(f.th.s, rid, 0, chunk(0), 'ab'.repeat(32))).statusCode).toBe(422); // checksum mismatch
    expect((await upload(f.th.s, rid, 0, chunk(0))).statusCode).toBe(201);
    expect((await upload(f.th.s, rid, 0, chunk(0))).statusCode).toBe(409); // immutable
    expect((await upload(f.th.s, rid, 2, chunk(2))).statusCode).toBe(201);
    expect((await api(t, f.th.s).post(`/voice/recordings/${rid}/finalize`, { chunkCount: 3 })).statusCode).toBe(409); // still recording
    expect((await api(t, f.p).post(`${base}/stop`)).statusCode).toBe(200); // either party can stop
    expect((await f.th.ws.c.next('recording')).state).toBe('requested');
    expect((await api(t, f.th.s).post(`/voice/recordings/${rid}/finalize`, { chunkCount: 3 })).statusCode).toBe(409); // chunk 1 missing
    expect((await upload(f.th.s, rid, 1, chunk(1))).statusCode).toBe(201); // trailing chunk after stop
    expect((await api(t, f.th.s).post(`/voice/recordings/${rid}/finalize`, { chunkCount: 3 })).json().data.status).toBe('available');

    // At rest: ciphertext only, bound to its row; decrypts back to the original audio.
    const store = t.deps.objectStore as MemoryObjectStore;
    const key = `${f.tenant}/${rid}/1`;
    const sealed = store.objects.get(key)!;
    expect(sealed.includes(Buffer.from('fake-opus-audio'))).toBe(false);
    const thUser = (await t.admin.query(`select user_id from clinic_memberships where id = $1`, [f.th.id])).rows[0].user_id;
    const plain = await withTx(t.pool, { tenantId: f.tenant, userId: thUser, membershipId: f.th.id }, (c) =>
      t.deps.fieldCrypto.decryptBytes(c, { tenantId: f.tenant, table: 'recording_chunks', column: 'data', rowId: `${rid}:1` }, sealed));
    expect(plain.equals(chunk(1))).toBe(true);

    // The patient's database context cannot see recordings at all.
    const pm = (await t.admin.query(`select patient_membership_id as m from voice_sessions where id = $1`, [f.sessionId])).rows[0].m;
    const pu = (await t.admin.query(`select user_id from clinic_memberships where id = $1`, [pm])).rows[0].user_id;
    const seen = await withTx(t.pool, { tenantId: f.tenant, userId: pu, membershipId: pm }, (c) => c.query(`select count(*)::int as n from recordings`));
    expect(seen.rows[0].n).toBe(0);
    await t.admin.query(`update clinic_settings set recording_enabled = false where tenant_id = $1`, [f.tenant]);
  });

  it('a recording not finalised before the session ends is marked incomplete', async () => {
    const f = await liveSession();
    const base = `/voice/sessions/${f.sessionId}/recording`;
    await t.admin.query(`update clinic_settings set recording_enabled = true where tenant_id = $1`, [f.tenant]);
    await consent(f.p, 'recording');
    await api(t, f.th.s).post(`${base}/request`);
    await api(t, f.p).post(`${base}/respond`, { accept: true });
    const rid = (await api(t, f.th.s).post(`/voice/sessions/${f.sessionId}/recordings`, { mimeType: 'audio/webm' })).json().data.id as string;
    await upload(f.th.s, rid, 0, chunk(0));
    await api(t, f.th.s).post(`/voice/sessions/${f.sessionId}/end`);
    expect((await t.admin.query(`select status from recordings where id = $1`, [rid])).rows[0].status).toBe('incomplete');
    expect((await api(t, f.th.s).post(`/voice/recordings/${rid}/finalize`, { chunkCount: 1 })).statusCode).toBe(409);
    await t.admin.query(`update clinic_settings set recording_enabled = false where tenant_id = $1`, [f.tenant]);
  });
});
