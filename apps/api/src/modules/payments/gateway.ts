import { randomToken } from '../../lib/crypto.ts';

/**
 * Adapter for the clinic's own payment gateway (Final Architecture Decisions: MindOS owns no gateway).
 * The real provider for Nik Andishan is an open decision (#8); only the mock exists for now.
 */
export interface PaymentGateway {
  readonly name: string;
  create(input: { amountRials: number; callbackUrl: string; description: string }): Promise<{ authority: string; redirectUrl: string }>;
  /** Server-to-server verification. Never trust the status query parameter of the callback. */
  verify(input: { authority: string; amountRials: number }): Promise<{ ok: boolean; providerRef?: string }>;
}

/** Development/test gateway. Holds state in memory; refuses to run in staging/production (see config). */
export class MockGateway implements PaymentGateway {
  readonly name = 'mock';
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
