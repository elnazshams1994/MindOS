import type { Deps } from '../../lib/types.ts';

/**
 * Retention & Deletion Engine. Policies are per clinic and per data type (retention_policies).
 *  - audio: encrypted objects are deleted from the store first, then the recording is marked purged
 *    (chunk rows removed); a crash in between is safe because object deletion is idempotent.
 *  - transcript: versions are deleted, the transcript row stays as a tombstone (purged_at).
 *  - ai_draft / message: encrypted content is emptied, the row stays (threads and audit references stay intact).
 *  - audit: rows older than the policy (5–10 years) are deleted.
 *  - backup: rotation is done by the backup infrastructure; the policy is the value it must follow.
 * Only security-definer functions can remove rows from append-only tables.
 */
export async function runRetentionTick(deps: Deps, batch = 50): Promise<{ audio: number; db: { tenant_id: string; data_type: string; purged: number }[] }> {
  let audio = 0;
  const due = await deps.pool.query<{ tenant_id: string; recording_id: string; object_keys: string[] }>(
    `select * from app.retention_audio_due($1)`, [batch]);
  for (const r of due.rows) {
    for (const key of r.object_keys) await deps.objectStore.delete(key);
    await deps.pool.query(`select app.retention_purge_recording($1)`, [r.recording_id]);
    audio++;
  }
  await purgeAttachments(deps, batch);
  const db = await deps.pool.query<{ tenant_id: string; data_type: string; purged: number }>(`select * from app.retention_purge_db()`);
  return { audio, db: db.rows };
}

/** Attachments follow the 'message' policy: the encrypted object first (idempotent), then the row is marked purged. */
export async function purgeAttachments(deps: Deps, batch = 50): Promise<number> {
  const files = await deps.pool.query<{ attachment_id: string; object_key: string }>(`select * from app.retention_attachments_due($1)`, [batch]);
  for (const f of files.rows) {
    await deps.objectStore.delete(f.object_key);
    await deps.pool.query(`select app.retention_purge_attachment($1)`, [f.attachment_id]);
  }
  return files.rows.length;
}
