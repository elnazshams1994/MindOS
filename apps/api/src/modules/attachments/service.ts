import type pg from 'pg';
import type { sealer } from '../clinical/access.ts';

export interface AttachmentView { id: string; name: string | null; mimeType: string; bytes: number; uploaderRole: string; createdAt: Date; purged: boolean }

/** Attachment metadata for messages or homework (names decrypted; the file itself is fetched separately). */
export async function listAttachments(c: pg.PoolClient, s: ReturnType<typeof sealer>, by: 'message_id' | 'homework_id', ids: string[]) {
  const out = new Map<string, AttachmentView[]>();
  if (!ids.length) return out;
  const r = await c.query<{ id: string; owner: string; name_enc: Buffer; mime_type: string; bytes: number; uploader_role: string; created_at: Date; purged_at: Date | null }>(
    `select id, ${by} as owner, name_enc, mime_type, bytes, uploader_role, created_at, purged_at from attachments where ${by} = any($1::uuid[]) order by created_at`, [ids]);
  for (const a of r.rows) {
    const v: AttachmentView = {
      id: a.id, mimeType: a.mime_type, bytes: a.bytes, uploaderRole: a.uploader_role, createdAt: a.created_at, purged: !!a.purged_at,
      name: a.purged_at ? null : await s.dec('attachments', 'name', a.id, a.name_enc),
    };
    out.set(a.owner, [...(out.get(a.owner) ?? []), v]);
  }
  return out;
}
