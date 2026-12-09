import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ALL_TOPICS } from '@fixerity/contracts';
import { ctxOf, parse, refreshClockOffset, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, many, one, withTx } from '../lib/db.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from '../lib/events.js';
import { pageOf } from '../lib/util.js';
import { buildOpenApi } from '../openapi.js';
import { tickAddressCleanup, tickAutoRate, tickNoShow } from './jobs.js';
import { tickMatchingRetry } from './matching.js';
import { tickActivationTimeout, tickAuthExpiry, tickFakeWebhooks, tickSettlement } from './payments.js';
import { tickPricingAuto, tickPricingFallback } from './pricing.js';
import { tickPdfRetry, tickProposalExpiry, tickShopAckTimeout } from './proposals.js';
import { tickSuspension, tickUtilization } from './sas.js';
import { tickTalkTimeout } from './talks.js';

/* ------------------------------------------------------------------------------------------
 * Cross-cutting endpoints: notifications, the Operations queue, the messaging plumbing used by
 * the worker and the agents (outbox, inbox, dead letters), durable timers, and demo controls.
 * ---------------------------------------------------------------------------------------- */

/** Durable background jobs. The worker only keeps time; every job runs here, on the API's clock. */
export const TICKS: Record<string, { intervalSeconds: number; run: (deps: Deps) => Promise<unknown> }> = {
  'fake-webhooks': { intervalSeconds: 3, run: (d) => tickFakeWebhooks(d) },
  'matching-retry': { intervalSeconds: 10, run: tickMatchingRetry },
  'pricing-fallback': { intervalSeconds: 30, run: tickPricingFallback },
  'pricing-auto': { intervalSeconds: 15, run: tickPricingAuto },
  'talk-timeout': { intervalSeconds: 15, run: tickTalkTimeout },
  'proposal-expiry': { intervalSeconds: 60, run: tickProposalExpiry },
  'shop-ack-timeout': { intervalSeconds: 60, run: tickShopAckTimeout },
  'pdf-retry': { intervalSeconds: 30, run: tickPdfRetry },
  'activation-timeout': { intervalSeconds: 60, run: tickActivationTimeout },
  'no-show': { intervalSeconds: 60, run: tickNoShow },
  'auto-rate': { intervalSeconds: 60, run: tickAutoRate },
  settlement: { intervalSeconds: 60, run: tickSettlement },
  'auth-expiry': { intervalSeconds: 300, run: tickAuthExpiry },
  suspension: { intervalSeconds: 300, run: tickSuspension },
  utilization: { intervalSeconds: 3600, run: tickUtilization },
  'address-cleanup': { intervalSeconds: 3600, run: tickAddressCleanup },
};

export async function runAllTicks(deps: Deps): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, t] of Object.entries(TICKS)) out[name] = await t.run(deps);
  return out;
}

