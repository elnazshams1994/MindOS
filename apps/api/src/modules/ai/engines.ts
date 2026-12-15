import { isIP } from 'node:net';
import type { Config } from '../../lib/config.ts';

/**
 * Self-hosted engines only. Clinical data never goes to an external AI provider, not even as a fallback:
 * when the engine is down the job stays queued/failed and the therapist keeps working manually.
 */
export interface SttResult { text: string; language: string | null; durationSec: number | null }
export interface SttEngine { readonly name: string; readonly version: string; transcribe(audio: Buffer, mimeType: string): Promise<SttResult> }
export interface LlmTask { system: string; user: string; schemaName: string; jsonSchema: object }
export interface LlmEngine { readonly name: string; readonly version: string; complete(task: LlmTask): Promise<string> }
export interface AiEngines { stt: SttEngine | null; llm: LlmEngine | null }

export class EngineError extends Error {
  constructor(readonly code: 'engine_unavailable' | 'engine_timeout' | 'engine_bad_response') { super(code); }
}

const PUBLIC_AI_PROVIDERS = /(^|\.)(openai\.com|anthropic\.com|googleapis\.com|google\.com|azure\.com|cohere\.(ai|com)|mistral\.ai|groq\.com|together\.(ai|xyz)|huggingface\.co|replicate\.com|deepseek\.com|x\.ai)$/i;

/** Engine hosts must be inside the clinic's own network (or explicitly allow-listed internal names). */
export function assertInternalHost(rawUrl: string, allowed: string[]): void {
  const u = new URL(rawUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (PUBLIC_AI_PROVIDERS.test(host)) throw new Error(`AI engine host ${host} is an external provider; clinical data must stay self-hosted`);
  if (allowed.includes(host)) return;
  if (host === 'localhost' || host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.svc.cluster.local')) return;
  const v = isIP(host);
  if (v === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return;
  } else if (v === 6) {
    if (host === '::1' || /^f[cd]/.test(host)) return;
  }
  throw new Error(`AI engine host ${host} is not an internal address; add it to AI_ALLOWED_HOSTS only if it is self-hosted`);
}

async function call(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (e) {
    throw new EngineError((e as Error).name === 'TimeoutError' ? 'engine_timeout' : 'engine_unavailable');
  }
  if (!r.ok) throw new EngineError(r.status >= 500 || r.status === 429 ? 'engine_unavailable' : 'engine_bad_response');
  return r;
}

/** faster-whisper behind an OpenAI-compatible transcription endpoint (e.g. faster-whisper-server). */
export class HttpSttEngine implements SttEngine {
  readonly name = 'faster-whisper';
  constructor(private url: string, readonly version: string) {}
  async transcribe(audio: Buffer, mimeType: string): Promise<SttResult> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), 'audio.webm');
    form.append('model', this.version);
    form.append('language', 'fa');
    form.append('response_format', 'verbose_json');
    const r = await call(`${this.url.replace(/\/$/, '')}/v1/audio/transcriptions`, { method: 'POST', body: form }, 30 * 60_000);
    const j = await r.json().catch(() => null) as { text?: unknown; language?: unknown; duration?: unknown } | null;
    if (!j || typeof j.text !== 'string') throw new EngineError('engine_bad_response');
    return { text: j.text, language: typeof j.language === 'string' ? j.language : null, durationSec: typeof j.duration === 'number' ? Math.round(j.duration) : null };
  }
}

/** An open-weight model on vLLM (OpenAI-compatible chat API) with JSON-schema guided output. */
export class HttpLlmEngine implements LlmEngine {
  readonly name = 'vllm';
  constructor(private url: string, readonly version: string) {}
  async complete(t: LlmTask): Promise<string> {
    const r = await call(`${this.url.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: this.version, temperature: 0.2, max_tokens: 1500,
        messages: [{ role: 'system', content: t.system }, { role: 'user', content: t.user }],
        response_format: { type: 'json_schema', json_schema: { name: t.schemaName, schema: t.jsonSchema, strict: true } },
      }),
    }, 5 * 60_000);
    const j = await r.json().catch(() => null) as { choices?: { message?: { content?: unknown } }[] } | null;
    const content = j?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new EngineError('engine_bad_response');
    return content;
  }
}

/**
 * Development/test engines: deterministic synthetic output, clearly labelled, never available in production.
 * The STT stand-in cannot hear anything; it returns a fixed synthetic Persian transcript.
 */
export class DevSttEngine implements SttEngine {
  readonly name = 'dev-synthetic';
  readonly version = 'dev-stt-1';
  async transcribe(audio: Buffer): Promise<SttResult> {
    if (!audio.length) throw new EngineError('engine_bad_response');
    return {
      text: [
        'درمانگر: از جلسه‌ی قبل تا امروز هفته‌تان چطور گذشت؟',
        'مراجع: کمی بهتر بودم. تمرین تنفس را بیشتر روزها انجام دادم ولی سه‌شنبه در جلسه‌ی کاری دوباره اضطرابم بالا رفت.',
        'درمانگر: آن لحظه چه فکری از ذهنتان گذشت؟',
        'مراجع: اینکه همه متوجه می‌شوند دستپاچه شده‌ام.',
        'درمانگر: این هفته همین فکر را در جدول افکار ثبت کنید و شواهد له و علیه آن را بنویسید.',
      ].join('\n'),
      language: 'fa', durationSec: Math.max(1, Math.round(audio.length / 4000)),
    };
  }
}

export class DevLlmEngine implements LlmEngine {
  readonly name = 'dev-synthetic';
  readonly version = 'dev-llm-1';
  async complete(t: LlmTask): Promise<string> {
    if (t.schemaName === 'session_summary') {
      return JSON.stringify({
        themes: 'اضطراب در موقعیت‌های کاری؛ نگرانی از قضاوت دیگران.',
        interventions: 'مرور تمرین تنفس؛ شناسایی فکر خودآیند در موقعیت جلسه‌ی کاری.',
        plan: 'ثبت فکر «همه متوجه دستپاچگی‌ام می‌شوند» در جدول افکار همراه با شواهد له و علیه.',
        patientTakeaway: 'تمرین تنفس را ادامه دهید و این هفته افکار موقعیت‌های کاری را در جدول ثبت کنید.',
      });
    }
    return JSON.stringify({
      trend: 'improving',
      observations: ['میانگین خلق در ثبت‌های اخیر افزایش داشته است.'],
      suggestedFocus: ['ادامه‌ی کار روی اضطراب موقعیت‌های کاری.'],
    });
  }
}

export function buildEngines(config: Config): AiEngines {
  if (config.AI_ENGINE === 'dev') return { stt: new DevSttEngine(), llm: new DevLlmEngine() };
  if (config.AI_ENGINE === 'selfhosted') {
    const allowed = (config.AI_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    const stt = config.STT_URL ? (assertInternalHost(config.STT_URL, allowed), new HttpSttEngine(config.STT_URL, config.STT_MODEL)) : null;
    const llm = config.LLM_URL ? (assertInternalHost(config.LLM_URL, allowed), new HttpLlmEngine(config.LLM_URL, config.LLM_MODEL)) : null;
    return { stt, llm };
  }
  return { stt: null, llm: null };
}
