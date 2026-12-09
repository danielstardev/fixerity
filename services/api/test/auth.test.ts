import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { client, startTestApp, uniqueEmail, uuid } from './helpers.js';

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  await t.stop();
});

const PW = 'correct-horse-battery';

describe('health', () => {
  it('reports ready with real Postgres and Redis', async () => {
    expect((await client(t.app).get('/health')).status).toBe(200);
    const ready = await client(t.app).get('/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ postgres: true, redis: true });
  });
});

describe('local auth adapter', () => {
  it('registers a customer, logs in, and identifies the caller from the JWT', async () => {
    const email = uniqueEmail('cust');
    const reg = await client(t.app).post('/v1/auth/register/customer', { email, password: PW, display_name: 'Casey Customer' });
    expect(reg.status).toBe(201);
    expect(reg.body.identity).toMatchObject({ role: 'customer', shop_id: null });
    expect(reg.body.identity.customer_id).toMatch(/^[0-9a-f-]{36}$/);

    const login = await client(t.app).post('/v1/auth/login', { email: email.toUpperCase(), password: PW });
    expect(login.status).toBe(200);
    const me = await client(t.app, login.body.token).get('/v1/me');
    expect(me.status).toBe(200);
    expect(me.body.identity.identity_id).toBe(reg.body.identity.identity_id);
    expect(me.body.demo_mode).toBe(true);
  });

  it('stores no plaintext email or password', async () => {
    const email = uniqueEmail('secret');
    await client(t.app).post('/v1/auth/register/customer', { email, password: PW, display_name: 'Pat' });
    const dump = await t.admin.query("SELECT (SELECT string_agg(encode(email,'escape'), ' ') FROM customers) AS c, (SELECT string_agg(coalesce(password_hash,'') || email_hash, ' ') FROM identities) AS i");
    expect(String(dump.rows[0].c)).not.toContain(email);
    expect(String(dump.rows[0].i)).not.toContain(email);
    expect(String(dump.rows[0].i)).not.toContain(PW);
    expect(String(dump.rows[0].i)).toContain('scrypt$');
  });

  it('registers a shop with a system-assigned id and no active agent', async () => {
    const reg = await client(t.app).post('/v1/auth/register/shop', { email: uniqueEmail('shop'), password: PW, display_name: 'Sam', business_name: 'Sam Plumbing' });
    expect(reg.status).toBe(201);
    expect(reg.body.identity).toMatchObject({ role: 'shop', customer_id: null });
    const agents = await t.admin.query('SELECT 1 FROM shop_agents WHERE shop_id = $1', [reg.body.identity.shop_id]);
    expect(agents.rowCount).toBe(0);
  });

  it('rejects duplicates, weak passwords, unknown fields and bad credentials', async () => {
    const email = uniqueEmail('dup');
    const body = { email, password: PW, display_name: 'D' };
    expect((await client(t.app).post('/v1/auth/register/customer', body)).status).toBe(201);
    const dup = await client(t.app).post('/v1/auth/register/customer', body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    expect((await client(t.app).post('/v1/auth/register/customer', { ...body, email: uniqueEmail(), password: 'short' })).status).toBe(400);
    // privileged / unknown fields are rejected, not ignored
    expect((await client(t.app).post('/v1/auth/register/customer', { ...body, email: uniqueEmail(), role: 'ops' })).status).toBe(400);

    const wrongPw = await client(t.app).post('/v1/auth/login', { email, password: 'wrong-password-123' });
    const noUser = await client(t.app).post('/v1/auth/login', { email: uniqueEmail('ghost'), password: PW });
    expect(wrongPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(wrongPw.body.error.message).toBe(noUser.body.error.message); // no account enumeration
    // logging in "as" another role fails
    expect((await client(t.app).post('/v1/auth/login', { email, password: PW, role: 'ops' })).status).toBe(401);
  });

  it('rejects missing, malformed and tampered tokens with a stable error envelope', async () => {
    const none = await client(t.app).get('/v1/me');
    expect(none.status).toBe(401);
    expect(none.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(none.body.error.request_id).toBe(none.headers['x-request-id']);
    expect((await client(t.app, 'not-a-jwt').get('/v1/me')).status).toBe(401);
    const reg = await client(t.app).post('/v1/auth/register/customer', { email: uniqueEmail(), password: PW, display_name: 'T' });
    const [h, p, s] = String(reg.body.token).split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'ops' })).toString('base64url');
    expect((await client(t.app, `${h}.${forged}.${s}`).get('/v1/me')).status).toBe(401);
  });

  it('throttles repeated failed logins', async () => {
    const email = uniqueEmail('brute');
    await client(t.app).post('/v1/auth/register/customer', { email, password: PW, display_name: 'B' });
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await client(t.app).post('/v1/auth/login', { email, password: 'nope-nope-nope' })).status;
    expect(last).toBe(429);
  });

  it('password reset: local mail link, single use, old password stops working', async () => {
    const email = uniqueEmail('reset');
    await client(t.app).post('/v1/auth/register/customer', { email, password: PW, display_name: 'R' });
    expect((await client(t.app).post('/v1/auth/forgot-password', { email })).status).toBe(202);
    expect((await client(t.app).post('/v1/auth/forgot-password', { email: uniqueEmail('nobody') })).status).toBe(202); // same answer
    const mail = await client(t.app).get(`/v1/dev/mailbox?email=${encodeURIComponent(email)}`);
    const token = /token=([\w-]+)/.exec(mail.body.items[0].body)![1]!;
    const newPw = 'a-brand-new-password';
    expect((await client(t.app).post('/v1/auth/reset-password', { token, password: newPw })).status).toBe(200);
    expect((await client(t.app).post('/v1/auth/reset-password', { token, password: newPw })).status).toBe(400); // single use
    expect((await client(t.app).post('/v1/auth/login', { email, password: PW })).status).toBe(401);
    expect((await client(t.app).post('/v1/auth/login', { email, password: newPw })).status).toBe(200);
  });
});

describe('idempotency keys', () => {
  it('replays the cached response, rejects reuse with a different payload and non-UUID keys', async () => {
    const key = uuid();
    const body = { email: uniqueEmail('idem'), password: PW, display_name: 'I' };
    const first = await client(t.app).post('/v1/auth/register/customer', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    const replay = await client(t.app).post('/v1/auth/register/customer', body, { 'idempotency-key': key });
    expect(replay.status).toBe(201); // not 409 EMAIL_TAKEN: the operation did not run again
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(replay.body.identity.identity_id).toBe(first.body.identity.identity_id);
    const count = await t.admin.query('SELECT count(*)::int AS n FROM identities WHERE identity_id = $1', [first.body.identity.identity_id]);
    expect(count.rows[0].n).toBe(1);

    const reused = await client(t.app).post('/v1/auth/register/customer', { ...body, display_name: 'Other' }, { 'idempotency-key': key });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await client(t.app).post('/v1/auth/register/customer', body, { 'idempotency-key': 'abc' })).status).toBe(400);
  });
});
