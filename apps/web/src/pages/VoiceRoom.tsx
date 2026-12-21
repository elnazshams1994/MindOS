import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { getAccessToken, request, uploadBinary } from '../lib/api';
import { fmtDateTime, fmtTime } from '../lib/format';

interface Info {
  appointmentId: string; role: 'patient' | 'therapist'; start: string; end: string; opensAt: string; closesAt: string;
  canJoin: boolean; reason: string | null; recordingAvailable: boolean; patientRecordingConsent: boolean | null;
  session: { id: string; status: string; recordingState: string } | null;
  iceServers: RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy;
}
type Phase = 'loading' | 'blocked' | 'lobby' | 'waiting' | 'connecting' | 'active' | 'interrupted' | 'ended';
type Quality = 'good' | 'fair' | 'poor' | null;
type RecState = 'off' | 'requested' | 'recording' | 'stopped';

const reasonText: Record<string, string> = {
  too_early: 'هنوز زمان ورود نرسیده است.', too_late: 'زمان این جلسه گذشته است.', not_online: 'این نوبت حضوری است.',
  not_bookable_status: 'این نوبت فعال نیست.', care_inactive: 'رابطه‌ی درمانی فعال نیست.', session_ended: 'این جلسه پایان یافته است.',
  voice_consent_required: 'برای جلسه‌ی صوتی، رضایت شما لازم است.', not_found: 'جلسه پیدا نشد.',
};
const phaseText: Record<Phase, string> = {
  loading: 'در حال آماده‌سازی…', blocked: '', lobby: 'آماده‌ی ورود', waiting: 'منتظر ورود طرف مقابل…', connecting: 'در حال اتصال…',
  active: 'جلسه در جریان است', interrupted: 'اتصال قطع شد؛ در حال اتصال دوباره…', ended: 'جلسه پایان یافت',
};
const qualityText: Record<string, string> = { good: 'کیفیت اتصال: خوب', fair: 'کیفیت اتصال: متوسط', poor: 'کیفیت اتصال: ضعیف' };

