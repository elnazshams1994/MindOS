import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { auditClinical, loadCase, sealer, type CaseRow, type Ctx } from '../clinical/access.ts';
import { sendMessage } from '../clinical/routes.ts';
import { detectType, isAudio, MAX_ATTACHMENT_BYTES, safeFileName, type AllowedType } from './filetype.ts';
import { DevScanner } from './scanner.ts';

const CaseParams = z.object({ caseId: z.string().uuid() });
const CaseItem = z.object({ caseId: z.string().uuid(), itemId: z.string().uuid() });

export async function attachmentRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const scanner = deps.scanner ?? new DevScanner();
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_ATTACHMENT_BYTES }, (_req, body, done) => done(null, body));
  const UP = { bodyLimit: MAX_ATTACHMENT_BYTES };
  const T = { ...UP, preHandler: requirePermission('clinical.therapist') };
  const P = { ...UP, preHandler: requirePermission('clinical.patient') };

  /** Type check and malware scan happen before any database work; nothing is stored unless both pass. */
  async function inspect(req: FastifyRequest, allowAudio = false): Promise<{ data: Buffer; type: AllowedType; name: string }> {
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) throw Errors.unprocessable('A file (application/octet-stream) is expected');
    const type = detectType(data);
    if (!type || (isAudio(type) && !allowAudio)) throw new AppError(422, 'UNSUPPORTED_FILE_TYPE', 'Allowed: PDF, PNG, JPEG, WebP, plain text');
    let result;
    try { result = await scanner.scan(data); } catch {
      throw new AppError(503, 'SCANNER_UNAVAILABLE', 'Files cannot be checked right now; please try again later'); // fail closed
    }
    if (!result.clean) {
      const ctx = tenantCtx(req);
      await deps.pool.query(`select app.report_malware_upload($1, $2, $3, $4, $5)`,
        [ctx.tenantId, ctx.userId, result.signature ?? 'unknown', scanner.name, req.id]);
      throw new AppError(422, 'MALWARE_DETECTED', 'The file was refused by the security check');
    }
    return { data, type, name: safeFileName(String(req.headers['x-file-name'] ?? ''), type) };
  }

  async function store(c: pg.PoolClient, req: FastifyRequest, ctx: Ctx, cs: CaseRow, f: Awaited<ReturnType<typeof inspect>>,
    owner: { messageId: string } | { homeworkId: string }) {
    const s = sealer(deps.fieldCrypto, c, ctx.tenantId);
    const id = randomUUID();
    const key = `${ctx.tenantId}/${id}/0`;
    const sealed = await deps.fieldCrypto.encryptBytes(c, { tenantId: ctx.tenantId, table: 'attachments', column: 'data', rowId: id }, f.data);
    await c.query(
      `insert into attachments (id, tenant_id, therapy_case_id, message_id, homework_id, uploader_role, uploaded_by, name_enc, mime_type, bytes, sha256, object_key, scanner)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, ctx.tenantId, cs.id, 'messageId' in owner ? owner.messageId : null, 'homeworkId' in owner ? owner.homeworkId : null,
       ctx.role, ctx.membershipId, await s.enc('attachments', 'name', id, f.name), f.type.mime, f.data.length,
       createHash('sha256').update(f.data).digest(), key, scanner.name]);
    await auditClinical(c, req, ctx, 'clinical.attachment.upload', cs, 'attachment', id);
    await deps.objectStore.put(key, sealed); // last: a failed insert leaves no object behind
    return { id, name: f.name, mimeType: f.type.mime, bytes: f.data.length };
  }

  // ---- A message that carries a file (the caption, if any, is the message text and goes through the crisis rules) ----
  const messageFile = async (req: FastifyRequest, reply: FastifyReply) => {
    const { caseId } = parse(CaseParams, req.params);
    const f = await inspect(req);
    let caption = '';
    try { caption = decodeURIComponent(String(req.headers['x-caption'] ?? '')).trim().slice(0, 1000); } catch { /* ignore */ }
    const ctx = tenantCtx(req) as Ctx;
    const out = await withTx(deps.pool, ctx, async (c) => {
      const cs = await loadCase(c, req, ctx, caseId, { write: true });
      const s = sealer(deps.fieldCrypto, c, ctx.tenantId);
      const m = await sendMessage(c, req, ctx, s, cs, caption || `📎 ${f.name}`);
      const a = await store(c, req, ctx, cs, f, { messageId: m.id });
      return { id: m.id, attachment: a, crisis: m.crisis };
    });
    reply.code(201);
    return ok(out);
  };
  app.post('/cases/:caseId/messages/files', T, messageFile);
  app.post('/my-care/:caseId/messages/files', P, messageFile);

  // ---- Homework files: material from the therapist, or part of the patient's submission ----
  const homeworkFile = async (req: FastifyRequest, reply: FastifyReply) => {
    const { caseId, itemId } = parse(CaseItem, req.params);
    const ctx = tenantCtx(req) as Ctx;
    // Voice explanations come from the therapist only: a patient's audio could not go through the crisis rules.
    const f = await inspect(req, ctx.role === 'therapist');
    const out = await withTx(deps.pool, ctx, async (c) => {
      const cs = await loadCase(c, req, ctx, caseId, { write: true });
      const h = await c.query<{ status: string }>(`select status from homework where id = $1 and therapy_case_id = $2 for update`, [itemId, caseId]);
      if (!h.rows[0]) throw Errors.notFound();
      const allowed = ctx.role === 'patient' ? ['assigned', 'in_progress'] : ['assigned', 'in_progress', 'submitted', 'reviewed'];
      if (!allowed.includes(h.rows[0].status)) throw Errors.conflict('Files can no longer be added to this homework');
      const n = await c.query<{ n: number }>(`select count(*)::int as n from attachments where homework_id = $1`, [itemId]);
      if (n.rows[0]!.n >= 10) throw Errors.conflict('At most 10 files per homework');
      if (ctx.role === 'patient' && h.rows[0].status === 'assigned') await c.query(`update homework set status = 'in_progress' where id = $1`, [itemId]);
      return store(c, req, ctx, cs, f, { homeworkId: itemId });
    });
    reply.code(201);
    return ok(out);
  };
  app.post('/cases/:caseId/homework/:itemId/files', T, homeworkFile);
  app.post('/my-care/:caseId/homework/:itemId/files', P, homeworkFile);

  // ---- Download: parties of the case only; always as a download, in a sandbox, never cached ----
  app.get('/attachments/:id', { preHandler: requirePermission('clinical.party') }, async (req, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const ctx = tenantCtx(req) as Ctx;
    const f = await withTx(deps.pool, ctx, async (c) => {
      const r = await c.query<{ therapy_case_id: string; mime_type: string; name_enc: Buffer; object_key: string; purged_at: Date | null }>(
        `select therapy_case_id, mime_type, name_enc, object_key, purged_at from attachments where id = $1`, [id]);
      const a = r.rows[0];
      if (!a) throw Errors.notFound(); // RLS: parties of the case only
      const cs = await loadCase(c, req, ctx, a.therapy_case_id);
      if (a.purged_at) throw Errors.conflict('Removed by the retention policy');
      const s = sealer(deps.fieldCrypto, c, ctx.tenantId);
      const data = await deps.fieldCrypto.decryptBytes(c, { tenantId: ctx.tenantId, table: 'attachments', column: 'data', rowId: id },
        await deps.objectStore.get(a.object_key));
      await auditClinical(c, req, ctx, 'clinical.attachment.download', cs, 'attachment', id);
      return { data, mime: a.mime_type, name: (await s.dec('attachments', 'name', id, a.name_enc)) ?? 'file' };
    });
    const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    return reply
      .header('content-type', f.mime)
      .header('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .send(f.data);
  });
}
