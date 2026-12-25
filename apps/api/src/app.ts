import { pushRoutes } from './modules/push/routes.ts';
import { intakeRoutes } from './modules/intake/routes.ts';
import { attachmentRoutes } from './modules/attachments/routes.ts';
import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError } from './lib/errors.ts';
import { ok } from './lib/http.ts';
import type { Deps } from './lib/types.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { resolveAuth } from './modules/auth/session.ts';
import { clinicRoutes } from './modules/clinic/routes.ts';
import { consentRoutes } from './modules/consent/routes.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { careRoutes } from './modules/care/routes.ts';
import { clinicalRoutes } from './modules/clinical/routes.ts';
import { voiceRoutes } from './modules/voice/routes.ts';
import { aiRoutes } from './modules/ai/routes.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import { platformRoutes } from './modules/platform/routes.ts';
import { privacyRoutes } from './modules/privacy/routes.ts';
import { notificationRoutes } from './modules/notifications/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { deskRoutes } from './modules/desk/routes.ts';
import { waitlistRoutes } from './modules/waitlist/routes.ts';
import { schedulingRoutes } from './modules/scheduling/routes.ts';
import { therapistRoutes } from './modules/therapists/routes.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function buildApp(deps: Deps, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          level: deps.config.isProd ? 'info' : 'debug',
          // Never log credentials, tokens or cookies (SDS Ch12 logging rules).
          redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
          // Query strings can carry search terms (patient names, phone numbers): log the path only, never the body.
          serializers: {
            req: (r: { method: string; url: string; id: string }) => ({ method: r.method, path: r.url.split('?')[0], id: r.id }),
          },
        }
      : false,
    bodyLimit: 64 * 1024,
    trustProxy: deps.config.TRUST_PROXY ? deps.config.TRUST_PROXY.split(',').map((x) => x.trim()).filter(Boolean) : false,
    // Correlation ID: accept a well-formed incoming one, otherwise generate.
    genReqId: (req) => {
      const h = req.headers['x-correlation-id'];
      return typeof h === 'string' && UUID_RE.test(h) ? h : randomUUID();
    },
  });

  app.decorate('deps', deps);
  app.decorateRequest('auth', null);

  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } });
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  await app.register(rateLimit, { max: deps.globalRateLimitMax ?? 300, timeWindow: '1 minute', keyGenerator: (req) => req.ip || 'unknown' });

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
    reply.header('cache-control', 'no-store');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details, correlationId: req.id } });
    }
    const e = err as { statusCode?: number; code?: string };
    if (e.statusCode === 429) {
      return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later', correlationId: req.id } });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: { code: 'BAD_REQUEST', message: 'Malformed request', correlationId: req.id } });
    }
    req.log.error({ err: { type: (err as Error).name, code: e.code } }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'An unexpected error occurred', correlationId: req.id } });
  });

  await app.register(
    async (api) => {
      api.addHook('preHandler', async (req) => {
        req.auth = await resolveAuth(req);
      });
      api.get('/health', async () => ok({ status: 'ok' }));
      await api.register(authRoutes);
      await api.register(identityRoutes);
      await api.register(consentRoutes);
      await api.register(clinicRoutes);
      await api.register(therapistRoutes);
      await api.register(careRoutes);
      await api.register(schedulingRoutes);
      await api.register(paymentRoutes);
      await api.register(deskRoutes);
      await api.register(waitlistRoutes);
      await api.register(notificationRoutes);
      await api.register(clinicalRoutes);
      await api.register(voiceRoutes);
      await api.register(aiRoutes);
      await api.register(adminRoutes);
      await api.register(platformRoutes);
      await api.register(privacyRoutes);
      await api.register(attachmentRoutes);
      await api.register(pushRoutes);
      await api.register(intakeRoutes);
    },
    { prefix: '/api/v1' },
  );

  return app;
}
