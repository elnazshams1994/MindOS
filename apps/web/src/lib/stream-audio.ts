/**
 * Plays an audio response while it is still downloading (Media Source Extensions). Recordings can be long, and the
 * request needs the session token, so a plain <audio src> cannot be used. The bytes stay in memory.
 *
 * Browsers cap the size of a source buffer. When the cap is reached the download goes on, and the player moves to the
 * complete file, at the same position, once it is there. Formats or browsers without support get the complete file only.
 */
const TYPE = 'audio/webm; codecs="opus"';

export async function streamAudio(r: Response, audio: HTMLAudioElement, signal: AbortSignal): Promise<void> {
  const mime = r.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let url = '';
  const use = (o: Blob | MediaSource) => { if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(o); audio.src = url; };
  signal.addEventListener('abort', () => { audio.removeAttribute('src'); audio.load(); if (url) URL.revokeObjectURL(url); }, { once: true });

  let source: MediaSource | null = null;
  let buffer: SourceBuffer | null = null;
  if (mime === 'audio/webm' && 'MediaSource' in window && MediaSource.isTypeSupported(TYPE)) {
    source = new MediaSource();
    const opened = new Promise<void>((ok) => source!.addEventListener('sourceopen', () => ok(), { once: true }));
    use(source);
    await opened;
    buffer = source.addSourceBuffer(TYPE);
  }
  const append = (b: SourceBuffer, data: Uint8Array<ArrayBuffer>) => new Promise<void>((ok, fail) => {
    const done = () => { b.removeEventListener('updateend', done); b.removeEventListener('error', bad); ok(); };
    const bad = () => { b.removeEventListener('updateend', done); b.removeEventListener('error', bad); fail(new Error('append')); };
    b.addEventListener('updateend', done); b.addEventListener('error', bad);
    try { b.appendBuffer(data); } catch (e) { b.removeEventListener('updateend', done); b.removeEventListener('error', bad); fail(e); }
  });

  const reader = r.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read(); // rejects when the connection breaks: a cut recording never looks complete
    if (signal.aborted) return;
    if (done) break;
    parts.push(value);
    if (buffer) try { await append(buffer, value); } catch { buffer = null; }
    if (signal.aborted) return;
  }
  if (buffer && source?.readyState === 'open') { source.endOfStream(); return; }

  const at = audio.currentTime, playing = !source || !audio.paused;
  use(new Blob(parts, { type: mime }));
  if (at > 0) audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
  if (playing) await audio.play().catch(() => {});
}
