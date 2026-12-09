import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const api = process.env.API_URL ?? 'http://localhost:4000';
const web = process.env.WEB_URL ?? 'http://localhost:3000';

export default async function globalSetup(): Promise<void> {
  for (const [name, url] of [['API', `${api}/ready`], ['web app', web]] as const) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      throw new Error(`The ${name} is not reachable at ${url} (${(e as Error).message}). Start the stack first: pnpm demo`);
    }
  }
  if (process.env.E2E_SKIP_RESET !== '1') {
    // Destructive for LOCAL DEMO DATA only (the script refuses anything else).
    execSync('pnpm --filter @fixerity/api reset-demo', { cwd: root, stdio: 'inherit' });
  }
}
