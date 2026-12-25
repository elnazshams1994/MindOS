/**
 * File-type allowlist. The type is decided from the file's own bytes, never from the name or the
 * Content-Type the client sends. Formats that can carry scripts or macros (HTML, SVG, Office, archives) are refused.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export type AllowedType = { mime: string; ext: string };

export function detectType(b: Buffer): AllowedType | null {
  const starts = (sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' };
  if (starts([0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  // Audio containers written by the browsers' recorder. Callers decide where audio is allowed (isAudio).
  if (starts([0x1a, 0x45, 0xdf, 0xa3]) && b.subarray(0, 64).includes('webm')) return { mime: 'audio/webm', ext: 'webm' };
  if (b.length >= 4 && b.subarray(0, 4).toString('latin1') === 'OggS') return { mime: 'audio/ogg', ext: 'ogg' };
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp') return { mime: 'audio/mp4', ext: 'm4a' };
  if (isPlainText(b)) return { mime: 'text/plain; charset=utf-8', ext: 'txt' };
  return null;
}

export const isAudio = (t: AllowedType) => t.mime.startsWith('audio/');

function isPlainText(b: Buffer): boolean {
  if (b.length === 0 || b.includes(0)) return false;
  const s = new TextDecoder('utf-8', { fatal: false }).decode(b);
  if (s.includes('\uFFFD')) return false; // not valid UTF-8
  // Markup is refused even as text: a browser could be tricked into rendering it.
  return !/<\s*(html|script|svg|iframe|body|!doctype)/i.test(s.slice(0, 4096));
}

/** Display name: no path parts or control characters; the stored extension always matches the real type. */
export function safeFileName(raw: string | undefined, type: AllowedType): string {
  let name = '';
  try { name = decodeURIComponent(raw ?? ''); } catch { name = ''; }
  name = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').trim().slice(0, 120);
  const base = name.replace(/\.[^.]*$/, '') || 'file';
  return `${base}.${type.ext}`;
}
