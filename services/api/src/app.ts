import { createHash, randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { join } from 'node:path';
import { createClassifier, createInterpreter, createTalker, remoteClassifier, type Interpreter, type Talker } from '@fixerity/customer-agent';
import { repoRoot } from '@fixerity/db';
import { InvalidTransitionError, OffsetClock, systemClock, type Classifier, type Role } from '@fixerity/domain';
import { sha256, signServiceToken, verifyCognitoToken, verifyLocalToken, verifyServiceToken } from './auth/tokens.js';
import { MockGeocoder, type Geocoder } from './lib/geocoder.js';
import { LocalStorage, type ObjectStorage } from './lib/storage.js';
import { MAX_UPLOAD_BYTES, UPLOAD_MIME_TYPES } from './lib/util.js';
import { FakeGateway } from './payments/fake.js';
import type { PaymentGateway } from './payments/gateway.js';
import { StripeGateway } from './payments/stripe.js';
import type { Config } from './config.js';
import { SERVICE_CTX, getPool, initPool, withTx, type Ctx } from './lib/db.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from './lib/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    ctx: Ctx | null;
    idem?: { redisKey: string; payloadHash: string };
  }
}

export interface Deps {
  config: Config;
  clock: OffsetClock;
  redis: Redis;
  /** Adapters are read at call time (deps.gateway, ...) so tests can substitute them. */
  gateway: PaymentGateway;
  storage: ObjectStorage;
  geocoder: Geocoder;
  classifier: Classifier;
  /** turns what an owner or customer says to their agent into a structured update */
  interpreter: Interpreter;
  /** writes the lines of the conversations between a customer's agent and the matched shops' agents */
  talker: Talker;
  /** every registered route, for the OpenAPI document */
  routes: { method: string; url: string }[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID_RE.test(s);

/** Strict runtime validation; unknown shapes never reach handlers. */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw badRequest(
      'request validation failed',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

/** Path ids must be UUIDs; anything else is answered exactly like a resource the caller cannot see. */
export function uuidParam(req: FastifyRequest, name: string): string {
  const v = (req.params as Record<string, string>)[name];
  if (!isUuid(v)) throw forbidden();
  return v;
}

export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.ctx) throw unauthorized();
    if (!roles.includes(req.ctx.role)) throw forbidden();
  };
}

/** Internal endpoints: service tokens only (agents and the worker). */
export const requireService = requireRole('service');

export function ctxOf(req: FastifyRequest): Ctx {
  if (!req.ctx) throw unauthorized();
  return req.ctx;
}

export async function createDeps(config: Config): Promise<Deps> {
  initPool(config.databaseUrl);
  const redis = new Redis(config.redisUrl, { keyPrefix: config.redisPrefix, maxRetriesPerRequest: 2, lazyConnect: false });
  const clock = new OffsetClock(systemClock, 0);
  const gateway: PaymentGateway =
    config.payments.gateway === 'stripe'
      ? new StripeGateway(config.payments.stripeSecretKey, config.payments.stripeWebhookSecret)
      : new FakeGateway(getPool, clock, config.payments.fakeWebhookSecret);
  const storage = new LocalStorage(join(repoRoot(), config.storageDir), config.publicUrl, sha256(`storage:${config.auth.jwtSecret}`));
  const classifier = config.ca.serviceUrl
    ? remoteClassifier(config.ca.serviceUrl, () => signServiceToken(config.auth.serviceJwtSecret, 'api'))
    : createClassifier({
        mode: config.ca.classifier,
        openaiApiKey: config.ca.openaiApiKey,
        openaiModel: config.ca.openaiModel,
        onFallback: (reason) => console.warn(`[ca] OpenAI unavailable, used the local keyword classifier: ${reason}`),
      });
  const interpreter = createInterpreter({
    mode: config.ca.classifier,
    openaiApiKey: config.ca.openaiApiKey,
    openaiModel: config.ca.openaiAgentModel,
    onFallback: (reason) => console.warn(`[agent] OpenAI unavailable, used the keyword interpreter: ${reason}`),
  });
  const talker = createTalker({
    mode: config.ca.classifier,
    openaiApiKey: config.ca.openaiApiKey,
    openaiModel: config.talks.openaiModel,
    timeoutMs: 15_000,
    onFallback: (reason) => console.warn(`[talk] OpenAI unavailable, the line was written without the model: ${reason}`),
  });
  const deps: Deps = { config, clock, redis, gateway, storage, geocoder: new MockGeocoder(), classifier, interpreter, talker, routes: [] };
  await refreshClockOffset(deps);
  return deps;
}

/** The demo clock offset is persisted so it survives restarts and is shared by every process. */
export async function refreshClockOffset(deps: Deps): Promise<void> {
  if (!deps.config.demoControls) return;
  const r = await getPool().query("SELECT value FROM system_settings WHERE key = 'demo_clock_offset_ms'");
  deps.clock.setOffsetMs(Number((r.rows[0] as { value?: number } | undefined)?.value ?? 0));
}

