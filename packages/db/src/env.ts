import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (the folder holding pnpm-workspace.yaml). */
export function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    dir = resolve(dir, '..');
  }
  throw new Error('repository root not found');
}

let loaded = false;
/** Loads <repo>/.env once. Real environment variables always win over the file. */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  config({ path: join(repoRoot(), '.env') });
}

export function requireEnv(name: string): string {
  loadEnv();
  const v = process.env[name];
  if (!v) throw new Error(`missing required environment variable ${name} (see .env.example)`);
  return v;
}

export function isTestEnv(): boolean {
  loadEnv();
  return process.env.FIXERITY_ENV === 'test';
}

/** In test runs every URL is switched to the isolated test database. */
export function databaseUrl(kind: 'app' | 'admin'): string {
  const name = kind === 'app' ? 'DATABASE_URL' : 'DATABASE_ADMIN_URL';
  return requireEnv(isTestEnv() ? `TEST_${name}` : name);
}
