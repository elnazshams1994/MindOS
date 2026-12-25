// Phase 8: attachments on messages and homework — type allowlist, malware scan (fail closed), encryption, access, retention.
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClamdScanner } from '../src/modules/attachments/scanner.ts';
import { detectType, safeFileName } from '../src/modules/attachments/filetype.ts';
import { purgeAttachments } from '../src/modules/retention/engine.ts';
import type { MemoryObjectStore } from '../src/modules/voice/store.ts';
import { activeCare, api, loginAs, makeApp, MANAGER_A, newPatient, newStaff, setupTherapist, type Session, type TestCtx } from './helpers.ts';

let t: TestCtx;
beforeAll(async () => { t = await makeApp({ otpMaxPerWindow: 1000 }); });
afterAll(async () => { await t.close(); });

const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('synthetic test document — فایل آزمایشی\n'), Buffer.from('%%EOF\n')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const EICAR = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');

function upload(s: Session, url: string, data: Buffer, name = 'file', extra: Record<string, string> = {}, ctx = t) {
  return ctx.app.inject({ method: 'POST', url: '/api/v1' + url, payload: data,
    headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), ...extra } });
}
async function careFixture(ctx = t) {
  const th = await setupTherapist(ctx);
  const p = await newPatient(ctx);
  await activeCare(ctx, p, th, 0);
  const caseId = (await api(ctx, th.s).get('/cases')).json().data[0].id as string;
  return { th, p, caseId };
}

describe('file type allowlist', () => {
  it('decides the type from the bytes, refuses active content, and cleans the name', () => {
    expect(detectType(PDF)?.mime).toBe('application/pdf');
    expect(detectType(PNG)?.mime).toBe('image/png');
    expect(detectType(Buffer.from('یادداشت ساده‌ی متنی'))?.ext).toBe('txt');
    expect(detectType(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(detectType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(detectType(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]))).toBeNull();          // Windows executable
    expect(detectType(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))).toBeNull();   // zip / Office
    expect(safeFileName(encodeURIComponent('../../etc/گزارش.exe'), detectType(PDF)!)).toBe('گزارش.pdf');
    expect(safeFileName('', detectType(PNG)!)).toBe('file.png');
  });
});

