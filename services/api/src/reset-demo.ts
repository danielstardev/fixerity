import pg from 'pg';
import { Redis } from 'ioredis';
import { databaseUrl } from '@fixerity/db';
import { loadConfig } from './config.js';
import { closePool, initPool } from './lib/db.js';
import { DEMO_PASSWORD, seedDemo } from './seed.js';

/**
 * DESTRUCTIVE (demo data only): empties every table of the local database and seeds the demo
 * data set again. Used by `pnpm e2e` so the browser test starts from a known state.
 * Refuses to run in production.
 */
const config = loadConfig();
if (config.env === 'production') throw new Error('reset-demo must never run in production');
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(databaseUrl('admin'))) throw new Error('reset-demo only runs against a local database');

const admin = new pg.Client({ connectionString: databaseUrl('admin') });
await admin.connect();
const tables = (await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations','spatial_ref_sys')")).rows as { tablename: string }[];
const names = tables.map((t) => `"${t.tablename}"`);
await admin.query('BEGIN');
for (const n of names) await admin.query(`ALTER TABLE ${n} DISABLE TRIGGER USER`);
await admin.query(`TRUNCATE ${names.join(', ')} RESTART IDENTITY CASCADE`);
for (const n of names) await admin.query(`ALTER TABLE ${n} ENABLE TRIGGER USER`);
await admin.query('COMMIT');
await admin.end();

const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
const keys = await redis.keys(`${config.redisPrefix}*`);
if (keys.length) await redis.del(...keys);
redis.disconnect();

initPool(config.databaseUrl);
await seedDemo({ piiKey: config.piiKey, now: new Date(), gateway: config.payments.gateway });
await closePool();
console.log(`Demo data reset and seeded (${names.length} tables emptied). Password for every demo account: ${DEMO_PASSWORD}`);
