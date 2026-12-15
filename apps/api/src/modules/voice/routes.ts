import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import type { Deps } from '../../lib/types.ts';
import { audit } from '../audit/audit.ts';
import { resolveToken } from '../auth/session.ts';
import { CURRENT_POLICY_VERSIONS } from '../consent/routes.ts';
import { notify } from '../notifications/service.ts';
import { lockAppointment, transition } from '../scheduling/core.ts';
import { enqueue, GateError } from '../ai/pipeline.ts';
import { authorizeVoice, hasConsent, iceConfig, windowOf, type VoiceCtx } from './authorize.ts';

type Party = 'patient' | 'therapist';
interface Peer { ws: WebSocket; ctx: VoiceCtx; sessionId: string; authSessionId: string }
interface Room { patient?: Peer; therapist?: Peer; closeTimer?: NodeJS.Timeout; appointmentId: string }

const MAX_SIGNAL_BYTES = 32 * 1024;
const MAX_MSGS_PER_10S = 120;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;

/** In-process room registry (single API instance for the MVP; multi-instance needs a shared pub/sub). */
export class VoiceRooms {
  readonly rooms = new Map<string, Room>();
  send(p: Peer | undefined, msg: unknown) {
    if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }
  broadcast(sessionId: string, msg: unknown) {
    const r = this.rooms.get(sessionId);
    if (r) { this.send(r.patient, msg); this.send(r.therapist, msg); }
  }
  close(sessionId: string, reason: string) {
    const r = this.rooms.get(sessionId);
    if (!r) return;
    this.broadcast(sessionId, { type: 'ended', reason });
    clearTimeout(r.closeTimer);
    r.patient?.ws.close(1000, 'ended');
    r.therapist?.ws.close(1000, 'ended');
    this.rooms.delete(sessionId);
  }
}

async function event(c: pg.PoolClient, tenantId: string, sessionId: string, role: Party | 'system', ev: string) {
  await c.query(`insert into voice_session_events (tenant_id, voice_session_id, actor_role, event) values ($1,$2,$3,$4)`,
    [tenantId, sessionId, role, ev]);
}

/** Session revocation, suspension or a closed clinic must end an open connection too. */
export async function stillAuthorized(deps: Deps, p: Pick<Peer, 'ctx' | 'authSessionId'>): Promise<boolean> {
  // Through withTx so RLS sees the caller (the bare pool would see no rows and drop every call).
  const r = await withTx(deps.pool, p.ctx, (c) => c.query(
    `select 1 from auth_sessions s join clinic_memberships m on m.id = $3 join tenants t on t.id = m.tenant_id
      where s.id = $1 and s.user_id = $2 and s.revoked_at is null and s.idle_expires_at > now() and s.absolute_expires_at > now()
        and m.user_id = $2 and m.status = 'active' and t.status in ('active','trial')`,
    [p.authSessionId, p.ctx.userId, p.ctx.membershipId]));
  return (r.rowCount ?? 0) > 0;
}

