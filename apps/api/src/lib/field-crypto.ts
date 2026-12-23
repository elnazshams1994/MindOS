import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Field-level envelope encryption for L3 (clinical) data — SDS Ch8, security brief §3.
 *
 *  - Each tenant has data keys (DEK, AES-256). Ciphertext = AES-256-GCM with the DEK.
 *  - DEKs are stored only wrapped by a key-encryption key (KEK) that never lives in the database.
 *    Dev/test: KEK from the environment (LocalKeyProvider). Production: Vault/KMS (VaultTransit, Phase 7).
 *  - AAD binds every ciphertext to tenant + table.column + row id, so ciphertexts cannot be
 *    copied between rows or tenants.
 *  - Rotation: retire the active key; new writes use a new key, old ciphertexts stay readable.
 *
 * Blob layout: [1 byte version=1][16 bytes key uuid][12 bytes IV][16 bytes tag][ciphertext]
 */

export interface KeyProvider {
  readonly name: string;
  wrap(dek: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
}

/** Development/test only — refuses to run in staging/production (see config). */
export class LocalKeyProvider implements KeyProvider {
  readonly name = 'local';
  private readonly kek: Buffer;
  constructor(kekBase64: string) {
    this.kek = Buffer.from(kekBase64, 'base64');
    if (this.kek.length !== 32) throw new Error('MINDOS_KEK must be 32 bytes, base64-encoded');
  }
  async wrap(dek: Buffer) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.kek, iv);
    const ct = Buffer.concat([c.update(dek), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }
  async unwrap(w: Buffer) {
    const d = createDecipheriv('aes-256-gcm', this.kek, w.subarray(0, 12));
    d.setAuthTag(w.subarray(12, 28));
    return Buffer.concat([d.update(w.subarray(28)), d.final()]);
  }
}

const VERSION = 1;
const uuidToBuf = (u: string) => Buffer.from(u.replace(/-/g, ''), 'hex');
const bufToUuid = (b: Buffer) => {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export interface FieldRef {
  tenantId: string;
  table: string;
  column: string;
  rowId: string;
}
const aadOf = (r: FieldRef) => Buffer.from(`${r.tenantId}|${r.table}.${r.column}|${r.rowId}`, 'utf8');

export class FieldCrypto {
  /** Unwrapped DEKs cached in memory for a short time; never logged or persisted. */
  private readonly cache = new Map<string, { dek: Buffer; at: number }>();
  constructor(private readonly provider: KeyProvider, private readonly ttlMs = 5 * 60_000) {}

  private async activeKey(c: pg.PoolClient, tenantId: string): Promise<{ id: string; dek: Buffer }> {
    const found = await c.query<{ id: string; wrapped_key: Buffer }>(
      `select id, wrapped_key from encryption_keys where tenant_id = $1 and status = 'active'`, [tenantId]);
    if (found.rows[0]) return { id: found.rows[0].id, dek: await this.unwrapCached(found.rows[0].id, found.rows[0].wrapped_key) };
    const dek = randomBytes(32);
    const wrapped = await this.provider.wrap(dek);
    await c.query('savepoint new_key');
    try {
      const r = await c.query<{ id: string }>(
        `insert into encryption_keys (tenant_id, wrapped_key, provider) values ($1, $2, $3) returning id`,
        [tenantId, wrapped, this.provider.name]);
      await c.query('release savepoint new_key');
      this.cache.set(r.rows[0]!.id, { dek, at: Date.now() });
      return { id: r.rows[0]!.id, dek };
    } catch (e) {
      // Another request created the tenant's key first (unique active key per tenant).
      await c.query('rollback to savepoint new_key');
      if ((e as { code?: string }).code !== '23505') throw e;
      return this.activeKey(c, tenantId);
    }
  }

  private async unwrapCached(id: string, wrapped: Buffer): Promise<Buffer> {
    const hit = this.cache.get(id);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.dek;
    const dek = await this.provider.unwrap(wrapped);
    this.cache.set(id, { dek, at: Date.now() });
    return dek;
  }

  async encrypt(c: pg.PoolClient, ref: FieldRef, plaintext: string): Promise<Buffer> {
    return this.encryptBytes(c, ref, Buffer.from(plaintext, 'utf8'));
  }

  /** Binary payloads (e.g. recording chunks) use the same envelope and AAD binding. */
  async encryptBytes(c: pg.PoolClient, ref: FieldRef, data: Buffer): Promise<Buffer> {
    const { id, dek } = await this.activeKey(c, ref.tenantId);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(aadOf(ref));
    const ct = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), uuidToBuf(id), iv, cipher.getAuthTag(), ct]);
  }

  async encryptNullable(c: pg.PoolClient, ref: FieldRef, plaintext: string | null | undefined): Promise<Buffer | null> {
    return plaintext == null || plaintext === '' ? null : this.encrypt(c, ref, plaintext);
  }

  async decrypt(c: pg.PoolClient, ref: FieldRef, blob: Buffer | null): Promise<string | null> {
    if (!blob) return null;
    return (await this.decryptBytes(c, ref, blob)).toString('utf8');
  }

  async decryptBytes(c: pg.PoolClient, ref: FieldRef, blob: Buffer): Promise<Buffer> {
    if (blob[0] !== VERSION) throw new Error('Unsupported ciphertext version');
    const keyId = bufToUuid(blob.subarray(1, 17));
    let dek: Buffer;
    const hit = this.cache.get(keyId);
    if (hit && Date.now() - hit.at < this.ttlMs) dek = hit.dek;
    else {
      // RLS + the explicit tenant filter make sure a key of another tenant can never be used.
      const k = await c.query<{ wrapped_key: Buffer }>(
        `select wrapped_key from encryption_keys where id = $1 and tenant_id = $2`, [keyId, ref.tenantId]);
      if (!k.rows[0]) throw new Error('Encryption key not found for tenant');
      dek = await this.unwrapCached(keyId, k.rows[0].wrapped_key);
    }
    const d = createDecipheriv('aes-256-gcm', dek, blob.subarray(17, 29));
    d.setAAD(aadOf(ref));
    d.setAuthTag(blob.subarray(29, 45));
    return Buffer.concat([d.update(blob.subarray(45)), d.final()]);
  }

  /** Small secrets that belong to a person, not a clinic (platform second factor): wrapped by the KEK, bound to the owner. */
  async wrapSecret(ownerId: string, secret: Buffer): Promise<Buffer> {
    return this.provider.wrap(Buffer.concat([uuidToBuf(ownerId), secret]));
  }
  async unwrapSecret(ownerId: string, wrapped: Buffer): Promise<Buffer> {
    const b = await this.provider.unwrap(wrapped);
    if (!b.subarray(0, 16).equals(uuidToBuf(ownerId))) throw new Error('Secret belongs to another owner');
    return b.subarray(16);
  }

  /** Retire the tenant's active key; the next write creates a new one. */
  async rotate(c: pg.PoolClient, tenantId: string): Promise<void> {
    await c.query(`update encryption_keys set status = 'retired', retired_at = now() where tenant_id = $1 and status = 'active'`, [tenantId]);
  }
}
