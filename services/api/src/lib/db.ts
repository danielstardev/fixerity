import pg from 'pg';
import type { Role } from '@fixerity/domain';

// NUMERIC -> number (scores, multipliers; money is INTEGER), BIGINT -> number (sequence values)
pg.types.setTypeParser(1700, (v) => Number(v));
pg.types.setTypeParser(20, (v) => Number(v));
// DATE stays a plain YYYY-MM-DD string (no timezone shifting)
pg.types.setTypeParser(1082, (v) => v);

export interface Ctx {
  role: Role;
  identityId: string | null;
  customerId: string | null;
  shopId: string | null;
  requestId?: string;
  correlationId?: string;
}

export const SERVICE_CTX: Ctx = { role: 'service', identityId: null, customerId: null, shopId: null };

export type Tx = pg.PoolClient;

let pool: pg.Pool | null = null;

export function initPool(connectionString: string): pg.Pool {
  pool = new pg.Pool({ connectionString, max: 20 });
  pool.on('error', (e) => console.error('pg pool error', e.message));
  return pool;
}
export function getPool(): pg.Pool {
  if (!pool) throw new Error('database pool not initialised');
  return pool;
}
export async function closePool(): Promise<void> {
  await pool?.end();
  pool = null;
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

/**
 * Runs `fn` in one transaction with the row-level-security context set from the verified caller.
 * Tenant ids come from the JWT, never from request bodies.
 */
export async function withTx<T>(ctx: Ctx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.role', $1, true), set_config('app.customer_id', $2, true), set_config('app.shop_id', $3, true)", [
        ctx.role,
        ctx.customerId ?? '',
        ctx.shopId ?? '',
      ]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (attempt < 3 && RETRYABLE.has((e as { code?: string }).code ?? '')) continue;
      throw e;
    } finally {
      client.release();
    }
  }
}

export async function one<T = Record<string, unknown>>(tx: Tx, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await tx.query(sql, params);
  return (r.rows[0] as T | undefined) ?? null;
}
export async function many<T = Record<string, unknown>>(tx: Tx, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await tx.query(sql, params)).rows as T[];
}

export const isUniqueViolation = (e: unknown): boolean => (e as { code?: string }).code === '23505';
export const isExclusionViolation = (e: unknown): boolean => (e as { code?: string }).code === '23P01';
export const constraintOf = (e: unknown): string => (e as { constraint?: string }).constraint ?? '';

/**
 * After the caller's own row has been loaded under their row-level-security context (proving
 * ownership), the rest of the transaction performs system-side work (the other party's
 * notifications, eligibility rechecks, outbox). This switches the RLS context to the service role.
 */
export async function elevate(tx: Tx): Promise<void> {
  await tx.query("SELECT set_config('app.role', 'service', true)");
}

/** tstzrange literal for a half-open [start, end) interval. */
export const tstzrange = (start: Date, end: Date): string => `[${start.toISOString()},${end.toISOString()})`;
