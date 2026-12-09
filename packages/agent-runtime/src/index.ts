import { SignJWT } from 'jose';
import { Kafka, logLevel } from 'kafkajs';
import { ALL_TOPICS, eventEnvelopeSchema, type EventEnvelope, type Topic } from '@fixerity/contracts';

/**
 * Shared runtime for the agent services. An agent:
 *   - consumes Kafka topics (at-least-once), deduplicating by event id through the API's inbox;
 *   - keeps no state of its own and has no database access;
 *   - talks to the rest of the system only through the shared API (never to another agent);
 *   - retries transient failures with backoff and dead-letters what it cannot process.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface ApiClient {
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<T>;
  put<T = any>(path: string, body?: unknown): Promise<T>;
}

export const isConflict = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 409;
/** Network errors, 5xx and 429 may succeed later; other 4xx never will. */
export const isTransient = (e: unknown): boolean => !(e instanceof ApiError) || e.status >= 500 || e.status === 429;

export async function signServiceToken(secret: string, service: string, ttlSeconds = 300): Promise<string> {
  return new SignJWT({ svc: service })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(`service:${service}`)
    .setIssuer('fixerity-local')
    .setAudience('fixerity-internal')
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret));
}

/** Throws ApiError for any non-2xx answer, using the API's stable error envelope. */
export function toApiError(status: number, body: unknown): ApiError {
  const err = (body as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
  return new ApiError(status, err?.code ?? 'UNKNOWN', err?.message ?? `HTTP ${status}`, err?.details);
}

export function httpApiClient(baseUrl: string, secret: string, service: string): ApiClient {
  let cached: { token: string; until: number } | null = null;
  const token = async (): Promise<string> => {
    if (!cached || cached.until < Date.now()) cached = { token: await signServiceToken(secret, service), until: Date.now() + 240_000 };
    return cached.token;
  };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    const json: unknown = text ? JSON.parse(text) : null;
    if (!res.ok) throw toApiError(res.status, json);
    return json;
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b ?? {}) };
}

export interface AgentContext {
  api: ApiClient;
  /** injectable monotonic-ish clock in milliseconds (used to measure the agent's own latency) */
  now: () => number;
  log: (message: string, extra?: Record<string, unknown>) => void;
}

export interface Agent {
  /** consumer group and inbox consumer name */
  name: string;
  topics: Topic[];
  handle(topic: Topic, evt: EventEnvelope<any>, ctx: AgentContext): Promise<void>;
}

export interface ProcessOptions {
  maxAttempts?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Processes one event for one agent: inbox dedupe -> handle with bounded retries -> mark.
 * Poison events are written to the dead-letter table instead of blocking the partition.
 */
export async function processEvent(agent: Agent, topic: Topic, evt: EventEnvelope<any>, ctx: AgentContext, opts: ProcessOptions = {}): Promise<'ok' | 'duplicate' | 'dead'> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const seen = await ctx.api.post<{ processed: boolean }>('/internal/inbox/check', { consumer: agent.name, event_id: evt.event_id });
  if (seen.processed) return 'duplicate';
  for (let attempt = 1; ; attempt++) {
    try {
      await agent.handle(topic, evt, ctx);
      await ctx.api.post('/internal/inbox/mark', { consumer: agent.name, event_id: evt.event_id });
      return 'ok';
    } catch (e) {
      if (isTransient(e) && attempt < maxAttempts) {
        await sleep((opts.backoffMs ?? 250) * 2 ** (attempt - 1));
        continue;
      }
      ctx.log('event dead-lettered', { event_id: evt.event_id, topic, error: (e as Error).message });
      await ctx.api.post('/internal/dead-letters', { consumer: agent.name, topic, event_id: evt.event_id, payload: evt as unknown as Record<string, unknown>, error: String((e as Error).message).slice(0, 1900), attempts: attempt });
      await ctx.api.post('/internal/inbox/mark', { consumer: agent.name, event_id: evt.event_id });
      return 'dead';
    }
  }
}