const IDEM_TTL_SECONDS = 24 * 3600;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function buildServer(deps: Deps, registerRoutes: (app: FastifyInstance, deps: Deps) => void | Promise<void>): Promise<FastifyInstance> {
  const { config, redis } = deps;
  const app = Fastify({
    logger: config.isTest ? false : { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    genReqId: () => randomUUID(),
    bodyLimit: 1_048_576,
  });
  await app.register(cors, {
    origin: config.webOrigin,
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['x-request-id', 'idempotent-replay'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  // Keep the raw bytes: webhook signatures are verified over the exact payload received.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as FastifyRequest & { rawBody?: Buffer }).rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch {
      done(badRequest('request body is not valid JSON'), undefined);
    }
  });

  // Signed uploads carry raw file bytes (validated against the declared MIME type by the handler).
  app.addContentTypeParser([...UPLOAD_MIME_TYPES], { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES + 1024 }, (_req, body, done) => done(null, body));

  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (m !== 'HEAD' && m !== 'OPTIONS') deps.routes.push({ method: m, url: r.url });
  });

  app.decorateRequest('ctx', null);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('cache-control', 'no-store');
    const header = req.headers.authorization;
    if (!header) return;
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw unauthorized('malformed Authorization header');
    const corr = isUuid(req.headers['x-correlation-id']) ? (req.headers['x-correlation-id'] as string) : req.id;
    try {
      if (req.url.startsWith('/internal/')) {
        const c = await verifyServiceToken(config, token);
        req.ctx = { ...SERVICE_CTX, requestId: req.id, correlationId: corr, identityId: null };
        (req.ctx as Ctx & { service?: string }).service = c.service;
      } else if (config.auth.adapter === 'cognito') {
        const { sub } = await verifyCognitoToken(config, token);
        const row = await withTx(SERVICE_CTX, (tx) =>
          tx.query('SELECT identity_id, role, customer_id, shop_id FROM identities WHERE external_sub = $1 AND disabled_at IS NULL', [sub]),
        );
        const i = row.rows[0] as { identity_id: string; role: Role; customer_id: string | null; shop_id: string | null } | undefined;
        if (!i) throw new Error('unknown subject');
        req.ctx = { role: i.role, identityId: i.identity_id, customerId: i.customer_id, shopId: i.shop_id, requestId: req.id, correlationId: corr };
      } else {
        const c = await verifyLocalToken(config, token);
        req.ctx = { role: c.role, identityId: c.identityId, customerId: c.customerId, shopId: c.shopId, requestId: req.id, correlationId: corr };
      }
    } catch {
      throw unauthorized('invalid or expired token');
    }
  });

  /**
   * Idempotency (source 7.3): every mutating endpoint accepts an Idempotency-Key (UUID). The
   * response is cached for 24h, scoped by caller + method + path and bound to a payload hash;
   * reuse with a different payload is a 409. Money operations additionally keep durable
   * operation keys in Postgres (payment_operations), which outlive this cache.
   */
  app.addHook('preHandler', async (req, reply) => {
    if (!MUTATING.has(req.method)) return;
    const key = req.headers['idempotency-key'];
    if (key === undefined) return;
    if (!isUuid(key)) throw badRequest('Idempotency-Key must be a UUID');
    const who = req.ctx?.identityId ?? (req.ctx as (Ctx & { service?: string }) | null)?.service ?? `anon:${req.ip}`;
    const path = req.url.split('?')[0]!;
    const redisKey = `idem:${who}:${req.method}:${path}:${key}`;
    const payloadHash = createHash('sha256').update((req as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0)).digest('hex');
    const fresh = await redis.set(redisKey, JSON.stringify({ state: 'pending', payloadHash }), 'EX', 60, 'NX');
    if (fresh === 'OK') {
      req.idem = { redisKey, payloadHash };
      return;
    }
    const prior = JSON.parse((await redis.get(redisKey)) ?? '{}') as { state?: string; payloadHash?: string; status?: number; body?: string };
    if (prior.payloadHash !== payloadHash) throw conflict('IDEMPOTENCY_KEY_REUSED', 'this Idempotency-Key was already used with a different request');
    if (prior.state !== 'done') throw conflict('IDEMPOTENCY_IN_PROGRESS', 'a request with this Idempotency-Key is still being processed');
    reply.header('idempotent-replay', 'true').header('content-type', 'application/json; charset=utf-8').code(prior.status ?? 200);
    return reply.send(prior.body ?? '');
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.idem || reply.getHeader('idempotent-replay')) return payload;
    if (reply.statusCode >= 500) {
      await redis.del(req.idem.redisKey); // a failed attempt may be retried with the same key
    } else {
      const body = typeof payload === 'string' ? payload : '';
      await redis.set(req.idem.redisKey, JSON.stringify({ state: 'done', payloadHash: req.idem.payloadHash, status: reply.statusCode, body }), 'EX', IDEM_TTL_SECONDS);
    }
    return payload;
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found', request_id: req.id } });
  });

  app.setErrorHandler((err, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, request_id: req.id, ...(err.details !== undefined ? { details: err.details } : {}) } });
    }
    if (err instanceof InvalidTransitionError) {
      return reply.code(409).send({ error: { code: 'INVALID_TRANSITION', message: err.message, request_id: req.id } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: 'request validation failed', request_id: req.id } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_INPUT', message: 'request could not be processed', request_id: req.id } });
    }
    // Never leak internals: log server-side, return an opaque envelope.
    req.log.error({ err: { message: (err as Error).message, code: (err as { code?: string }).code } }, 'unhandled error');
    if (config.isTest) console.error(err);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'internal error', request_id: req.id } });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_req, reply) => {
    const checks: Record<string, boolean> = { postgres: false, redis: false };
    try {
      await getPool().query('SELECT 1');
      checks.postgres = true;
    } catch {
      /* reported below */
    }
    try {
      checks.redis = (await redis.ping()) === 'PONG';
    } catch {
      /* reported below */
    }
    const ok = Object.values(checks).every(Boolean);
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ready' : 'not_ready', checks });
  });

  await registerRoutes(app, deps);
  return app;
}