describe('message attachments', () => {
  it('a file sent by the therapist is stored encrypted and only the two parties can download it', async () => {
    const f = await careFixture();
    const r = await upload(f.th.s, `/cases/${f.caseId}/messages/files`, PDF, 'برگه‌ی تمرین.pdf', { 'x-caption': encodeURIComponent('برگه‌ی این هفته') });
    expect(r.statusCode).toBe(201);
    const att = r.json().data.attachment;
    expect(att).toMatchObject({ name: 'برگه‌ی تمرین.pdf', mimeType: 'application/pdf', bytes: PDF.length });

    const sealed = (t.deps.objectStore as MemoryObjectStore).objects.get(`${(await t.admin.query(`select tenant_id from attachments where id = $1`, [att.id])).rows[0].tenant_id}/${att.id}/0`)!;
    expect(sealed.includes(Buffer.from('synthetic test document'))).toBe(false);

    const thread = (await api(t, f.p).get(`/my-care/${f.caseId}/messages`)).json().data;
    const msg = thread.find((m: { id: string }) => m.id === r.json().data.id);
    expect(msg.body).toBe('برگه‌ی این هفته');
    expect(msg.attachments[0].name).toBe('برگه‌ی تمرین.pdf');

    const d = await api(t, f.p).get(`/attachments/${att.id}`);
    expect(d.statusCode).toBe(200);
    expect(d.rawPayload.equals(PDF)).toBe(true);
    expect(d.headers['content-disposition']).toMatch(/^attachment; /);
    expect(d.headers['content-security-policy']).toMatch(/sandbox/);
    expect(d.headers['cache-control']).toBe('no-store');
    const audited = await t.admin.query(`select count(*)::int as n from audit_records where action = 'clinical.attachment.download' and resource_id = $1`, [att.id]);
    expect(audited.rows[0].n).toBe(1);

    const other = await setupTherapist(t);
    expect((await api(t, other.s).get(`/attachments/${att.id}`)).statusCode).toBe(404);
    const otherPatient = await newPatient(t);
    expect((await api(t, otherPatient).get(`/attachments/${att.id}`)).statusCode).toBe(404);
    const reception = await newStaff(t, 'reception');
    expect((await api(t, reception).get(`/attachments/${att.id}`)).statusCode).toBe(403);
    const manager = await loginAs(t, MANAGER_A, 'clinic_manager');
    expect((await api(t, manager).get(`/attachments/${att.id}`)).statusCode).toBe(403);
    // A patient cannot post into someone else's case.
    expect((await upload(otherPatient, `/my-care/${f.caseId}/messages/files`, PDF)).statusCode).toBe(404);
  });

  it('refuses unsupported types and malware; nothing is stored; a blocked upload raises an alert', async () => {
    const f = await careFixture();
    const count = async () => (await t.admin.query(`select count(*)::int as n from attachments where therapy_case_id = $1`, [f.caseId])).rows[0].n;
    const html = await upload(f.p, `/my-care/${f.caseId}/messages/files`, Buffer.from('<html><body>x</body></html>'), 'a.txt');
    expect(html.statusCode).toBe(422);
    expect(html.json().error.code).toBe('UNSUPPORTED_FILE_TYPE');
    const virus = await upload(f.p, `/my-care/${f.caseId}/messages/files`, EICAR, 'eicar.txt');
    expect(virus.statusCode).toBe(422);
    expect(virus.json().error.code).toBe('MALWARE_DETECTED');
    expect(await count()).toBe(0);
    const msgs = await t.admin.query(`select count(*)::int as n from messages where therapy_case_id = $1`, [f.caseId]);
    expect(msgs.rows[0].n).toBe(0);
    const ev = await t.admin.query(`select details from security_events where event_type = 'malware_upload_blocked' order by occurred_at desc limit 1`);
    expect(ev.rows[0].details.signature).toBe('Eicar-Test-Signature');
    const alert = await t.admin.query(`select severity from security_alerts where rule = 'malware_upload' and status = 'open'`);
    expect(alert.rows[0].severity).toBe('high');
  });

  it('a patient caption goes through the crisis rules like any message', async () => {
    const f = await careFixture();
    const r = await upload(f.p, `/my-care/${f.caseId}/messages/files`, PNG, 'photo.png', { 'x-caption': encodeURIComponent('دیگر نمی‌خواهم زنده بمانم') });
    expect(r.statusCode).toBe(201);
    expect(r.json().data.crisis).not.toBeNull();
  });

  it('fails closed when the scanner is unreachable', async () => {
    const closed = createServer();
    await new Promise<void>((res) => closed.listen(0, '127.0.0.1', res));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((res) => closed.close(() => res()));
    const t2 = await makeApp({ otpMaxPerWindow: 1000, scanner: new ClamdScanner('127.0.0.1', port, 2000) });
    try {
      const f = await careFixture(t2);
      const r = await upload(f.p, `/my-care/${f.caseId}/messages/files`, PDF, 'a.pdf', {}, t2);
      expect(r.statusCode).toBe(503);
      expect(r.json().error.code).toBe('SCANNER_UNAVAILABLE');
      expect((await t2.admin.query(`select count(*)::int as n from attachments where therapy_case_id = $1`, [f.caseId])).rows[0].n).toBe(0);
    } finally { await t2.close(); }
  });
});

describe('ClamAV protocol', () => {
  it('streams the file with INSTREAM and reads OK / FOUND answers', async () => {
    const answers = ['stream: OK\0', 'stream: Win.Test.EICAR_HDB-1 FOUND\0', 'INSTREAM size limit exceeded. ERROR\0'];
    let i = 0;
    const received: Buffer[] = [];
    const srv = createServer((sock) => {
      const parts: Buffer[] = [];
      sock.on('data', (d: Buffer) => {
        parts.push(d);
        const all = Buffer.concat(parts);
        if (all.length >= 14 && all.subarray(all.length - 4).equals(Buffer.alloc(4))) { received.push(all); sock.end(answers[i++]!); }
      });
    });
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    const s = new ClamdScanner('127.0.0.1', (srv.address() as AddressInfo).port);
    try {
      expect(await s.scan(Buffer.from('hello'))).toEqual({ clean: true });
      expect(received[0]!.subarray(0, 10).toString()).toBe('zINSTREAM\0');
      expect(received[0]!.readUInt32BE(10)).toBe(5);
      expect(await s.scan(Buffer.from('x'))).toEqual({ clean: false, signature: 'Win.Test.EICAR_HDB-1' });
      await expect(s.scan(Buffer.from('y'))).rejects.toThrow('clamd error');
    } finally { srv.close(); }
  });
});

