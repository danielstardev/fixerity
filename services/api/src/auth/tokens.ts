import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, createRemoteJWKSet, jwtVerify } from 'jose';
import type { Role } from '@fixerity/domain';
import type { Config } from '../config.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const emailHash = (email: string): string => sha256(email.trim().toLowerCase());

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const [scheme, saltB64, hashB64] = (stored ?? '').split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) {
    // Burn comparable time so a missing account is not distinguishable by latency.
    await scrypt(password, Buffer.alloc(16), 64);
    return false;
  }
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

export interface Claims {
  identityId: string;
  role: Role;
  customerId: string | null;
  shopId: string | null;
  service?: string;
}

const ISSUER = 'fixerity-local';
const AUDIENCE = 'fixerity-api';
const INTERNAL_AUDIENCE = 'fixerity-internal';

/** Local development token issuer: signed, short-lived JWTs. Never used in production. */
export async function signUserToken(cfg: Config, c: Claims): Promise<{ token: string; expiresIn: number }> {
  const token = await new SignJWT({ role: c.role, customer_id: c.customerId, shop_id: c.shopId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.identityId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${cfg.auth.jwtTtlSeconds}s`)
    .sign(new TextEncoder().encode(cfg.auth.jwtSecret));
  return { token, expiresIn: cfg.auth.jwtTtlSeconds };
}

export async function verifyLocalToken(cfg: Config, token: string): Promise<Claims> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(cfg.auth.jwtSecret), {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ['HS256'],
  });
  const role = payload.role as Role;
  if (!payload.sub || !['customer', 'shop', 'ops'].includes(role)) throw new Error('malformed token');
  return {
    identityId: payload.sub,
    role,
    customerId: (payload.customer_id as string | null) ?? null,
    shopId: (payload.shop_id as string | null) ?? null,
  };
}

/** Service-to-service tokens for agents calling the internal API (production: mTLS + Cognito machine clients). */
export async function signServiceToken(secret: string, service: string, ttlSeconds = 300): Promise<string> {
  return new SignJWT({ svc: service })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(`service:${service}`)
    .setIssuer(ISSUER)
    .setAudience(INTERNAL_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(new TextEncoder().encode(secret));
}

export async function verifyServiceToken(cfg: Config, token: string): Promise<Claims> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(cfg.auth.serviceJwtSecret), {
    issuer: ISSUER,
    audience: INTERNAL_AUDIENCE,
    algorithms: ['HS256'],
  });
  if (typeof payload.svc !== 'string') throw new Error('malformed service token');
  return { identityId: '', role: 'service', customerId: null, shopId: null, service: payload.svc };
}

/**
 * Production adapter: verifies a Cognito-issued JWT against the user pool JWKS. The caller maps
 * the subject to an identities row (external_sub). UNTESTED locally — needs a real user pool.
 */
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
export async function verifyCognitoToken(cfg: Config, token: string): Promise<{ sub: string }> {
  const { region, userPoolId, clientId } = cfg.auth.cognito;
  if (!userPoolId || !clientId) throw new Error('Cognito adapter is not configured (COGNITO_USER_POOL_ID / COGNITO_CLIENT_ID)');
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
  jwks ??= createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  const { payload } = await jwtVerify(token, jwks, { issuer, algorithms: ['RS256'] });
  // Cognito access tokens carry client_id; id tokens carry aud.
  if (payload.client_id !== clientId && payload.aud !== clientId) throw new Error('token was issued for another client');
  if (!payload.sub) throw new Error('malformed token');
  return { sub: payload.sub };
}
