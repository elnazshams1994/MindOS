import { useEffect, useRef, useState } from 'react';
import { fetchBlob, uploadBinary } from '../lib/api';
import type { Attachment } from './Attachments';
import { Icon } from './Icon';

const MAX_SECONDS = 5 * 60;
// AAC in MP4 first: every phone can play it. Older browsers record Opus instead.
const FORMATS = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus'];
const clock = (s: number) => new Intl.NumberFormat('fa-IR', { minimumIntegerDigits: 2 }).format(Math.floor(s / 60)) + ':'
  + new Intl.NumberFormat('fa-IR', { minimumIntegerDigits: 2 }).format(s % 60);

export const isVoice = (a: Attachment) => a.mimeType.startsWith('audio/');

export const uploadVoice = async (path: string, voice: Blob) =>
  uploadBinary(path, new Uint8Array(await voice.arrayBuffer()), { 'x-file-name': encodeURIComponent('توضیح صوتی') });

function Player({ blob, autoPlay }: { blob: Blob; autoPlay?: boolean }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url ? <audio src={url} controls autoPlay={autoPlay} controlsList="nodownload" className="voice-player" /> : null;
}

/** Records a short explanation. Nothing leaves the page until the caller uploads `value`. */
export function VoiceRecorder({ value, onChange, disabled, onActive }: {
  value: Blob | null; onChange: (voice: Blob | null) => void; disabled?: boolean; onActive?: (recording: boolean) => void;
}) {
  const [state, setState] = useState<'idle' | 'starting' | 'recording'>('idle');
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const rec = useRef<MediaRecorder | null>(null);
  const gone = useRef(false);
  const release = () => rec.current?.stream.getTracks().forEach((t) => t.stop());

  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; release(); };
  }, []);
  useEffect(() => {
    if (state !== 'recording') return;
    const started = Date.now();
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setSeconds(s);
      if (s >= MAX_SECONDS && rec.current?.state === 'recording') rec.current.stop();
    }, 250);
    return () => clearInterval(timer);
  }, [state]);

  async function start() {
    setError(''); setSeconds(0);
    const mimeType = typeof MediaRecorder === 'undefined' ? undefined : FORMATS.find((m) => MediaRecorder.isTypeSupported(m));
    if (!mimeType || !navigator.mediaDevices) { setError('این مرورگر ضبط صدا را پشتیبانی نمی‌کند.'); return; }
    setState('starting');
    onActive?.(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (gone.current) { stream.getTracks().forEach((t) => t.stop()); return; }
      const mr = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48_000 });
      const parts: Blob[] = [];
      mr.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      mr.onstop = () => {
        release();
        if (gone.current) return;
        setState('idle');
        onActive?.(false);
        if (parts.length) onChange(new Blob(parts, { type: mimeType.split(';')[0] }));
        else setError('صدایی ضبط نشد. دوباره امتحان کنید.');
      };
      rec.current = mr;
      mr.start();
      setState('recording');
    } catch (e) {
      if (gone.current) return;
      setState('idle');
      onActive?.(false);
      setError((e as Error).name === 'NotAllowedError'
        ? 'اجازه‌ی استفاده از میکروفون داده نشد. آن را در تنظیمات مرورگر روشن کنید.' : 'میکروفون پیدا نشد یا در دسترس نیست.');
    }
  }

  return (
    <div className="voice">
      {state === 'recording' ? (
        <div className="row">
          <button type="button" className="danger" onClick={() => rec.current?.stop()}><span className="with-icon"><Icon name="square" size={18} />پایان ضبط</span></button>
          <span role="timer" className="small">در حال ضبط · {clock(seconds)} از {clock(MAX_SECONDS)}</span>
        </div>
      ) : value ? (
        <>
          <Player blob={value} />
          <button type="button" className="link" disabled={disabled} onClick={() => onChange(null)}>حذف صدا</button>
        </>
      ) : (
        <button type="button" className="secondary" disabled={disabled || state === 'starting'} onClick={start}>
          <span className="with-icon"><Icon name="mic" size={18} />ضبط توضیح صوتی</span>
        </button>
      )}
      {error && <p className="error small" role="alert">{error}</p>}
    </div>
  );
}

/** Voice explanations on a homework item, fetched with the session token when the user presses play. */
export function VoiceNotes({ items }: { items?: Attachment[] }) {
  return <>{items?.filter(isVoice).map((a) => <VoiceNote key={a.id} a={a} />)}</>;
}

function VoiceNote({ a }: { a: Attachment }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (a.purged) return <p className="small muted">توضیح صوتی طبق سیاست نگهداری داده حذف شده است.</p>;
  const load = async () => {
    setError(''); setBusy(true);
    try { setBlob(await fetchBlob(`/attachments/${a.id}`)); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="voice">
      {blob ? <Player blob={blob} autoPlay /> : (
        <button type="button" className="secondary" disabled={busy} onClick={load}>
          <span className="with-icon"><Icon name="play" size={18} />{busy ? 'در حال دریافت…' : 'پخش توضیح صوتی درمانگر'}</span>
        </button>
      )}
      {error && <p className="error small" role="alert">{error}</p>}
    </div>
  );
}
