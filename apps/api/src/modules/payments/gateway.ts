import { randomToken } from '../../lib/crypto.ts';

/** The gateway could not be reached or gave no usable answer: the payment's state is unknown, never "failed". */
export class GatewayError extends Error {
  constructor(readonly code: 'gateway_unavailable' | 'gateway_rejected') { super(code); this.name = 'GatewayError'; }
}

/**
 * Adapter for the clinic's own payment gateway (Final Architecture Decisions: MindOS owns no gateway).
 * The merchant id belongs to the clinic and is passed per call.
 */
export interface PaymentGateway {
  readonly name: string;
  readonly needsMerchant: boolean;
  create(input: { amountRials: number; callbackUrl: string; description: string; merchantId: string | null }): Promise<{ authority: string; redirectUrl: string }>;
  /** Server-to-server verification; safe to repeat. Never trust the status query parameter of the callback. */
  verify(input: { authority: string; amountRials: number; merchantId: string | null }): Promise<{ ok: boolean; providerRef?: string }>;
}

/**
 * Zarinpal REST v4 (https://www.zarinpal.com/docs/paymentGateway/). Amounts are sent in rials (currency IRR).
 * Verify: 100 = verified now, 101 = already verified; the documented session/transaction codes mean "not paid";
 * anything else is unknown and is tried again later.
 */
export class ZarinpalGateway implements PaymentGateway {
  readonly name = 'zarinpal';
  readonly needsMerchant = true;
  private readonly base: string;
  constructor(o: { sandbox?: boolean; baseUrl?: string; timeoutMs?: number } = {}) {
    this.base = o.baseUrl ?? (o.sandbox ? 'https://sandbox.zarinpal.com' : 'https://payment.zarinpal.com');
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }
  private readonly timeoutMs: number;

  private async post(path: string, body: object): Promise<{ code: number | null; data: Record<string, unknown> }> {
    let j: unknown;
    try {
      const r = await fetch(`${this.base}/pg/v4/payment/${path}.json`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
      });
      j = await r.json(); // errors also come as JSON, with a 4xx status
    } catch {
      throw new GatewayError('gateway_unavailable');
    }
    // `data` is an object on success and [] on error; `errors` the other way round.
    const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
    const data = obj(obj(j).data), errors = obj(obj(j).errors);
    const code = data.code ?? errors.code;
    return { code: typeof code === 'number' ? code : null, data };
  }

  async create(i: { amountRials: number; callbackUrl: string; description: string; merchantId: string | null }) {
    const { code, data } = await this.post('request', {
      merchant_id: i.merchantId, amount: i.amountRials, currency: 'IRR', callback_url: i.callbackUrl, description: i.description,
    });
    if (code === null) throw new GatewayError('gateway_unavailable');
    if (code !== 100 || typeof data.authority !== 'string' || !/^[A-Za-z0-9_-]{6,80}$/.test(data.authority)) throw new GatewayError('gateway_rejected');
    return { authority: data.authority, redirectUrl: `${this.base}/pg/StartPay/${data.authority}` };
  }

  async verify(i: { authority: string; amountRials: number; merchantId: string | null }) {
    const { code, data } = await this.post('verify', { merchant_id: i.merchantId, amount: i.amountRials, authority: i.authority });
    if (code === 100 || code === 101) return { ok: true, providerRef: data.ref_id == null ? undefined : String(data.ref_id).slice(0, 80) };
    if (code !== null && [-50, -51, -53, -54, -55].includes(code)) return { ok: false };
    throw new GatewayError('gateway_unavailable');
  }
}

/** Development/test gateway. Holds state in memory; refuses to run in staging/production (see config). */
export class MockGateway implements PaymentGateway {
  readonly name = 'mock';
  readonly needsMerchant = false;
  private readonly results = new Map<string, { amount: number; result?: 'ok' | 'cancel' }>();
  constructor(private readonly apiOrigin: string) {}

  async create(input: { amountRials: number }) {
    const authority = 'MOCK-' + randomToken(18);
    this.results.set(authority, { amount: input.amountRials });
    return { authority, redirectUrl: `${this.apiOrigin}/api/v1/payments/mock-gateway/${authority}` };
  }

  /** Called by the mock gateway page when the "payer" clicks pay or cancel. */
  complete(authority: string, result: 'ok' | 'cancel'): boolean {
    const r = this.results.get(authority);
    if (!r || r.result) return false;
    r.result = result;
    return true;
  }

  has(authority: string) {
    return this.results.has(authority);
  }

  async verify(input: { authority: string; amountRials: number }) {
    const r = this.results.get(input.authority);
    if (!r || r.result !== 'ok' || r.amount !== input.amountRials) return { ok: false };
    return { ok: true, providerRef: 'REF-' + input.authority.slice(5, 15) };
  }
}
