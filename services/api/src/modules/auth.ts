import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ctxOf, parse, requireRole, type Deps } from '../app.js';
import { emailHash, hashPassword, sha256, signUserToken, verifyPassword, type Claims } from '../auth/tokens.js';
import { SERVICE_CTX, isUniqueViolation, one, withTx } from '../lib/db.js';
import { AppError, conflict, rateLimited, unauthorized } from '../lib/errors.js';
import { audit } from '../lib/events.js';

const email = z.string().trim().toLowerCase().email().max(320);
const password = z.string().min(10, 'password must be at least 10 characters').max(200);
const displayName = z.string().trim().min(1).max(100);

interface IdentityRow {
  identity_id: string;
  role: Claims['role'];
  customer_id: string | null;
  shop_id: string | null;
  display_name: string;
  password_hash: string | null;
  disabled_at: Date | null;
}

const publicIdentity = (i: IdentityRow) => ({
  identity_id: i.identity_id,
  role: i.role,
  customer_id: i.customer_id,
  shop_id: i.shop_id,
  display_name: i.display_name,
});

export function registerAuthRoutes(app: FastifyInstance, deps: Deps): void {
  const { config, clock, redis } = deps;

  const issue = async (i: IdentityRow) => {
    const t = await signUserToken(config, { identityId: i.identity_id, role: i.role, customerId: i.customer_id, shopId: i.shop_id });
    return { token: t.token, expires_in: t.expiresIn, identity: publicIdentity(i) };
  };

  app.post('/v1/auth/register/customer', async (req, reply) => {
    const body = parse(z.object({ email, password, display_name: displayName, phone: z.string().regex(/^\+[1-9]\d{6,14}$/, 'E.164 format').optional() }).strict(), req.body);
    const hash = emailHash(body.email);
    const pw = await hashPassword(body.password);
    try {
      const identity = await withTx(SERVICE_CTX, async (tx) => {
        const c = await one<{ customer_id: string }>(
          tx,
          `INSERT INTO customers (email, email_hash, phone, display_name, created_at)
           VALUES (pgp_sym_encrypt($1,$5), $2, CASE WHEN $3::text IS NULL THEN NULL ELSE pgp_sym_encrypt($3,$5) END, $4, $6) RETURNING customer_id`,
          [body.email, hash, body.phone ?? null, body.display_name, config.piiKey, clock.now()],
        );
        const i = await one<IdentityRow>(
          tx,
          `INSERT INTO identities (email_hash, password_hash, role, customer_id, display_name, created_at)
           VALUES ($1,$2,'customer',$3,$4,$5) RETURNING *`,
          [hash, pw, c!.customer_id, body.display_name, clock.now()],
        );
        await audit(tx, { ...SERVICE_CTX, requestId: req.id }, clock.now(), { action: 'CUSTOMER_REGISTERED', entityType: 'customer', entityId: c!.customer_id });
        return i!;
      });
      return reply.code(201).send(await issue(identity));
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('EMAIL_TAKEN', 'an account with this email already exists');
      throw e;
    }
  });

  app.post('/v1/auth/register/shop', async (req, reply) => {
    const body = parse(
      z.object({ email, password, display_name: displayName, business_name: z.string().trim().min(2).max(160), phone: z.string().regex(/^\+[1-9]\d{6,14}$/).optional() }).strict(),
      req.body,
    );
    const hash = emailHash(body.email);
    const pw = await hashPassword(body.password);
    try {
      const identity = await withTx(SERVICE_CTX, async (tx) => {
        // The shop id is system-assigned; the agent stays inactive until concierge activation.
        const s = await one<{ shop_id: string }>(
          tx,
          `INSERT INTO shops (business_name, contact_email, contact_email_hash, contact_phone, created_at)
           VALUES ($1, pgp_sym_encrypt($2,$5), $3, CASE WHEN $4::text IS NULL THEN NULL ELSE pgp_sym_encrypt($4,$5) END, $6) RETURNING shop_id`,
          [body.business_name, body.email, hash, body.phone ?? null, config.piiKey, clock.now()],
        );
        const i = await one<IdentityRow>(
          tx,
          `INSERT INTO identities (email_hash, password_hash, role, shop_id, display_name, created_at)
           VALUES ($1,$2,'shop',$3,$4,$5) RETURNING *`,
          [hash, pw, s!.shop_id, body.display_name, clock.now()],
        );
        await audit(tx, { ...SERVICE_CTX, requestId: req.id }, clock.now(), { action: 'SHOP_REGISTERED', entityType: 'shop', entityId: s!.shop_id });
        return i!;
      });
      return reply.code(201).send(await issue(identity));
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('EMAIL_TAKEN', 'an account with this email already exists');
      throw e;
    }
  });

  app.post('/v1/auth/login', async (req) => {
    const body = parse(z.object({ email, password: z.string().min(1).max(200), role: z.enum(['customer', 'shop', 'ops']).optional() }).strict(), req.body);
    const hash = emailHash(body.email);
    const attemptsKey = `login:${hash}`;
    const attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, 900);
    if (attempts > 10) throw rateLimited('too many sign-in attempts; try again in 15 minutes');

    const i = await withTx(SERVICE_CTX, (tx) => one<IdentityRow>(tx, 'SELECT * FROM identities WHERE email_hash = $1', [hash]));
    const ok = await verifyPassword(body.password, i?.password_hash ?? null);
    // One message for every failure mode: no account enumeration.
    if (!i || !ok || i.disabled_at || (body.role && body.role !== i.role)) throw unauthorized('email or password is incorrect');
    await redis.del(attemptsKey);
    return issue(i);
  });

  app.post('/v1/auth/refresh', { preHandler: requireRole('customer', 'shop', 'ops') }, async (req) => {
    const ctx = ctxOf(req);
    const i = await withTx(SERVICE_CTX, (tx) => one<IdentityRow>(tx, 'SELECT * FROM identities WHERE identity_id = $1 AND disabled_at IS NULL', [ctx.identityId]));
    if (!i) throw unauthorized();
    return issue(i);
  });

  app.get('/v1/me', { preHandler: requireRole('customer', 'shop', 'ops') }, async (req) => {
    const ctx = ctxOf(req);
    const i = await withTx(SERVICE_CTX, (tx) => one<IdentityRow>(tx, 'SELECT * FROM identities WHERE identity_id = $1 AND disabled_at IS NULL', [ctx.identityId]));
    if (!i) throw unauthorized();
    return { identity: publicIdentity(i), demo_mode: config.payments.gateway === 'fake', now: clock.now().toISOString() };
  });

  app.post('/v1/auth/forgot-password', async (req, reply) => {
    const body = parse(z.object({ email }).strict(), req.body);
    const hash = emailHash(body.email);
    await withTx(SERVICE_CTX, async (tx) => {
      const i = await one<IdentityRow>(tx, 'SELECT * FROM identities WHERE email_hash = $1 AND disabled_at IS NULL', [hash]);
      if (!i) return;
      const token = randomBytes(32).toString('base64url');
      await tx.query('INSERT INTO password_reset_tokens (token_hash, identity_id, expires_at, created_at) VALUES ($1,$2,$3,$4)', [
        sha256(token),
        i.identity_id,
        new Date(clock.now().getTime() + 30 * 60_000),
        clock.now(),
      ]);
      // Local mail adapter: the message lands in dev_mailbox. Production must use a real provider.
      if (config.env === 'production') throw new AppError(500, 'MAIL_NOT_CONFIGURED', 'mail delivery is not configured');
      await tx.query('INSERT INTO dev_mailbox (identity_id, subject, body, created_at) VALUES ($1,$2,$3,$4)', [
        i.identity_id,
        'Reset your Fixerity password',
        `Use this link within 30 minutes: ${config.webOrigin}/forgot-password?token=${token}`,
        clock.now(),
      ]);
    });
    // Same answer whether or not the account exists.
    return reply.code(202).send({ status: 'accepted', message: 'If that account exists, a reset link has been sent.' });
  });

  app.post('/v1/auth/reset-password', async (req) => {
    const body = parse(z.object({ token: z.string().min(20).max(200), password }).strict(), req.body);
    const pw = await hashPassword(body.password);
    await withTx(SERVICE_CTX, async (tx) => {
      const t = await one<{ identity_id: string }>(
        tx,
        'UPDATE password_reset_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING identity_id',
        [sha256(body.token), clock.now()],
      );
      if (!t) throw new AppError(400, 'INVALID_TOKEN', 'this reset link is invalid or has expired');
      await tx.query('UPDATE identities SET password_hash = $1 WHERE identity_id = $2', [pw, t.identity_id]);
      await audit(tx, { ...SERVICE_CTX, requestId: req.id }, clock.now(), { action: 'PASSWORD_RESET', entityType: 'identity', entityId: t.identity_id });
    });
    return { status: 'ok' };
  });

  if (config.demoControls) {
    // Development convenience only: read the local mail sink (where reset links go).
    app.get('/v1/dev/mailbox', async (req) => {
      const q = parse(z.object({ email }).strict(), req.query);
      const rows = await withTx(SERVICE_CTX, (tx) =>
        tx.query(
          `SELECT m.subject, m.body, m.created_at FROM dev_mailbox m JOIN identities i USING (identity_id)
           WHERE i.email_hash = $1 ORDER BY m.created_at DESC LIMIT 5`,
          [emailHash(q.email)],
        ),
      );
      return { items: rows.rows };
    });
  }
}
