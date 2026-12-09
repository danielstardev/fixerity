#!/usr/bin/env node
/**
 * Smoke test against the RUNNING stack (pnpm dev): signs in as the demo customer, submits a
 * request and prints what the Customer Agent and the matching pipeline did. Read-mostly: the
 * request it creates is cancelled at the end.
 *   node scripts/smoke.mjs ["description"]
 */
const api = process.env.API_URL ?? 'http://localhost:4000';
const description = process.argv[2] ?? 'My kitchen sink is leaking';
const call = async (method, path, body, token) => {
  const r = await fetch(api + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const ready = await call('GET', '/ready');
console.log('ready:', ready.status, JSON.stringify(ready.body));
const login = await call('POST', '/v1/auth/login', { email: 'casey@example.test', password: 'demo-password-1' });
if (login.status !== 200) throw new Error(`login failed: ${JSON.stringify(login.body)} (did you run pnpm seed?)`);
const token = login.body.token;
const t0 = Date.now();
const intent = await call('POST', '/v1/intents', { raw_description: description, location: { address: '100 Demo Way, Seattle, WA 98101' } }, token);
console.log(`POST /v1/intents -> ${intent.status} in ${Date.now() - t0} ms`);
if (intent.status !== 201) {
  console.log(JSON.stringify(intent.body));
  process.exit(1);
}
console.log('classification:', JSON.stringify(intent.body.classification));
console.log('stage:', intent.body.pipeline.stage, intent.body.clarification ? `| question: ${intent.body.clarification.text}` : '');
const id = intent.body.jsr_id;
let view = intent.body;
for (let i = 0; i < 40 && ['QUEUED_FOR_MATCHING', 'MATCHING'].includes(view.pipeline.stage); i++) {
  await new Promise((r) => setTimeout(r, 250));
  view = (await call('GET', `/v1/intents/${id}`, undefined, token)).body;
}
console.log(`stage after ${Date.now() - t0} ms: ${view.pipeline.stage}`);
for (const c of view.matching?.candidates ?? []) console.log(c.available ? `  #${c.rank} ${c.business_name}  score ${c.composite_score}  raw price $${(c.raw_price_cents / 100).toFixed(2)}  ${(c.distance_m / 1000).toFixed(1)} km` : `  #${c.rank} (no shop)`);
const del = await call('DELETE', `/v1/intents/${id}`, undefined, token);
console.log('cancelled the smoke request:', del.status);
