import { ensureTopics, httpApiClient, makeKafka, runtimeEnv } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { publishOutboxOnce } from './outbox.js';

/**
 * Background worker: (1) transactional-outbox publisher -> Kafka, (2) the clock for the durable
 * timers (proposal expiry, shop ACK timeout, settlement, suspension evaluator, ...). It holds no
 * state and has no database access; every timer runs inside the API, on the API's clock.
 */
loadEnv();
const env = runtimeEnv();
const api = httpApiClient(env.apiUrl, env.serviceSecret, 'worker');
const log = (message: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'worker', message, ...extra }));

const kafka = makeKafka(env, 'fixerity-worker');
await ensureTopics(kafka, env.topicPrefix);
const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
await producer.connect();

let stopping = false;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function outboxLoop(): Promise<void> {
  while (!stopping) {
    try {
      const n = await publishOutboxOnce(api, producer, env.topicPrefix);
      if (n === 0) await sleep(300);
    } catch (e) {
      log('outbox publish failed; retrying', { error: (e as Error).message });
      await sleep(2000);
    }
  }
}

async function timers(): Promise<void> {
  let catalogue: { ticks: { name: string; interval_seconds: number }[] } | null = null;
  while (!catalogue && !stopping) {
    try {
      catalogue = await api.get('/internal/ticks');
    } catch {
      log('waiting for the API');
      await sleep(2000);
    }
  }
  for (const t of catalogue?.ticks ?? []) {
    let running = false;
    const run = async (): Promise<void> => {
      if (running || stopping) return; // a timer never overlaps itself
      running = true;
      try {
        const r = await api.post<{ result: unknown }>(`/internal/tick/${t.name}`);
        const quiet = r.result === 0 || JSON.stringify(r.result) === '{"delivered":0,"duplicates":0}';
        if (!quiet) log('timer ran', { timer: t.name, result: r.result });
      } catch (e) {
        log('timer failed', { timer: t.name, error: (e as Error).message });
      } finally {
        running = false;
      }
    };
    setInterval(() => void run(), t.interval_seconds * 1000);
    void run();
  }
  log('worker started', { timers: catalogue?.ticks.length ?? 0 });
}

const stop = async (): Promise<void> => {
  stopping = true;
  await producer.disconnect().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());

void timers();
await outboxLoop();