export function VoiceRoom({ appointmentId, onExit, onOpenCase }: { appointmentId: string; onExit: () => void; onOpenCase?: (caseId: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState('');
  const [muted, setMuted] = useState(false);
  const [quality, setQuality] = useState<Quality>(null);
  const [level, setLevel] = useState(0);
  const [rec, setRec] = useState<RecState>('off');
  const [ended, setEnded] = useState<{ reason: string; caseId?: string | null } | null>(null);

  const local = useRef<MediaStream | null>(null);
  const pc = useRef<RTCPeerConnection | null>(null);
  const ws = useRef<WebSocket | null>(null);
  const sessionId = useRef<string | null>(null);
  const pending = useRef<RTCIceCandidateInit[]>([]);
  const audioEl = useRef<HTMLAudioElement>(null);
  const remote = useRef<MediaStream | null>(null);
  const closing = useRef(false);
  const retry = useRef(0);
  const recorder = useRef<Recorder | null>(null);

  const load = useCallback(async () => {
    const i = await request<Info>('GET', `/voice/appointments/${appointmentId}`);
    setInfo(i);
    setPhase(i.canJoin ? 'lobby' : 'blocked');
    return i;
  }, [appointmentId]);
  useEffect(() => { load().catch((e) => { setError(e.message); setPhase('blocked'); }); }, [load]);

  // Cleanup on leave.
  useEffect(() => {
    closing.current = false; // StrictMode mounts, cleans up and mounts again
    return () => {
    closing.current = true;
    ws.current?.close(); pc.current?.close(); local.current?.getTracks().forEach((t) => t.stop());
    void recorder.current?.abort();
    };
  }, []);

  // Microphone level meter (waiting room check and during the call).
  useEffect(() => {
    if (!local.current || phase === 'blocked' || phase === 'loading') return;
    const ctx = new AudioContext();
    const an = ctx.createAnalyser(); an.fftSize = 512;
    ctx.createMediaStreamSource(local.current).connect(an);
    const buf = new Uint8Array(an.fftSize);
    let raf = 0;
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      setLevel(Math.min(1, peak / 64)); raf = requestAnimationFrame(tick);
    };
    tick();
    return () => { cancelAnimationFrame(raf); void ctx.close(); };
  }, [phase === 'lobby' || phase === 'blocked' || phase === 'loading' ? phase : 'call']); // eslint-disable-line react-hooks/exhaustive-deps

  const send = (m: unknown) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(m)); };

  function newPeer(i: Info) {
    pc.current?.close();
    const p = new RTCPeerConnection({ iceServers: i.iceServers, iceTransportPolicy: i.iceTransportPolicy });
    local.current!.getTracks().forEach((t) => p.addTrack(t, local.current!));
    p.ontrack = (e) => { remote.current = e.streams[0] ?? new MediaStream([e.track]); if (audioEl.current) audioEl.current.srcObject = remote.current; };
    p.onicecandidate = (e) => { if (e.candidate) send({ type: 'signal', data: { candidate: e.candidate.toJSON() } }); };
    p.onconnectionstatechange = () => {
      const s = p.connectionState;
      if (s === 'connected') { setPhase('active'); send({ type: 'media', state: 'connected' }); }
      else if (s === 'disconnected' || s === 'failed') {
        setPhase('interrupted'); send({ type: 'media', state: 'interrupted' });
        // The therapist side drives recovery with an ICE restart.
        if (i.role === 'therapist') setTimeout(() => { if (pc.current === p && p.connectionState !== 'connected') void offer(p, true); }, s === 'failed' ? 0 : 3000);
      } else if (s === 'connecting') setPhase((ph) => (ph === 'active' ? ph : 'connecting'));
    };
    pending.current = [];
    pc.current = p;
    return p;
  }
  async function offer(p: RTCPeerConnection, iceRestart = false) {
    const o = await p.createOffer({ iceRestart });
    await p.setLocalDescription(o);
    send({ type: 'signal', data: { sdp: p.localDescription } });
  }
  async function onSignal(i: Info, data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
    if (data.sdp) {
      let p = pc.current;
      if (data.sdp.type === 'offer') {
        if (!p || p.signalingState === 'closed') p = newPeer(i);
        await p.setRemoteDescription(data.sdp);
        await p.setLocalDescription(await p.createAnswer());
        send({ type: 'signal', data: { sdp: p.localDescription } });
      } else if (p) await p.setRemoteDescription(data.sdp);
      for (const c of pending.current.splice(0)) await pc.current?.addIceCandidate(c).catch(() => {});
    } else if (data.candidate) {
      const p = pc.current;
      if (p?.remoteDescription) await p.addIceCandidate(data.candidate).catch(() => {});
      else pending.current.push(data.candidate);
    }
  }

  function connect(i: Info) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const s = new WebSocket(`${proto}://${location.host}/api/v1/voice/ws`);
    ws.current = s;
    s.onopen = () => s.send(JSON.stringify({ type: 'join', token: getAccessToken(), appointmentId }));
    s.onmessage = async (ev) => {
      const m = JSON.parse(ev.data);
      switch (m.type) {
        case 'joined':
          retry.current = 0; sessionId.current = m.sessionId; setRec(m.recordingState);
          if (m.peerPresent) { setPhase('connecting'); if (i.role === 'therapist') await offer(newPeer(i)); }
          else setPhase('waiting');
          break;
        case 'peer':
          if (m.present) { setPhase('connecting'); if (i.role === 'therapist') await offer(newPeer(i)); }
          else { pc.current?.close(); pc.current = null; setQuality(null); setPhase('waiting'); }
          break;
        case 'signal': await onSignal(i, m.data).catch(() => {}); break;
        case 'recording': setRec(m.state); break;
        case 'ended': finish(m.reason); break;
        case 'error': setError(reasonText[m.code] ?? 'اتصال به جلسه ممکن نشد.'); closing.current = true; break;
      }
    };
    s.onclose = (ev) => {
      if (closing.current || ev.code === 4000) { if (ev.code === 4000) { setError('این جلسه در دستگاه یا زبانه‌ی دیگری باز شد.'); closing.current = true; } return; }
      // Signaling lost: keep the media if it still flows, and reconnect the socket with backoff.
      setPhase((ph) => (ph === 'ended' ? ph : 'interrupted'));
      const delay = Math.min(10_000, 1000 * 2 ** retry.current++);
      setTimeout(async () => {
        if (closing.current) return;
        try { const fresh = await request<Info>('GET', `/voice/appointments/${appointmentId}`); if (!fresh.canJoin) return finish(fresh.reason ?? 'time_over'); connect(fresh); }
        catch { connect(i); }
      }, delay);
    };
  }

  function finish(reason: string, caseId?: string | null) {
    closing.current = true;
    ws.current?.close(); pc.current?.close(); local.current?.getTracks().forEach((t) => t.stop());
    setEnded({ reason, caseId }); setPhase('ended');
  }

  async function enter() {
    setError('');
    try {
      local.current = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { setError('دسترسی به میکروفون داده نشد. لطفاً از تنظیمات مرورگر اجازه دهید.'); return; }
    const i = await load();
    if (!i.canJoin) return;
    setPhase('waiting');
    connect(i);
  }

  // Connection quality from WebRTC stats (round trip, loss, jitter).
  useEffect(() => {
    if (phase !== 'active' && phase !== 'interrupted') return;
    let lastLost = 0, lastRecv = 0;
    const t = setInterval(async () => {
      const stats = await pc.current?.getStats(); if (!stats) return;
      let rtt = 0, lost = 0, recv = 0, jitter = 0;
      stats.forEach((s) => {
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') rtt = s.currentRoundTripTime ?? 0;
        if (s.type === 'inbound-rtp' && s.kind === 'audio') { lost = s.packetsLost ?? 0; recv = s.packetsReceived ?? 0; jitter = s.jitter ?? 0; }
      });
      const dl = lost - lastLost, dr = recv - lastRecv; lastLost = lost; lastRecv = recv;
      const loss = dr + dl > 0 ? dl / (dr + dl) : 0;
      setQuality(rtt < 0.3 && loss < 0.03 && jitter < 0.03 ? 'good' : rtt < 0.6 && loss < 0.08 ? 'fair' : 'poor');
    }, 2000);
    return () => clearInterval(t);
  }, [phase]);

  function toggleMute() {
    const next = !muted; setMuted(next);
    local.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
  }

  // ---- Recording (therapist's browser records both voices; only after the patient accepted) ----
  useEffect(() => {
    if (info?.role !== 'therapist' || !sessionId.current) return;
    if (rec === 'recording' && !recorder.current && local.current && remote.current) {
      recorder.current = new Recorder(sessionId.current, local.current, remote.current, (m) => setError(m));
      void recorder.current.start();
    }
    if ((rec === 'stopped' || rec === 'off') && recorder.current) {
      const r = recorder.current; recorder.current = null;
      void r.stopAndFinalize();
    }
  }, [rec, info?.role]);

  const sid = () => sessionId.current!;
  const act = async (fn: () => Promise<unknown>) => { setError(''); try { await fn(); } catch (e) { setError((e as Error).message); } };

  async function endSession() {
    if (!confirm('جلسه برای هر دو طرف پایان یابد؟')) return;
    await act(async () => {
      if (recorder.current) { const r = recorder.current; recorder.current = null; await request('POST', `/voice/sessions/${sid()}/recording/stop`).catch(() => {}); await r.stopAndFinalize(); }
      const r = await request<{ caseId: string | null }>('POST', `/voice/sessions/${sid()}/end`);
      finish('therapist_ended', r.caseId);
    });
  }

  // ---------------------------------------------------------------------------------------------
  if (!info) return <section className="voice"><p className="muted">{phaseText.loading}</p>{error && <p className="error">{error}</p>}</section>;
  const otherName = info.role === 'therapist' ? 'مراجع' : 'درمانگر';

  if (phase === 'ended') return (
    <section className="voice">
      <h2>{phaseText.ended}</h2>
      <p className="muted">{ended?.reason === 'time_over' ? 'زمان جلسه به پایان رسید.' : ended?.reason === 'therapist_ended' ? 'درمانگر جلسه را به پایان رساند.' : ''}</p>
      {info.role === 'therapist' && ended?.caseId && onOpenCase
        ? <button className="primary" onClick={() => onOpenCase(ended.caseId!)}>نوشتن یادداشت و خلاصه‌ی جلسه</button>
        : <button className="secondary" onClick={onExit}>بازگشت</button>}
    </section>
  );

  if (phase === 'blocked') return (
    <section className="voice">
      <h2>جلسه‌ی آنلاین</h2>
      <p>{info.reason ? reasonText[info.reason] : error}</p>
      {info.reason === 'too_early' && <p className="muted">ورود از {fmtTime(info.opensAt)} ممکن است. (جلسه: {fmtDateTime(info.start)})</p>}
      {info.reason === 'voice_consent_required' && (
        <div className="card soft">
          <p>جلسه‌ی صوتی به‌صورت مستقیم بین شما و درمانگر برقرار می‌شود. صدای جلسه ضبط نمی‌شود، مگر اینکه در همان جلسه جداگانه اجازه دهید.</p>
          <button className="primary" onClick={() => act(async () => {
            await request('POST', '/consents', { consentType: 'voice_session', decision: 'granted', policyVersion: '2026-12-draft-1' }, { idempotent: true });
            await load();
          })}>موافقم و ادامه می‌دهم</button>
        </div>
      )}
      <button className="link" onClick={onExit}>بازگشت</button>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );

  return (
    <section className="voice">
      <audio ref={audioEl} autoPlay />
      <div className="row between">
        <h2>جلسه‌ی آنلاین</h2>
        <span className="small muted">{fmtTime(info.start)} تا {fmtTime(info.end)}</span>
      </div>

      {(rec === 'recording') && <div className="rec-indicator" role="status"><span className="dot" aria-hidden /> در حال ضبط
        <button className="link" onClick={() => act(() => request('POST', `/voice/sessions/${sid()}/recording/stop`))}>توقف ضبط</button></div>}

      <div className={'voice-stage ' + phase} aria-live="polite">
        <div className="avatar" aria-hidden>{info.role === 'therapist' ? 'م' : 'د'}</div>
        <p><strong>{phaseText[phase]}</strong></p>
        {phase === 'waiting' && <p className="small muted">{otherName} هنوز وارد نشده است.</p>}
        {quality && <p className={'quality ' + quality}><span className="bars" aria-hidden><i /><i /><i /></span> {qualityText[quality]}</p>}
      </div>

      <div className="meter" aria-label="سطح صدای میکروفون شما" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
        <span style={{ width: `${muted ? 0 : level * 100}%` }} />
      </div>

      {phase === 'lobby' ? (
        <div className="card soft">
          <p className="p-privacy" style={{ marginTop: 0 }}><Icon name="lock" size={15} />صدای جلسه رمزنگاری‌شده منتقل می‌شود و بدون رضایت مراجع ضبط نمی‌شود.</p>
          <p>پیش از ورود: از هدفون استفاده کنید و در جای آرام و خصوصی باشید.</p>
          <button className="primary block" onClick={enter}><span className="with-icon"><Icon name="mic" size={20} />ورود به جلسه</span></button>
        </div>
      ) : (
        <div className="row voice-controls">
          <button className={muted ? 'primary' : 'secondary'} onClick={toggleMute} aria-pressed={muted}><span className="with-icon"><Icon name={muted ? 'micOff' : 'mic'} size={20} />{muted ? 'وصل کردن میکروفون' : 'قطع میکروفون'}</span></button>
          {info.role === 'therapist' && info.recordingAvailable && (rec === 'off' || rec === 'stopped') && phase === 'active' &&
            <button className="secondary" onClick={() => act(() => request('POST', `/voice/sessions/${sid()}/recording/request`))}>درخواست ضبط</button>}
          {info.role === 'therapist' && rec === 'requested' && <span className="small muted">در انتظار پاسخ مراجع برای ضبط…</span>}
          {info.role === 'therapist'
            ? <button className="danger" onClick={endSession}><span className="with-icon"><Icon name="x" size={20} />پایان جلسه</span></button>
            : <button className="link" onClick={() => { closing.current = true; ws.current?.close(); pc.current?.close(); local.current?.getTracks().forEach((t) => t.stop()); onExit(); }}>خروج موقت</button>}
        </div>
      )}

      {info.role === 'patient' && rec === 'requested' && (
        <RecordingConsentDialog sessionId={sid()} hasAccountConsent={!!info.patientRecordingConsent} onDone={(e) => e && setError(e)} />
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function RecordingConsentDialog({ sessionId, hasAccountConsent, onDone }: { sessionId: string; hasAccountConsent: boolean; onDone: (err?: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function respond(accept: boolean) {
    setBusy(true);
    try {
      if (accept && !hasAccountConsent) {
        await request('POST', '/consents', { consentType: 'recording', decision: 'granted', policyVersion: '2026-12-draft-1' }, { idempotent: true });
      }
      await request('POST', `/voice/sessions/${sessionId}/recording/respond`, { accept });
      onDone();
    } catch (e) { onDone((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="dialog" role="alertdialog" aria-labelledby="rec-q">
      <h3 id="rec-q">درمانگر درخواست ضبط صدای این جلسه را دارد</h3>
      <p>فایل ضبط‌شده رمزنگاری‌شده نگهداری می‌شود و فقط درمانگر شما به آن دسترسی دارد. هر زمان بخواهید می‌توانید ضبط را متوقف کنید. پاسخ منفی هیچ اثری بر جلسه ندارد.</p>
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => respond(true)}>اجازه می‌دهم</button>
        <button className="secondary" disabled={busy} onClick={() => respond(false)}>اجازه نمی‌دهم</button>
      </div>
    </div>
  );
}

/** Mixes both voices and uploads chunks in order; finalises only when every chunk is stored. */
class Recorder {
  private mr: MediaRecorder | null = null;
  private ctx: AudioContext | null = null;
  private recordingId: string | null = null;
  private seq = 0;
  private queue: Promise<void> = Promise.resolve();
  private failed = false;
  constructor(private sessionId: string, private local: MediaStream, private remote: MediaStream, private onError: (m: string) => void) {}

  async start() {
    const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime) { this.onError('این مرورگر از ضبط صدا پشتیبانی نمی‌کند.'); return; }
    this.ctx = new AudioContext();
    const dest = this.ctx.createMediaStreamDestination();
    this.ctx.createMediaStreamSource(this.local).connect(dest);
    this.ctx.createMediaStreamSource(this.remote).connect(dest);
    const r = await request<{ id: string }>('POST', `/voice/sessions/${this.sessionId}/recordings`, { mimeType: mime.split(';')[0] });
    this.recordingId = r.id;
    this.mr = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 32_000 });
    this.mr.ondataavailable = (e) => { if (e.data.size > 0) this.enqueue(e.data); };
    this.mr.start(5000);
  }
  private enqueue(blob: Blob) {
    const seq = this.seq++;
    this.queue = this.queue.then(async () => {
      const data = new Uint8Array(await blob.arrayBuffer());
      const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await uploadBinary(`/voice/recordings/${this.recordingId}/chunks/${seq}`, data, { 'x-chunk-sha256': sha }); return; }
        catch (e) { if ((e as { status?: number }).status === 409) return; if (attempt === 2) { this.failed = true; this.onError('بخشی از فایل ضبط بارگذاری نشد.'); } }
      }
    });
  }
  async stopAndFinalize() {
    if (!this.mr) return;
    const stopped = new Promise<void>((r) => { this.mr!.onstop = () => r(); });
    if (this.mr.state !== 'inactive') this.mr.stop();
    await stopped;
    await this.queue;
    await this.ctx?.close();
    if (!this.failed && this.seq > 0) {
      await request('POST', `/voice/recordings/${this.recordingId}/finalize`, { chunkCount: this.seq }).catch(() => this.onError('فایل ضبط کامل نشد و معتبر ثبت نشد.'));
    }
  }
  async abort() { if (this.mr && this.mr.state !== 'inactive') this.mr.stop(); await this.ctx?.close(); }
}
