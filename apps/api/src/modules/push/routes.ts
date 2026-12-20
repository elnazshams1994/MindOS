import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { AppError, Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';
import { allowedEndpoint } from './webpush.ts';

const Sub = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/) }),
});

/** Device opt-in for push. Bound to the user and the login session, so signing out stops pushes to the device. */
export async function pushRoutes(app: FastifyInstance) {
  const deps = app.deps;
  const A = { preHandler: requireAuth() };
  const user = (req: { auth: { userId: string; sessionId: string } | null }) => req.auth!;

  app.get('/push/config', A, async () => ok({ enabled: !!deps.push, publicKey: deps.push?.publicKey ?? null }));

  app.post('/push/subscriptions', A, async (req, reply) => {
    if (!deps.push) throw new AppError(409, 'PUSH_DISABLED', 'Push notifications are not configured');
    const b = parse(Sub, req.body);
    if (!allowedEndpoint(b.endpoint, deps.push.allowedHosts)) throw new AppError(422, 'PUSH_ENDPOINT_NOT_ALLOWED', 'Unknown push service');
    const u = user(req);
    const id = await withTx(deps.pool, { userId: u.userId }, async (c) =>
      (await c.query<{ id: string }>(`select app.push_subscribe($1, $2, $3, $4) as id`, [u.sessionId, b.endpoint, b.keys.p256dh, b.keys.auth])).rows[0]!.id);
    reply.code(201);
    return ok({ id });
  });

  app.post('/push/subscriptions/remove', A, async (req) => {
    const { endpoint } = parse(z.object({ endpoint: z.string().url().max(1000) }), req.body);
    const u = user(req);
    const r = await withTx(deps.pool, { userId: u.userId }, (c) =>
      c.query(`update push_subscriptions set revoked_at = now(), revoke_reason = 'user' where endpoint = $1 and user_id = $2 and revoked_at is null`, [endpoint, u.userId]));
    if (!r.rowCount) throw Errors.notFound();
    return ok({ removed: true });
  });

  // "Send me a test": neutral text to this session's devices only.
  app.post('/push/test', { ...A, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    if (!deps.push) throw new AppError(409, 'PUSH_DISABLED', 'Push notifications are not configured');
    const u = user(req);
    const subs = await withTx(deps.pool, { userId: u.userId }, async (c) =>
      (await c.query<{ id: string; endpoint: string; p256dh: string; auth: string }>(
        `select id, endpoint, p256dh, auth from push_subscriptions where user_id = $1 and session_id = $2 and revoked_at is null`, [u.userId, u.sessionId])).rows);
    if (!subs.length) throw Errors.notFound();
    let sent = 0;
    for (const s of subs) {
      if ((await deps.push.sender.send(s, { title: 'MindOS', body: 'اعلان‌ها روی این دستگاه فعال است.', url: '/', tag: 'test' })) === 'sent') sent++;
    }
    return ok({ sent, devices: subs.length });
  });
}
