import { buildServer, createDeps } from './app.js';
import { loadConfig } from './config.js';
import { closePool, getPool } from './lib/db.js';
import { registerRoutes } from './routes.js';

const config = loadConfig();
const deps = await createDeps(config);
const app = await buildServer(deps, registerRoutes);

const shutdown = async (): Promise<void> => {
  await app.close();
  deps.redis.disconnect();
  await closePool();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

// Loopback by default: nothing is exposed beyond this machine unless API_HOST says so (containers set 0.0.0.0).
await app.listen({ port: config.port, host: process.env.API_HOST ?? '127.0.0.1' });
/**
 * Warm-up: every new PostgreSQL backend loads the PostGIS and pgcrypto libraries on first use,
 * which costs a few hundred milliseconds. Doing it once at start keeps the first real matching
 * run inside its 2-second budget instead of triggering a (harmless, automatic) retry.
 */
async function warmUp(): Promise<void> {
  const pool = getPool();
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      const c = await pool.connect();
      try {
        await c.query("SELECT ST_Distance('POINT(-122.3 47.6)'::geography, 'POINT(-122.2 47.6)'::geography), pgp_sym_encrypt('warm', 'up'), tstzrange(now(), now() + interval '1 hour') && tstzrange(now(), now())");
      } finally {
        c.release();
      }
    }),
  );
  await deps.redis.ping();
}
await warmUp().catch((e: Error) => app.log.warn({ err: e.message }, 'warm-up failed (continuing)'));

if (config.payments.gateway === 'fake') app.log.warn('DEMO MODE: fake payment gateway — no real money moves');