export interface RuntimeEnv {
  brokers: string[];
  topicPrefix: string;
  apiUrl: string;
  serviceSecret: string;
}

export function runtimeEnv(): RuntimeEnv {
  const need = (k: string): string => {
    const v = process.env[k];
    if (!v) throw new Error(`missing required environment variable ${k} (see .env.example)`);
    return v;
  };
  return {
    brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
    topicPrefix: process.env.FIXERITY_ENV === 'test' ? 'test.' : '',
    apiUrl: process.env.API_INTERNAL_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4000}`,
    serviceSecret: need('SERVICE_JWT_SECRET'),
  };
}

export const makeKafka = (env: RuntimeEnv, clientId: string): Kafka => new Kafka({ clientId, brokers: env.brokers, logLevel: logLevel.ERROR, retry: { retries: 8 } });

/** Creates the catalogue topics if they are missing (idempotent; local single-broker settings). */
export async function ensureTopics(kafka: Kafka, prefix: string, topics: readonly string[] = ALL_TOPICS): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = topics.map((t) => `${prefix}${t}`).filter((t) => !existing.has(t));
    if (missing.length) await admin.createTopics({ waitForLeaders: true, topics: missing.map((topic) => ({ topic, numPartitions: 3, replicationFactor: 1 })) });
  } finally {
    await admin.disconnect();
  }
}

const logger =
  (name: string) =>
  (message: string, extra: Record<string, unknown> = {}): void =>
    console.log(JSON.stringify({ ts: new Date().toISOString(), service: name, message, ...extra }));

export interface StartOptions {
  env: RuntimeEnv;
  api: ApiClient;
  /** defaults to one stable group per agent; tests pass a unique group */
  groupId?: string;
  fromBeginning?: boolean;
  log?: AgentContext['log'];
}

/** Connects one agent to Kafka and starts consuming. Resolves once the consumer has joined its group. */
export async function startAgent(agent: Agent, opts: StartOptions): Promise<{ stop: () => Promise<void> }> {
  const { env, api } = opts;
  const log = opts.log ?? logger(agent.name);
  const kafka = makeKafka(env, `fixerity-${agent.name}`);
  const consumer = kafka.consumer({ groupId: opts.groupId ?? `${env.topicPrefix}fixerity-${agent.name}` });
  await consumer.connect();
  for (const t of agent.topics) await consumer.subscribe({ topic: `${env.topicPrefix}${t}`, fromBeginning: opts.fromBeginning ?? true });
  const joined = new Promise<void>((resolve) => consumer.on(consumer.events.GROUP_JOIN, () => resolve()));
  const ctx: AgentContext = { api, now: () => performance.now(), log };
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      let json: unknown = null;
      try {
        json = JSON.parse(message.value?.toString('utf8') ?? 'null');
      } catch {
        /* handled as malformed below */
      }
      const parsed = eventEnvelopeSchema.safeParse(json);
      if (!parsed.success) {
        log('skipping malformed message', { topic, offset: message.offset });
        return;
      }
      const logical = topic.slice(env.topicPrefix.length) as Topic;
      // a throw here (for example the API being down) makes Kafka redeliver the message
      const outcome = await processEvent(agent, logical, parsed.data as EventEnvelope<any>, ctx);
      log('event processed', { topic: logical, event_id: parsed.data.event_id, event_type: parsed.data.event_type, outcome });
    },
  });
  await joined;
  return { stop: () => consumer.disconnect().catch(() => undefined) };
}

/** Entrypoint used by every agent's main.ts. */
export async function runAgent(agent: Agent): Promise<void> {
  const env = runtimeEnv();
  const log = logger(agent.name);
  const api = httpApiClient(env.apiUrl, env.serviceSecret, agent.name);
  await ensureTopics(makeKafka(env, `fixerity-${agent.name}-admin`), env.topicPrefix);
  // warm the HTTP connection and the service token so the first event is not the slow one
  await api.get('/internal/ticks').catch(() => undefined);
  const running = await startAgent(agent, { env, api, log });
  log('agent started', { topics: agent.topics });
  const stop = async (): Promise<void> => {
    await running.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}
