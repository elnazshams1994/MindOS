import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Errors } from './errors.ts';

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    // Report field paths and messages only — never echo submitted values (they may be sensitive).
    throw Errors.unprocessable(
      'Validation failed',
      r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

export const Pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export function ok<T>(data: T, meta: Record<string, unknown> = {}) {
  return { data, meta };
}

export function clientIp(req: FastifyRequest): string | null {
  return req.ip || null;
}