export async function voiceRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const rooms = new VoiceRooms();
  app.decorate('voiceRooms', rooms);
  app.addHook('onClose', async () => { for (const id of [...rooms.rooms.keys()]) rooms.close(id, 'server_shutdown'); });

  const J = { preHandler: requirePermission('voice.join') };
  const R = { preHandler: requirePermission('voice.record') };
  const IdParams = z.object({ id: z.string().uuid() });

  // Raw audio chunks for recordings.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_CHUNK_BYTES },
    (_req, body, done) => done(null, body));

  // ---- Join information (waiting room) ---------------------------------------------------------
  app.get('/voice/appointments/:id', J, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    return withTx(deps.pool, ctx, async (c) => {
      const a = await authorizeVoice(c, ctx, id);
      if (!a.ok && a.reason === 'not_found') throw Errors.notFound();
      const appt = a.appt!;
      const settings = await c.query<{ recording_enabled: boolean }>(`select recording_enabled from clinic_settings where tenant_id = $1`, [ctx.tenantId]);
      const { opensAt, closesAt } = windowOf(appt);
      return ok({
        appointmentId: appt.id, role: ctx.role, start: appt.start, end: appt.end, opensAt, closesAt,
        canJoin: a.ok, reason: a.ok ? null : a.reason,
        session: a.ok && a.session ? { id: a.session.id, status: a.session.status, recordingState: a.session.recording_state } : null,
        recordingAvailable: settings.rows[0]?.recording_enabled ?? false,
        patientRecordingConsent: ctx.role === 'patient' ? await hasConsent(c, ctx, 'recording') : null,
        ...(a.ok ? iceConfig(deps.config, appt.id) : { iceServers: [], iceTransportPolicy: 'all' }),
      });
    });
  });

  // ---- Signaling WebSocket ---------------------------------------------------------------------
  // The access token arrives in the first message (never in the URL, which ends up in logs).
  app.get('/voice/ws', { websocket: true }, (ws: WebSocket, req: FastifyRequest) => {
    const origin = req.headers.origin;
    if (origin && origin !== deps.config.WEB_ORIGIN) { ws.close(1008, 'origin'); return; }
    let peer: Peer | null = null;
    let count = 0;
    const windowTimer = setInterval(() => { count = 0; }, 10_000);
    const authTimer = setTimeout(() => { if (!peer) ws.close(1008, 'auth timeout'); }, 10_000);
    const recheck = setInterval(async () => {
      if (peer && !(await stillAuthorized(deps, peer).catch(() => false))) ws.close(1008, 'unauthorized');
    }, 60_000);
    const fail = (code: string) => { try { ws.send(JSON.stringify({ type: 'error', code })); } finally { ws.close(1008, code); } };

    ws.on('message', async (raw: Buffer, isBinary: boolean) => {
      if (isBinary || ++count > MAX_MSGS_PER_10S) return ws.close(1008, 'rate');
      let msg: { type?: string; [k: string]: unknown };
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return ws.close(1003, 'json'); }

      if (!peer) {
        if (msg.type !== 'join' || typeof msg.token !== 'string' || typeof msg.appointmentId !== 'string'
            || !/^[0-9a-f-]{36}$/i.test(msg.appointmentId)) return fail('bad_join');
        try {
          peer = await join(msg.token, msg.appointmentId);
          if (!peer) return; // join() already failed the socket
        } catch { return fail('server_error'); }
        clearTimeout(authTimer);
        return;
      }
      const room = rooms.rooms.get(peer.sessionId);
      if (!room) return ws.close(1000, 'ended');
      const role = peer.ctx.role as Party;
      const other = role === 'patient' ? room.therapist : room.patient;
      switch (msg.type) {
        case 'signal': {
          // Relay SDP/ICE only to the other party of this session; never stored or logged.
          const data = JSON.stringify(msg.data ?? null);
          if (data.length > MAX_SIGNAL_BYTES) return ws.close(1009, 'too big');
          return rooms.send(other, { type: 'signal', data: msg.data });
        }
        case 'media': {
          if (msg.state !== 'connected' && msg.state !== 'interrupted') return;
          await mediaState(peer, msg.state).catch((e) => req.log.error({ err: { type: (e as Error).name } }, 'voice media state'));
          return;
        }
        case 'ping': return rooms.send(peer, { type: 'pong' });
        default: return ws.close(1003, 'type');
      }
    });

    ws.on('close', async () => {
      clearInterval(windowTimer); clearInterval(recheck); clearTimeout(authTimer);
      if (!peer) return;
      const room = rooms.rooms.get(peer.sessionId);
      const role = peer.ctx.role as Party;
      if (room && room[role] === peer) {
        delete room[role];
        rooms.send(role === 'patient' ? room.therapist : room.patient, { type: 'peer', present: false });
        if (!room.patient && !room.therapist) { clearTimeout(room.closeTimer); rooms.rooms.delete(peer.sessionId); }
      }
      await withTx(deps.pool, peer.ctx, async (c) => {
        const s = await c.query<{ status: string }>(`select status from voice_sessions where id = $1`, [peer!.sessionId]);
        if (s.rows[0] && s.rows[0].status !== 'ended') {
          await event(c, peer!.ctx.tenantId, peer!.sessionId, role, 'left');
          await c.query(`update voice_sessions set status = case when status = 'active' then 'interrupted' else status end where id = $1`, [peer!.sessionId]);
        }
      }).catch(() => {});
    });

    async function join(token: string, appointmentId: string): Promise<Peer | null> {
      const auth = await resolveToken(deps, token);
      const m = auth?.membership;
      if (!auth || !m || m.status !== 'active' || !['active', 'trial'].includes(m.tenantStatus) || !['patient', 'therapist'].includes(m.role)) {
        fail('unauthorized'); return null;
      }
      const ctx: VoiceCtx = { tenantId: m.tenantId, userId: auth.userId, membershipId: m.id, role: m.role };
      const result = await withTx(deps.pool, ctx, async (c) => {
        const a = await authorizeVoice(c, ctx, appointmentId);
        if (!a.ok) {
          await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'voice.join',
            resourceType: 'appointment', resourceId: appointmentId, result: 'denied', reason: a.reason, correlationId: req.id });
          return { denied: a.reason };
        }
        let session = a.session;
        if (!session) {
          const ins = await c.query(
            `insert into voice_sessions (tenant_id, appointment_id, patient_membership_id, therapist_membership_id)
             values ($1,$2,$3,$4) on conflict (appointment_id) do nothing
             returning id, status, recording_state, first_connected_at, recording_consent_version`,
            [ctx.tenantId, a.appt.id, a.appt.patient_membership_id, a.appt.therapist_membership_id]);
          session = ins.rows[0] ?? (await c.query(
            `select id, status, recording_state, first_connected_at, recording_consent_version from voice_sessions where appointment_id = $1`, [a.appt.id])).rows[0];
        }
        await event(c, ctx.tenantId, session!.id, ctx.role as Party, 'joined');
        if (ctx.role === 'therapist') {
          const joinedBefore = await c.query(`select count(*)::int as n from voice_session_events where voice_session_id = $1 and actor_role = 'therapist' and event = 'joined'`, [session!.id]);
          if (joinedBefore.rows[0].n === 1) {
            // SMS fallback for platforms without reliable web push (iOS): "your therapist is waiting".
            const u = await c.query<{ user_id: string }>(`select user_id from clinic_memberships where id = $1`, [a.appt.patient_membership_id]);
            await notify(c, { tenantId: ctx.tenantId, userId: u.rows[0]!.user_id, kind: 'voice_session_ready', appointmentId: a.appt.id, channel: 'in_app' });
            await notify(c, { tenantId: ctx.tenantId, userId: u.rows[0]!.user_id, kind: 'voice_session_ready', appointmentId: a.appt.id, channel: 'sms' });
          }
        }
        await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'voice.join',
          resourceType: 'voice_session', resourceId: session!.id, patientId: a.appt.patient_membership_id, result: 'success', correlationId: req.id });
        return { session: session!, closesAt: windowOf(a.appt).closesAt };
      });
      if ('denied' in result) { fail(result.denied!); return null; }

      const p: Peer = { ws, ctx, sessionId: result.session.id, authSessionId: auth.sessionId };
      let room = rooms.rooms.get(p.sessionId);
      if (!room) {
        room = { appointmentId };
        rooms.rooms.set(p.sessionId, room);
        room.closeTimer = setTimeout(() => rooms.close(p.sessionId, 'time_over'), Math.max(0, result.closesAt.getTime() - Date.now()));
      }
      const role = ctx.role as Party;
      const previous = room[role];
      room[role] = p;
      if (previous && previous !== p) previous.ws.close(4000, 'replaced'); // same person rejoined (new tab/device)
      const other = role === 'patient' ? room.therapist : room.patient;
      rooms.send(p, { type: 'joined', sessionId: p.sessionId, role, peerPresent: !!other, recordingState: result.session.recording_state });
      rooms.send(other, { type: 'peer', present: true });
      return p;
    }

    async function mediaState(p: Peer, state: 'connected' | 'interrupted') {
      await withTx(deps.pool, p.ctx, async (c) => {
        const s = await c.query<{ status: string; first_connected_at: Date | null; appointment_id: string }>(
          `select status, first_connected_at, appointment_id from voice_sessions where id = $1 for update`, [p.sessionId]);
        const row = s.rows[0];
        if (!row || row.status === 'ended') return;
        const role = p.ctx.role as Party;
        if (state === 'connected') {
          await event(c, p.ctx.tenantId, p.sessionId, role, row.status === 'interrupted' ? 'media_restored' : 'media_connected');
          await c.query(`update voice_sessions set status = 'active', first_connected_at = coalesce(first_connected_at, now()) where id = $1`, [p.sessionId]);
          if (!row.first_connected_at) {
            // The session has really started: the appointment moves to "in progress".
            const a = await lockAppointment(c, row.appointment_id);
            if (a && (a.status === 'confirmed' || a.status === 'checked_in')) {
              await transition(c, a, 'in_progress', { userId: p.ctx.userId, role: p.ctx.role });
            }
          }
        } else if (row.status === 'active') {
          await event(c, p.ctx.tenantId, p.sessionId, role, 'media_interrupted');
          await c.query(`update voice_sessions set status = 'interrupted' where id = $1`, [p.sessionId]);
        }
      });
    }
  });

  // ---- End (therapist) → post-session --------------------------------------------------------
  app.post('/voice/sessions/:id/end', R, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const out = await withTx(deps.pool, ctx, async (c) => {
      const s = await c.query<{ status: string; appointment_id: string; therapist_membership_id: string; patient_membership_id: string }>(
        `select status, appointment_id, therapist_membership_id, patient_membership_id from voice_sessions where id = $1 for update`, [id]);
      const row = s.rows[0];
      if (!row || row.therapist_membership_id !== ctx.membershipId) throw Errors.notFound();
      if (row.status === 'ended') throw Errors.conflict();
      await c.query(
        `update voice_sessions set status = 'ended', ended_at = now(), ended_reason = 'therapist_ended',
                recording_state = case when recording_state in ('requested','recording') then 'stopped' else recording_state end
          where id = $1`, [id]);
      // A recording that was not finalised before the end is never treated as valid.
      await c.query(`update recordings set status = 'incomplete' where voice_session_id = $1 and status = 'recording'`, [id]);
      await event(c, ctx.tenantId, id, 'therapist', 'ended');
      const a = await lockAppointment(c, row.appointment_id);
      if (a?.status === 'in_progress') await transition(c, a, 'completed', { userId: ctx.userId, role: ctx.role });
      const tc = await c.query<{ id: string }>(
        `select tc.id from therapy_cases tc join appointments a on a.care_relationship_id = tc.care_relationship_id where a.id = $1`, [row.appointment_id]);
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'voice.end',
        resourceType: 'voice_session', resourceId: id, patientId: row.patient_membership_id, result: 'success', correlationId: req.id, ip: req.ip });
      return { appointmentId: row.appointment_id, caseId: tc.rows[0]?.id ?? null, appointmentStatus: a?.status === 'in_progress' ? 'completed' : a?.status };
    });
    rooms.close(id, 'therapist_ended');
    return ok(out);
  });

  // ---- Recording: therapist asks, patient explicitly accepts in the session, either can stop ----
  async function lockSession(c: pg.PoolClient, id: string) {
    const r = await c.query<{ id: string; status: string; recording_state: string; appointment_id: string; tenant_id: string;
      patient_membership_id: string; therapist_membership_id: string; recording_consent_version: string | null }>(
      `select id, status, recording_state, appointment_id, tenant_id, patient_membership_id, therapist_membership_id, recording_consent_version
         from voice_sessions where id = $1 for update`, [id]);
    if (!r.rows[0]) throw Errors.notFound(); // RLS: parties only
    return r.rows[0];
  }
  const auditRec = (c: pg.PoolClient, req: FastifyRequest, ctx: ReturnType<typeof tenantCtx>, action: string, id: string, patientId: string, result: 'success' | 'denied' = 'success', reason?: string) =>
    audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action, resourceType: 'voice_session', resourceId: id,
      patientId, result, reason, correlationId: req.id, ip: req.ip });

  app.post('/voice/sessions/:id/recording/request', R, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    await withTx(deps.pool, ctx, async (c) => {
      const s = await lockSession(c, id);
      if (s.therapist_membership_id !== ctx.membershipId) throw Errors.notFound();
      const flag = await c.query<{ recording_enabled: boolean }>(`select recording_enabled from clinic_settings where tenant_id = $1`, [ctx.tenantId]);
      if (!flag.rows[0]?.recording_enabled) throw Errors.forbidden(); // tenant policy does not allow recording
      if (s.status !== 'active' && s.status !== 'interrupted') throw Errors.conflict('The session is not live');
      if (!['off', 'stopped'].includes(s.recording_state)) throw Errors.conflict();
      await c.query(`update voice_sessions set recording_state = 'requested' where id = $1`, [id]);
      await event(c, ctx.tenantId, id, 'therapist', 'recording_requested');
      await auditRec(c, req, ctx, 'voice.recording.request', id, s.patient_membership_id);
    });
    rooms.broadcast(id, { type: 'recording', state: 'requested' });
    return ok({ id, recordingState: 'requested' });
  });

  app.post('/voice/sessions/:id/recording/respond', J, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(z.object({ accept: z.boolean() }), req.body);
    const state = await withTx(deps.pool, ctx, async (c) => {
      const s = await lockSession(c, id);
      if (s.patient_membership_id !== ctx.membershipId) throw Errors.notFound();
      if (s.recording_state !== 'requested') throw Errors.conflict();
      if (b.accept && !(await hasConsent(c, ctx, 'recording'))) {
        await auditRec(c, req, ctx, 'voice.recording.accept', id, s.patient_membership_id, 'denied', 'CONSENT_REQUIRED');
        throw Errors.consentRequired(); // the account-level recording consent must be granted first
      }
      const next = b.accept ? 'recording' : 'off';
      await c.query(`update voice_sessions set recording_state = $2, recording_consent_version = case when $2 = 'recording' then $3 else recording_consent_version end where id = $1`,
        [id, next, CURRENT_POLICY_VERSIONS.recording]);
      await event(c, ctx.tenantId, id, 'patient', b.accept ? 'recording_accepted' : 'recording_declined');
      await auditRec(c, req, ctx, b.accept ? 'voice.recording.accept' : 'voice.recording.decline', id, s.patient_membership_id);
      return next;
    });
    rooms.broadcast(id, { type: 'recording', state });
    return ok({ id, recordingState: state });
  });

  app.post('/voice/sessions/:id/recording/stop', J, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    await withTx(deps.pool, ctx, async (c) => {
      const s = await lockSession(c, id);
      if (!['requested', 'recording'].includes(s.recording_state)) throw Errors.conflict();
      await c.query(`update voice_sessions set recording_state = 'stopped' where id = $1`, [id]);
      await event(c, ctx.tenantId, id, ctx.role as Party, 'recording_stopped');
      await auditRec(c, req, ctx, 'voice.recording.stop', id, s.patient_membership_id);
    });
    rooms.broadcast(id, { type: 'recording', state: 'stopped' });
    return ok({ id, recordingState: 'stopped' });
  });

  // The therapist's browser records (both voices mixed) and uploads encrypted-at-rest chunks.
  app.post('/voice/sessions/:id/recordings', R, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(z.object({ mimeType: z.enum(['audio/webm', 'audio/ogg', 'audio/mp4']) }), req.body);
    const rec = await withTx(deps.pool, ctx, async (c) => {
      const s = await lockSession(c, id);
      if (s.therapist_membership_id !== ctx.membershipId) throw Errors.notFound();
      if (s.recording_state !== 'recording' || !s.recording_consent_version) throw Errors.forbidden(); // no consent → no recording
      const tc = await c.query<{ id: string }>(
        `select tc.id from therapy_cases tc join appointments a on a.care_relationship_id = tc.care_relationship_id where a.id = $1`, [s.appointment_id]);
      const r = await c.query<{ id: string }>(
        `insert into recordings (tenant_id, voice_session_id, therapy_case_id, mime_type, patient_consent_version) values ($1,$2,$3,$4,$5) returning id`,
        [ctx.tenantId, id, tc.rows[0]!.id, b.mimeType, s.recording_consent_version]);
      await auditRec(c, req, ctx, 'voice.recording.start', id, s.patient_membership_id);
      return r.rows[0]!;
    }).catch((e) => { if ((e as { code?: string }).code === '23505') throw Errors.conflict('A recording is already open'); throw e; });
    reply.code(201);
    return ok({ id: rec.id });
  });

  app.post('/voice/recordings/:id/chunks/:seq', { ...R, bodyLimit: MAX_CHUNK_BYTES }, async (req, reply) => {
    const ctx = tenantCtx(req);
    const { id, seq } = parse(z.object({ id: z.string().uuid(), seq: z.coerce.number().int().min(0).max(100_000) }), req.params);
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) throw Errors.unprocessable('Binary audio chunk expected');
    const claimed = String(req.headers['x-chunk-sha256'] ?? '');
    const actual = createHash('sha256').update(body).digest();
    if (!/^[0-9a-f]{64}$/.test(claimed) || !actual.equals(Buffer.from(claimed, 'hex'))) throw Errors.unprocessable('Chunk checksum mismatch');
    await withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ status: string; recording_state: string }>(
        `select r.status, v.recording_state from recordings r join voice_sessions v on v.id = r.voice_session_id where r.id = $1 for update of r`, [id]);
      const row = r.rows[0];
      if (!row) throw Errors.notFound(); // RLS: therapist of the case only
      // Chunks are accepted while recording, and the last ones right after a stop.
      if (row.status !== 'recording' || !['recording', 'stopped'].includes(row.recording_state)) throw Errors.conflict('Recording is closed');
      const key = `${ctx.tenantId}/${id}/${seq}`;
      const sealed = await deps.fieldCrypto.encryptBytes(c, { tenantId: ctx.tenantId, table: 'recording_chunks', column: 'data', rowId: `${id}:${seq}` }, body);
      await c.query(`insert into recording_chunks (recording_id, tenant_id, seq, bytes, sha256, object_key) values ($1,$2,$3,$4,$5,$6)`,
        [id, ctx.tenantId, seq, body.length, actual, key]);
      await c.query(`update recordings set chunk_count = chunk_count + 1, total_bytes = total_bytes + $2 where id = $1`, [id, body.length]);
      await deps.objectStore.put(key, sealed); // last: a failed DB insert leaves no object behind
    }).catch((e) => { if ((e as { code?: string }).code === '23505') throw Errors.conflict('Chunk already uploaded'); throw e; });
    reply.code(201);
    return ok({ id, seq });
  });

  app.post('/voice/recordings/:id/finalize', R, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(IdParams, req.params);
    const b = parse(z.object({ chunkCount: z.number().int().min(1).max(100_000) }), req.body);
    return withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ status: string; chunk_count: number; recording_state: string }>(
        `select r.status, r.chunk_count, v.recording_state from recordings r join voice_sessions v on v.id = r.voice_session_id where r.id = $1 for update of r`, [id]);
      const row = r.rows[0];
      if (!row) throw Errors.notFound();
      if (row.status !== 'recording') throw Errors.conflict();
      if (row.recording_state !== 'stopped') throw Errors.conflict('Stop the recording first');
      // Valid only if every chunk 0..n-1 is present: an incomplete file is never registered as valid.
      const seqs = await c.query<{ n: number; max: number | null }>(`select count(*)::int as n, max(seq) as max from recording_chunks where recording_id = $1`, [id]);
      if (row.chunk_count !== b.chunkCount || seqs.rows[0]!.n !== b.chunkCount || seqs.rows[0]!.max !== b.chunkCount - 1) {
        throw Errors.conflict('Recording is missing chunks');
      }
      await c.query(`update recordings set status = 'available', finalized_at = now() where id = $1`, [id]);
      // Transcription starts automatically when the clinic and the patient allow it; otherwise nothing happens.
      const rc = await c.query<{ therapy_case_id: string; appointment_id: string }>(
        `select r.therapy_case_id, v.appointment_id from recordings r join voice_sessions v on v.id = r.voice_session_id where r.id = $1`, [id]);
      const sttJob = await enqueue(c, deps, ctx, { kind: 'stt', caseId: rc.rows[0]!.therapy_case_id, recordingId: id, appointmentId: rc.rows[0]!.appointment_id, correlationId: req.id })
        .catch((e) => { if (e instanceof GateError) return null; throw e; });
      await audit(c, { tenantId: ctx.tenantId, actorUserId: ctx.userId, actorRole: ctx.role, action: 'voice.recording.finalize',
        resourceType: 'recording', resourceId: id, result: 'success', correlationId: req.id, ip: req.ip });
      return ok({ id, status: 'available', sttJob });
    });
  });
}

declare module 'fastify' {
  interface FastifyInstance { voiceRooms: VoiceRooms }
}