describe('homework files and retention', () => {
  it('a voice explanation: from the therapist on homework only', async () => {
    const f = await careFixture();
    const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypiso5'), Buffer.alloc(32, 1)]);
    const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from('webm'), Buffer.alloc(32, 1)]);
    const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(32, 0)]);
    const hw = (await api(t, f.th.s).post(`/cases/${f.caseId}/homework`, { kind: 'text', title: 'تنفس شکمی' })).json().data.id;
    const theirs = `/cases/${f.caseId}/homework/${hw}/files`;
    for (const [data, mime] of [[MP4, 'audio/mp4'], [WEBM, 'audio/webm'], [OGG, 'audio/ogg']] as const) {
      const r = await upload(f.th.s, theirs, data, 'توضیح صوتی');
      expect(r.statusCode).toBe(201);
      expect(r.json().data.mimeType).toBe(mime);
    }
    const h = (await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.homework[0];
    expect(h.status).toBe('assigned');
    expect(h.attachments).toHaveLength(3);
    const d = await api(t, f.p).get(`/attachments/${h.attachments[0].id}`);
    expect(d.headers['content-type']).toBe('audio/mp4');
    expect(d.rawPayload.equals(MP4)).toBe(true);
    const refused = [
      await upload(f.p, `/my-care/${f.caseId}/homework/${hw}/files`, MP4),
      await upload(f.p, `/my-care/${f.caseId}/messages/files`, WEBM),
      await upload(f.th.s, `/cases/${f.caseId}/messages/files`, OGG),
    ];
    expect(refused.map((r) => r.json().error.code)).toEqual(Array(3).fill('UNSUPPORTED_FILE_TYPE'));
  });

  it('the patient adds files while working on homework, not after submitting; the therapist can add material', async () => {
    const f = await careFixture();
    const hw = (await api(t, f.th.s).post(`/cases/${f.caseId}/homework`, { kind: 'text', title: 'ثبت افکار روزانه' })).json().data.id;
    const up = await upload(f.p, `/my-care/${f.caseId}/homework/${hw}/files`, PNG, 'برگه.png');
    expect(up.statusCode).toBe(201);
    const mine = (await api(t, f.p).get(`/my-care/${f.caseId}`)).json().data.homework.find((h: { id: string }) => h.id === hw);
    expect(mine.status).toBe('in_progress');
    expect(mine.attachments).toHaveLength(1);
    expect((await api(t, f.p).put(`/my-care/${f.caseId}/homework/${hw}`, { response: 'انجام شد', submit: true })).statusCode).toBe(200);
    expect((await upload(f.p, `/my-care/${f.caseId}/homework/${hw}/files`, PNG)).statusCode).toBe(409);
    expect((await upload(f.th.s, `/cases/${f.caseId}/homework/${hw}/files`, PDF, 'راهنما.pdf')).statusCode).toBe(201);
    const view = (await api(t, f.th.s).get(`/cases/${f.caseId}`)).json().data.homework.find((h: { id: string }) => h.id === hw);
    expect(view.attachments.map((a: { uploaderRole: string }) => a.uploaderRole)).toEqual(['patient', 'therapist']);
  });

  it('attachments follow the message retention policy: the encrypted object is deleted and the row emptied', async () => {
    const f = await careFixture();
    const att = (await upload(f.p, `/my-care/${f.caseId}/messages/files`, PDF, 'old.pdf')).json().data.attachment;
    const row = (await t.admin.query(`select tenant_id, object_key from attachments where id = $1`, [att.id])).rows[0];
    await t.admin.query(`update retention_policies set retain_days = 30 where tenant_id = $1 and data_type = 'message'`, [row.tenant_id]);
    await t.admin.query(`update attachments set created_at = now() - interval '40 days' where id = $1`, [att.id]);
    // Only the attachment step: the full tick is global and would race with the Phase 6 retention test.
    await purgeAttachments(t.deps); // checked by the end state, whichever tick purged it
    expect((t.deps.objectStore as MemoryObjectStore).objects.has(row.object_key)).toBe(false);
    expect((await api(t, f.p).get(`/attachments/${att.id}`)).statusCode).toBe(409);
    const thread = (await api(t, f.p).get(`/my-care/${f.caseId}/messages`)).json().data;
    expect(thread.flatMap((m: { attachments: { purged: boolean; name: string | null }[] }) => m.attachments).find((a: { purged: boolean }) => a.purged)?.name).toBeNull();
    await t.admin.query(`update retention_policies set retain_days = null where tenant_id = $1 and data_type = 'message'`, [row.tenant_id]);
  });
});
