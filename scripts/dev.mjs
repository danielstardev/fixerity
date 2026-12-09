#!/usr/bin/env node
/**
 * One-command local stack: API, worker, the six agent services and the web app, each as its own
 * process (the same boundaries they have in production). PostgreSQL and Redis must be running;
 * Kafka is started here on Windows when it is installed at C:\kafka and not yet listening.
 *
 *   pnpm dev                 everything, web in dev mode
 *   pnpm dev -- --web=start  serve the production web build (run `pnpm --filter @fixerity/web build` first)
 *   pnpm dev -- --no-web     backend only
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const webMode = args.includes('--no-web') ? 'none' : args.find((a) => a.startsWith('--web='))?.split('=')[1] ?? 'dev';

const env = { ...process.env };
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} else {
  console.error('No .env file. Copy .env.example to .env and fill it in (see README).');
  process.exit(1);
}
const apiPort = Number(env.API_PORT ?? 4000);
const webPort = Number(env.WEB_PORT ?? 3000);

const portOpen = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
    s.setTimeout(1500, () => (s.destroy(), resolve(false)));
  });
const waitFor = async (what, check, seconds) => {
  for (let i = 0; i < seconds * 2; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error(`Timed out waiting for ${what}.`);
  return false;
};

const children = [];
let stopping = false;
const colours = [36, 33, 35, 32, 34, 31, 96, 93, 95, 92];
function start(name, command, extraEnv = {}) {
  const colour = colours[children.length % colours.length];
  const child = spawn(command, { cwd: root, env: { ...env, ...extraEnv, FORCE_COLOR: '0' }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `\x1b[${colour}m${name.padEnd(14)}\x1b[0m`;
  const pipe = (stream) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) console.log(`${tag} ${l}`);
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);
  child.on('exit', (code) => {
    if (!stopping) console.log(`${tag} exited with code ${code}`);
  });
  children.push(child);
  return child;
}
function stop() {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill('SIGTERM');
  }
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// --- dependencies -------------------------------------------------------------------------
const need = [
  ['PostgreSQL', 5432, 'Start the PostgreSQL service (Windows: Start-Service postgresql-x64-15) or `docker compose -f infra/compose/docker-compose.yml up -d`.'],
  ['Redis', 6379, 'Start Redis (Windows: Start-Service Memurai) or use Docker Compose.'],
];
for (const [name, port, hint] of need) {
  if (!(await portOpen(port))) {
    console.error(`${name} is not reachable on port ${port}. ${hint}`);
    process.exit(1);
  }
}
if (!(await portOpen(9092))) {
  const script = join(root, 'scripts', 'start-kafka.ps1');
  if (process.platform === 'win32' && existsSync('C:\\kafka\\bin\\windows\\kafka-server-start.bat')) {
    console.log('Kafka is not running; starting the local broker (C:\\kafka)...');
    start('kafka', `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}"`);
    if (!(await waitFor('Kafka on port 9092', () => portOpen(9092), 90))) process.exit(1);
  } else {
    console.error('Kafka is not reachable on port 9092. Start a broker or use Docker Compose (see README).');
    process.exit(1);
  }
}

// --- application ---------------------------------------------------------------------------
if (await portOpen(apiPort)) {
  console.error(`Port ${apiPort} is already in use (is the stack already running?).`);
  process.exit(1);
}
start('api', 'pnpm --filter @fixerity/api start');
const ready = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${apiPort}/ready`)).ok;
  } catch {
    return false;
  }
};
if (!(await waitFor('the API', ready, 90))) {
  stop();
} else {
  start('worker', 'pnpm --filter @fixerity/worker start');
  for (const a of ['matching', 'yield', 'contract', 'shop-agent', 'activation', 'trust']) start(a, `pnpm --filter @fixerity/${a} start`);
  if (env.CA_SERVICE_URL) start('customer-agent', 'pnpm --filter @fixerity/customer-agent start');
  if (webMode !== 'none') start('web', `pnpm --filter @fixerity/web ${webMode === 'start' ? 'start' : 'dev'}`, { NEXT_PUBLIC_API_URL: env.NEXT_PUBLIC_API_URL ?? `http://localhost:${apiPort}` });
  console.log(`\nFixerity is starting.  API http://localhost:${apiPort}  (docs: /openapi.json)${webMode === 'none' ? '' : `   Web http://localhost:${webPort}`}`);
  console.log(`Payment gateway: ${env.PAYMENT_GATEWAY ?? 'fake'}${(env.PAYMENT_GATEWAY ?? 'fake') === 'fake' ? ' (DEMO MODE - no real money moves)' : ' (Stripe TEST mode)'}.  Press Ctrl+C to stop.\n`);
}
