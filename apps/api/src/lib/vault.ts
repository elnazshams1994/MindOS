import type { KeyProvider } from './field-crypto.ts';

/**
 * Production key provider: HashiCorp Vault (or OpenBao) Transit engine. The key-encryption key never
 * leaves Vault; MindOS sends each data-encryption key to be wrapped/unwrapped and stores only the
 * wrapped form ("vault:v1:..."). Vault must be on the internal network (checked at start-up).
 */
export class VaultTransitKeyProvider implements KeyProvider {
  readonly name = 'vault-transit';
  constructor(private readonly addr: string, private readonly token: string, private readonly keyName: string, private readonly timeoutMs = 5000) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(keyName)) throw new Error('Invalid Vault transit key name');
  }

  private async call(op: 'encrypt' | 'decrypt', body: Record<string, string>): Promise<Record<string, string>> {
    const r = await fetch(`${this.addr.replace(/\/$/, '')}/v1/transit/${op}/${this.keyName}`, {
      method: 'POST',
      headers: { 'x-vault-token': this.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    // Never include Vault's response body in the error: it may echo request data.
    if (!r.ok) throw new Error(`Vault transit ${op} failed with HTTP ${r.status}`);
    const j = (await r.json()) as { data?: Record<string, string> };
    if (!j.data) throw new Error(`Vault transit ${op} returned no data`);
    return j.data;
  }

  async wrap(dek: Buffer): Promise<Buffer> {
    const d = await this.call('encrypt', { plaintext: dek.toString('base64') });
    if (!d.ciphertext?.startsWith('vault:')) throw new Error('Vault transit returned an unexpected ciphertext');
    return Buffer.from(d.ciphertext, 'utf8');
  }

  async unwrap(wrapped: Buffer): Promise<Buffer> {
    const d = await this.call('decrypt', { ciphertext: wrapped.toString('utf8') });
    const dek = Buffer.from(d.plaintext ?? '', 'base64');
    if (dek.length !== 32) throw new Error('Vault transit returned a key of the wrong length');
    return dek;
  }
}
