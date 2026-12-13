import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from './errors.ts';

/**
 * Idempotency for critical state changes (SDS Ch11): a repeated request with the same
 * Idempotency-Key from the same user on the same route returns the first response.
 */
export async function idempotent<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  route: string,
  run: () => Promise<{ status: number; body: T }>,
): Promise<T> {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) {
    throw Errors.unprocessable('Idempotency-Key header (8-100 chars) is required');
  }
  const userId = req.auth?.userId;
  if (!userId) throw Errors.unauthenticated();
  const pool = req.server.deps.pool;

  const prev = await pool.query<{ status_code: number; response_body: T }>(
    `select status_code, response_body from idempotency_keys where user_id = $1 and route = $2 and key = $3`,
    [userId, route, key],
  );
  if (prev.rows[0]) {
    reply.header('idempotent-replay', 'true').code(prev.rows[0].status_code);
    return prev.rows[0].response_body;
  }
  const { status, body } = await run();
  await pool.query(
    `insert into idempotency_keys (key, user_id, route, status_code, response_body)
     values ($1, $2, $3, $4, $5) on conflict do nothing`,
    [key, userId, route, status, JSON.stringify(body)],
  );
  reply.code(status);
  return body;
}
