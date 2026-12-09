import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { databaseUrl, repoRoot } from './env.js';

/**
 * Forward-only SQL migration runner using Flyway file naming (V<n>__<name>.sql) and checksum
 * validation, so the same files run under real Flyway in production (source 5.5).
 * Flyway itself is not required for local boot.
 */
export async function migrate(connectionString = databaseUrl('admin'), log: (m: string) => void = console.log): Promise<number> {
  const dir = join(repoRoot(), 'db', 'migrations');
  const files = readdirSync(dir)
    .map((f) => ({ f, m: /^V(\d+)__(.+)\.sql$/.exec(f) }))
    .filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
    .map(({ f, m }) => ({ file: f, version: Number(m[1]), name: m[2]!, sql: readFileSync(join(dir, f), 'utf8') }))
    .sort((a, b) => a.version - b.version);

  const client = new pg.Client({ connectionString });
  await client.connect();
  let applied = 0;
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum CHAR(64) NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const rows = (await client.query('SELECT version, checksum FROM schema_migrations')).rows as { version: number; checksum: string }[];
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const mig of files) {
      const checksum = createHash('sha256').update(mig.sql.replace(/\r\n/g, '\n')).digest('hex');
      const prior = done.get(mig.version);
      if (prior) {
        if (prior.trim() !== checksum) {
          throw new Error(`migration ${mig.file} was modified after being applied (forward-only: add a new migration)`);
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(mig.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1,$2,$3)', [mig.version, mig.name, checksum]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${mig.file} failed: ${(e as Error).message}`);
      }
      applied += 1;
      log(`applied ${mig.file}`);
    }
    log(applied === 0 ? 'database is up to date' : `${applied} migration(s) applied`);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    await client.end();
  }
  return applied;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  migrate().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
