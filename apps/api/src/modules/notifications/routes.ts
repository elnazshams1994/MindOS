import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission, tenantCtx } from '../../lib/authz.ts';
import { withTx } from '../../lib/db.ts';
import { Errors } from '../../lib/errors.ts';
import { ok, parse } from '../../lib/http.ts';

export async function notificationRoutes(app: FastifyInstance) {
  const deps = app.deps;

  app.get('/notifications', { preHandler: requirePermission('notifications.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(
        `select n.id, n.kind, n.appointment_id as "appointmentId", n.created_at as "createdAt", n.read_at as "readAt",
                lower(a.period) as "appointmentStart"
           from notifications n left join appointments a on a.id = n.appointment_id
          where n.user_id = $1 and n.channel = 'in_app' order by n.created_at desc limit 50`,
        [ctx.userId],
      ));
    return ok(r.rows, { unread: r.rows.filter((x) => !x.readAt).length });
  });

  app.post('/notifications/:id/read', { preHandler: requirePermission('notifications.self') }, async (req) => {
    const ctx = tenantCtx(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const r = await withTx(deps.pool, ctx, (c) =>
      c.query(`update notifications set read_at = coalesce(read_at, now()) where id = $1 and user_id = $2 and channel = 'in_app'`, [id, ctx.userId]));
    if (!r.rowCount) throw Errors.notFound();
    return ok({ id });
  });
}
