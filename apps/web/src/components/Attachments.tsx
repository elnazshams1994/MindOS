import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';
import { fetchBlob, uploadBinary } from '../lib/api';

const fa = (n: number) => new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 1 }).format(n);

export interface Attachment { id: string; name: string | null; mimeType: string; bytes: number; uploaderRole: string; createdAt: string; purged: boolean }

const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp,text/plain,.pdf,.png,.jpg,.jpeg,.webp,.txt';

function size(n: number) {
  return n >= 1024 * 1024 ? `${fa(n / 1024 / 1024)} مگابایت` : `${fa(Math.max(1, Math.round(n / 1024)))} کیلوبایت`;
}

/** Files on a message or homework. Each file is fetched with the session token and kept in memory only. */
export function AttachmentList({ items }: { items?: Attachment[] }) {
  if (!items?.length) return null;
  return <div className="attachments">{items.map((a) => <AttachmentChip key={a.id} a={a} />)}</div>;
}

function AttachmentChip({ a }: { a: Attachment }) {
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  if (a.purged) return <span className="chip muted">فایل طبق سیاست نگهداری داده حذف شده است</span>;
  const isImage = a.mimeType.startsWith('image/');
  const get = async () => URL.createObjectURL(await fetchBlob(`/attachments/${a.id}`));
  const save = async () => {
    setError('');
    try {
      const url = await get();
      const link = document.createElement('a');
      link.href = url; link.download = a.name ?? 'file'; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) { setError((e as Error).message); }
  };
  const show = async () => { setError(''); try { setPreview(await get()); } catch (e) { setError((e as Error).message); } };
  return (
    <div className="attachment">
      <span className="chip with-icon"><Icon name="paperclip" size={16} /><bdi>{a.name}</bdi> · {size(a.bytes)}</span>
      {isImage && !preview && <button type="button" className="link" onClick={show}>نمایش</button>}
      <button type="button" className="link" onClick={save}>دریافت</button>
      {preview && <img src={preview} alt={a.name ?? ''} className="attachment-preview" />}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

/** Pick a file and upload it; the server checks the type and scans it before storing it encrypted. */
export function AttachButton<T>({ path, caption, onDone, onError, label = 'پیوست فایل' }: {
  path: string; caption?: string; onDone: (r: T) => void | Promise<void>; onError: (msg: string) => void; label?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_BYTES) { onError('حجم فایل بیشتر از ۱۰ مگابایت است.'); return; }
    setBusy(true);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const r = await uploadBinary<T>(path, data, {
        'x-file-name': encodeURIComponent(file.name), ...(caption?.trim() ? { 'x-caption': encodeURIComponent(caption.trim()) } : {}),
      });
      await onDone(r);
    } catch (e) { onError((e as Error).message); } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  return (
    <>
      <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => pick(e.target.files?.[0])} />
      <button type="button" className="secondary" disabled={busy} onClick={() => input.current?.click()}>
        <span className="with-icon"><Icon name="paperclip" size={18} />{busy ? 'در حال بررسی و ارسال…' : label}</span>
      </button>
    </>
  );
}