export function registerSystemRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;

  /* ----- Notifications ----- */
  app.get('/v1/notifications', { preHandler: requireRole('customer', 'shop', 'ops') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const items = await many(tx, 'SELECT notification_id, kind, title, body, entity_type, entity_id, read_at, created_at FROM notifications WHERE identity_id = $1 ORDER BY created_at DESC, notification_id LIMIT $2 OFFSET $3', [ctx.identityId, limit, offset]);
      const c = (await one<{ total: number; unread: number }>(tx, 'SELECT count(*)::int AS total, count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM notifications WHERE identity_id = $1', [ctx.identityId]))!;
      return { items, unread: c.unread, page, limit, total: c.total };
    });
  });

  app.post('/v1/notifications/:id/read', { preHandler: requireRole('customer', 'shop', 'ops') }, async (req) => {
    const ctx = ctxOf(req);
    const r = await withTx(ctx, (tx) => tx.query('UPDATE notifications SET read_at = coalesce(read_at, $3) WHERE notification_id = $1 AND identity_id = $2', [uuidParam(req, 'id'), ctx.identityId, clock.now()]));
    if (r.rowCount !== 1) throw new AppError(403, 'FORBIDDEN', 'you do not have access to this resource');
    return { status: 'ok' };
  });

  /* ----- Operations queue and dashboard ----- */
  app.get('/v1/ops/queue', { preHandler: requireRole('ops') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ type: z.string().max(30).optional(), priority: z.coerce.number().int().min(1).max(5).optional(), status: z.enum(['OPEN', 'RESOLVED']).default('OPEN') }).passthrough(), req.query ?? {});
    return withTx(ctxOf(req), async (tx) => {
      const where = 'status = $1 AND ($2::text IS NULL OR type = $2) AND ($3::int IS NULL OR priority = $3)';
      const args = [q.status, q.type ?? null, q.priority ?? null];
      const now = clock.now();
      const rows = await many<any>(tx, `SELECT item_id, type, priority, status, subject_type, subject_id, payload, sla_due_at, created_at, resolved_at, resolution_action, resolution_notes FROM ops_queue_items WHERE ${where} ORDER BY priority, created_at LIMIT $4 OFFSET $5`, [...args, limit, offset]);
      const total = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM ops_queue_items WHERE ${where}`, args))!.n;
      return {
        // SLA countdown is computed on the server clock, never guessed by the browser
        items: rows.map((r) => ({ ...r, sla_seconds_remaining: r.sla_due_at ? Math.round((r.sla_due_at.getTime() - now.getTime()) / 1000) : null, sla_breached: r.sla_due_at ? r.sla_due_at <= now && r.status === 'OPEN' : false })),
        server_time: now,
        page,
        limit,
        total,
      };
    });
  });

  /** Generic close-out with notes. Items with a downstream effect are resolved by their own endpoint. */
  app.post('/v1/ops/queue/:id/resolve', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ action: z.string().trim().min(2).max(40), notes: z.string().trim().min(3).max(2000) }).strict(), req.body);
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const item = await one<any>(tx, 'SELECT * FROM ops_queue_items WHERE item_id = $1 FOR UPDATE', [uuidParam(req, 'id')]);
      if (!item) throw notFound('queue item');
      if (item.status === 'RESOLVED') return item;
      const needsAction: Record<string, string> = {
        JSR_NEEDS_REVIEW: 'POST /v1/ops/intents/:jsr_id/classify',
        PRICING_APPROVAL: 'POST /v1/ops/yia/:result_id/approve',
        DISPUTE: 'POST /v1/ops/disputes/:id/resolve',
        INVOICE_CEILING_BREACH: 'POST /v1/ops/invoices/:id/resolve',
        SHOP_ACTIVATION: 'POST /v1/ops/shops/:id/activate',
      };
      if (needsAction[item.type]) throw new AppError(409, 'USE_SPECIFIC_ACTION', `this item is resolved through ${needsAction[item.type]}`);
      const now = clock.now();
      await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = $4, resolution_notes = $5 WHERE item_id = $1", [item.item_id, now, ctx.identityId, body.action, body.notes]);
      await audit(tx, ctx, now, { action: 'OPS_ITEM_RESOLVED', entityType: 'ops_item', entityId: item.item_id, detail: { type: item.type, action: body.action } });
      return one(tx, 'SELECT * FROM ops_queue_items WHERE item_id = $1', [item.item_id]);
    });
  });

  app.get('/v1/ops/dashboard', { preHandler: requireRole('ops') }, async (req) =>
    withTx(ctxOf(req), async (tx) => ({
      demo_mode: config.payments.gateway === 'fake',
      server_time: clock.now(),
      queue: await many(tx, "SELECT type, count(*)::int AS open, count(*) FILTER (WHERE sla_due_at <= $1)::int AS sla_breached FROM ops_queue_items WHERE status = 'OPEN' GROUP BY type ORDER BY type", [clock.now()]),
      requests: await many(tx, 'SELECT pipeline_stage, count(*)::int AS n FROM job_scope_records GROUP BY pipeline_stage ORDER BY pipeline_stage'),
      proposals: await many(tx, 'SELECT status, count(*)::int AS n FROM contract_proposals GROUP BY status ORDER BY status'),
      jobs: await many(tx, 'SELECT status, count(*)::int AS n FROM jobs GROUP BY status ORDER BY status'),
      payments: await many(tx, 'SELECT status, count(*)::int AS n, coalesce(sum(amount_captured_cents), 0)::int AS captured_cents FROM payments GROUP BY status ORDER BY status'),
      shops: (await one(tx, "SELECT count(*)::int AS total, count(*) FILTER (WHERE a.active)::int AS active, count(*) FILTER (WHERE a.active AND cardinality(a.suspension_flags) > 0)::int AS suspended, count(*) FILTER (WHERE a.shop_id IS NOT NULL AND NOT a.active)::int AS waiting, count(*) FILTER (WHERE a.shop_id IS NULL)::int AS not_set_up FROM shops s LEFT JOIN shop_agents a USING (shop_id)"))!,
      messaging: (await one(tx, 'SELECT (SELECT count(*)::int FROM outbox WHERE published_at IS NULL AND dead_lettered_at IS NULL) AS outbox_pending, (SELECT count(*)::int FROM dead_letters) AS dead_letters'))!,
      // What staff should look at first: overdue items, then the nearest deadline, then the oldest.
      attention: await many(
        tx,
        `SELECT q.item_id, q.type, q.priority, q.subject_type, q.subject_id, q.created_at, q.sla_due_at,
                (q.sla_due_at IS NOT NULL AND q.sla_due_at <= $1) AS sla_breached, s.business_name AS shop_name
           FROM ops_queue_items q LEFT JOIN shops s ON q.subject_type = 'shop' AND s.shop_id = q.subject_id
          WHERE q.status = 'OPEN'
          ORDER BY (q.sla_due_at IS NOT NULL AND q.sla_due_at <= $1) DESC, q.sla_due_at ASC NULLS LAST, q.priority ASC, q.created_at ASC
          LIMIT 8`,
        [clock.now()],
      ),
      recent_jobs: await many(
        tx,
        `SELECT j.job_id, j.status, s.business_name AS shop_name, c.display_name AS customer_name, r.category, r.location_zip AS service_zip,
                lower(j.appointment_window) AS appointment_start, p.customer_price_cents, j.payment_hold_reason, j.updated_at
           FROM jobs j JOIN shops s ON s.shop_id = j.shop_id JOIN customers c ON c.customer_id = j.customer_id
           JOIN job_scope_records r ON r.jsr_id = j.jsr_id JOIN contract_proposals p ON p.proposal_id = j.proposal_id
          ORDER BY j.updated_at DESC LIMIT 8`,
      ),
      // A failed payout is never retried automatically; staff retry it from here.
      failed_payouts: await many(
        tx,
        `SELECT p.payment_id, p.job_id, s.business_name AS shop_name, p.amount_captured_cents, p.transfer_amount_cents, p.failure_code, p.updated_at
           FROM payments p JOIN shops s ON s.shop_id = p.shop_id
          WHERE p.status = 'CAPTURED' AND p.transfer_status = 'FAILED' ORDER BY p.updated_at ASC LIMIT 20`,
      ),
      money: (await one(
        tx,
        `SELECT count(*) FILTER (WHERE status = 'AUTHORIZED')::int AS holds,
                coalesce(sum(amount_authorized_cents) FILTER (WHERE status = 'AUTHORIZED'), 0)::int AS held_cents,
                coalesce(sum(amount_captured_cents), 0)::int AS captured_cents,
                coalesce(sum(amount_refunded_cents), 0)::int AS refunded_cents,
                coalesce(sum(transfer_amount_cents) FILTER (WHERE transfer_status = 'CREATED'), 0)::int AS paid_out_cents
           FROM payments`,
      ))!,
    })),
  );

  app.get('/v1/ops/audit', { preHandler: requireRole('ops') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ entity_type: z.string().max(30).optional(), entity_id: z.string().uuid().optional() }).passthrough(), req.query ?? {});
    return withTx(ctxOf(req), async (tx) => ({
      items: await many(tx, 'SELECT audit_id, occurred_at, actor_identity, actor_role, action, entity_type, entity_id, detail FROM audit_log WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::uuid IS NULL OR entity_id = $2) ORDER BY occurred_at DESC, audit_id LIMIT $3 OFFSET $4', [q.entity_type ?? null, q.entity_id ?? null, limit, offset]),
      page,
      limit,
    }));
  });

  /* ----- Internal: transactional outbox (read by the worker, which publishes to Kafka) ----- */
  app.post('/internal/outbox/claim', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ limit: z.number().int().min(1).max(500).default(100) }).strict(), req.body ?? {});
    const rows = await withTx(SERVICE_CTX, (tx) =>
      many<any>(tx, 'SELECT event_id, topic, partition_key, event_type, schema_version, correlation_id, payload, occurred_at FROM outbox WHERE published_at IS NULL AND dead_lettered_at IS NULL AND (attempts = 0 OR next_attempt_at <= now()) ORDER BY created_seq LIMIT $1', [body.limit]),
    );
    return { events: rows.map((r) => ({ topic: r.topic, envelope: { event_id: r.event_id, event_type: r.event_type, schema_version: r.schema_version, correlation_id: r.correlation_id, occurred_at: r.occurred_at, partition_key: r.partition_key, payload: r.payload } })) };
  });

  app.post('/internal/outbox/ack', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ published: z.array(z.string().uuid()).max(500).default([]), failed: z.array(z.object({ event_id: z.string().uuid(), error: z.string().max(500) }).strict()).max(500).default([]) }).strict(), req.body);
    await withTx(SERVICE_CTX, async (tx) => {
      if (body.published.length) await tx.query('UPDATE outbox SET published_at = now() WHERE event_id = ANY($1::uuid[]) AND published_at IS NULL', [body.published]);
      for (const f of body.failed) {
        // exponential backoff; after 10 attempts the event is parked for a human
        await tx.query("UPDATE outbox SET attempts = attempts + 1, last_error = $2, next_attempt_at = now() + (least(power(2, attempts), 300) || ' seconds')::interval, dead_lettered_at = CASE WHEN attempts + 1 >= 10 THEN now() END WHERE event_id = $1", [f.event_id, f.error]);
      }
    });
    return { status: 'ok' };
  });

  /* ----- Internal: consumer inbox (dedupe by event id) and dead letters ----- */
  const inboxBody = z.object({ consumer: z.string().min(1).max(60), event_id: z.string().uuid() }).strict();
  app.post('/internal/inbox/check', { preHandler: requireService }, async (req) => {
    const b = parse(inboxBody, req.body);
    return { processed: Boolean(await withTx(SERVICE_CTX, (tx) => one(tx, 'SELECT 1 FROM inbox WHERE consumer = $1 AND event_id = $2', [b.consumer, b.event_id]))) };
  });
  app.post('/internal/inbox/mark', { preHandler: requireService }, async (req) => {
    const b = parse(inboxBody, req.body);
    await withTx(SERVICE_CTX, (tx) => tx.query('INSERT INTO inbox (consumer, event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [b.consumer, b.event_id]));
    return { status: 'ok' };
  });
  app.post('/internal/dead-letters', { preHandler: requireService }, async (req, reply) => {
    const b = parse(z.object({ consumer: z.string().min(1).max(60), topic: z.string().min(1).max(60), event_id: z.string().uuid().nullable(), payload: z.record(z.unknown()), error: z.string().max(2000), attempts: z.number().int().min(1) }).strict(), req.body);
    await withTx(SERVICE_CTX, (tx) => tx.query('INSERT INTO dead_letters (consumer, topic, event_id, payload, error, attempts) VALUES ($1,$2,$3,$4,$5,$6)', [b.consumer, b.topic, b.event_id, JSON.stringify(b.payload), b.error, b.attempts]));
    return reply.code(201).send({ status: 'recorded' });
  });

  /* ----- Internal: durable timers ----- */
  app.get('/internal/ticks', { preHandler: requireService }, async () => ({ topics: ALL_TOPICS, ticks: Object.entries(TICKS).map(([name, t]) => ({ name, interval_seconds: t.intervalSeconds })) }));
  app.post('/internal/tick/:name', { preHandler: requireService }, async (req) => {
    const name = (req.params as { name: string }).name;
    const tick = TICKS[name];
    if (!tick) throw notFound('tick');
    await refreshClockOffset(deps);
    return { name, result: await tick.run(deps) };
  });

  /* ----- Demo controls: only outside production ----- */
  app.get('/v1/dev/clock', { preHandler: requireRole('customer', 'shop', 'ops') }, async () => ({ now: clock.now(), offset_ms: config.demoControls ? clock.getOffsetMs() : 0, demo_controls: config.demoControls }));

  if (config.demoControls) {
    const setOffset = async (ctx: ReturnType<typeof ctxOf>, offsetMs: number) => {
      await withTx(ctx, async (tx) => {
        await tx.query("INSERT INTO system_settings (key, value, updated_at) VALUES ('demo_clock_offset_ms', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(offsetMs)]);
        await audit(tx, ctx, new Date(), { action: 'DEMO_CLOCK_SET', entityType: 'system', entityId: null, detail: { offset_ms: offsetMs } });
      });
      clock.setOffsetMs(offsetMs);
      return { now: clock.now(), offset_ms: offsetMs };
    };
    /** Moves the application clock forward so timers (24h rating, 72h settlement...) can be shown without waiting. */
    app.post('/v1/dev/clock/advance', { preHandler: requireRole('ops') }, async (req) => {
      const body = parse(z.object({ hours: z.number().positive().max(24 * 30) }).strict(), req.body);
      return setOffset(ctxOf(req), clock.getOffsetMs() + Math.round(body.hours * 3_600_000));
    });
    app.post('/v1/dev/clock/reset', { preHandler: requireRole('ops') }, async (req) => setOffset(ctxOf(req), 0));
    /** Runs every background timer once, now (the worker would get to them within a minute anyway). */
    app.post('/v1/dev/tick', { preHandler: requireRole('ops') }, async () => ({ results: await runAllTicks(deps) }));
  }

  app.get('/openapi.json', async () => buildOpenApi(deps));
}
