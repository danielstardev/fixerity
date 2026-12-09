import { createServer } from 'node:http';
import { jwtVerify } from 'jose';
import { loadEnv, requireEnv } from '@fixerity/db';
import { createClassifier } from './index.js';

/**
 * Standalone Customer Agent entrypoint: a small inference service the API can call instead of
 * classifying in-process (set CA_SERVICE_URL on the API). It holds no state and has no database
 * access; the API remains the only writer of Job Scope Records.
 */
loadEnv();
const port = Number(process.env.CA_PORT ?? 4010);
const secret = new TextEncoder().encode(requireEnv('SERVICE_JWT_SECRET'));
const classifier = createClassifier({
  mode: (process.env.CA_CLASSIFIER ?? 'auto') as 'auto' | 'openai' | 'local',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  openaiModel: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  onFallback: (reason) => console.warn(`[customer-agent] OpenAI unavailable, used keyword classifier: ${reason}`),
});

const server = createServer((req, res) => {
  const send = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/health') return send(200, { status: 'ok', classifier: classifier.name });
  if (req.method !== 'POST' || req.url !== '/classify') return send(404, { error: 'not found' });
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > 16_384) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    void (async () => {
      try {
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        await jwtVerify(token, secret, { issuer: 'fixerity-local', audience: 'fixerity-internal', algorithms: ['HS256'] });
      } catch {
        return send(401, { error: 'unauthorized' });
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text?: unknown; answers?: unknown };
        if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > 500) return send(400, { error: 'invalid input' });
        send(200, await classifier.classify({ text: body.text, answers: Array.isArray(body.answers) ? body.answers : [] }));
      } catch {
        send(500, { error: 'classification failed' });
      }
    })();
  });
});
server.listen(port, '127.0.0.1', () => console.log(`[customer-agent] listening on 127.0.0.1:${port} (${classifier.name})`));
