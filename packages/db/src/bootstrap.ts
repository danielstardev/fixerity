import pg from 'pg';
import { requireEnv } from './env.js';

/**
 * One-time local setup, run as the Postgres superuser: creates the owner/app roles, the dev and
 * test databases, and the extensions (PostGIS needs superuser). Safe to re-run.
 */
const ident = (s: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unsafe identifier ${s}`);
  return `"${s}"`;
};

async function main(): Promise<void> {
  const superUrl = requireEnv('PG_SUPERUSER_URL');
  const admin = new URL(requireEnv('DATABASE_ADMIN_URL'));
  const app = new URL(requireEnv('DATABASE_URL'));
  const testAdmin = new URL(requireEnv('TEST_DATABASE_ADMIN_URL'));
  const roles = [
    { name: admin.username, password: decodeURIComponent(admin.password) },
    { name: app.username, password: decodeURIComponent(app.password) },
  ];
  const databases = [admin.pathname.slice(1), testAdmin.pathname.slice(1)];

  const root = new pg.Client({ connectionString: superUrl });
  await root.connect();
  for (const r of roles) {
    const exists = (await root.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r.name])).rowCount;
    // Role DDL cannot take bind parameters; quote_literal() produces a safely escaped literal.
    const lit = (await root.query('SELECT quote_literal($1::text) AS lit', [r.password])).rows[0].lit as string;
    await root.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${ident(r.name)} LOGIN PASSWORD ${lit}`);
    console.log(`${exists ? 'updated' : 'created'} role ${r.name}`);
  }
  for (const db of databases) {
    const exists = (await root.query('SELECT 1 FROM pg_database WHERE datname = $1', [db])).rowCount;
    if (!exists) {
      await root.query(`CREATE DATABASE ${ident(db)} OWNER ${ident(admin.username)}`);
      console.log(`created database ${db}`);
    }
  }
  await root.end();

  for (const db of databases) {
    const u = new URL(superUrl);
    u.pathname = `/${db}`;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    for (const ext of ['postgis', 'btree_gist', 'pgcrypto']) await c.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    await c.query(`GRANT ALL ON SCHEMA public TO ${ident(admin.username)}`);
    await c.end();
    console.log(`extensions ready in ${db}`);
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
