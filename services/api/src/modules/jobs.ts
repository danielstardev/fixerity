import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import {
  AUTO_RATING_DEFAULT,
  CEILING_BREACH_SLA_HOURS,
  DISPUTE_OUTCOMES,
  DISPUTE_WINDOW_HOURS,
  HOUR_MS,
  JOB_STATUSES,
  NO_SHOW_GRACE_HOURS,
  RATING_WINDOW_HOURS,
  ewmaUpdate,
  isScopeCreep,
  jobMachine,
  type JobEvent,
  type JobStatus,
} from '@fixerity/domain';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, elevate, isUniqueViolation, many, one, withTx, type Ctx, type Tx } from '../lib/db.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit, emit, notifyParty, openOpsItem } from '../lib/events.js';
import { pageOf, prorate } from '../lib/util.js';
import { recordJobEvent, transitionJob } from './jobCore.js';
import { settleJob, voidPayment } from './payments.js';
import { evaluateShop, refreshProjection } from './sas.js';

/* ------------------------------------------------------------------------------------------
 * Job lifecycle and Trust & Monitoring persistence (source 2.6).
 * Job status and payment status are separate. Scores are computed by the TMA service from the
 * facts served here and applied exactly once per job.
 * ---------------------------------------------------------------------------------------- */

const JOB_COLS = `j.job_id, j.proposal_id, j.jsr_id, j.shop_id, j.customer_id, j.status, j.scope_creep_flag,
  lower(j.appointment_window) AS appointment_start, upper(j.appointment_window) AS appointment_end,
  j.shop_acknowledged_at, j.shop_arrived_at, j.job_started_at, j.job_completed_at, j.customer_rating, j.customer_rating_text,
  j.rated_at, j.payment_released_at, j.created_at, j.estimated_hours, j.internal_rating, j.no_show_at, j.settled_at,
  j.payment_hold_reason, j.score_applied, j.address_removed_at, j.version, j.updated_at`;

interface JobRow {
  job_id: string;
  proposal_id: string;
  jsr_id: string;
  shop_id: string;
  customer_id: string;
  status: JobStatus;
  scope_creep_flag: boolean;
  appointment_start: Date;
  appointment_end: Date;
  shop_acknowledged_at: Date | null;
  shop_arrived_at: Date | null;
  job_started_at: Date | null;
  job_completed_at: Date | null;
  customer_rating: number | null;
  customer_rating_text: string | null;
  rated_at: Date | null;
  payment_released_at: Date | null;
  created_at: Date;
  estimated_hours: number;
  internal_rating: number | null;
  no_show_at: Date | null;
  settled_at: Date | null;
  payment_hold_reason: string | null;
  score_applied: boolean;
  address_removed_at: Date | null;
  version: number;
  updated_at: Date;
}

export function registerJobRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock } = deps;

  /** Loads a job the caller is a party to. Anything else is answered exactly like "does not exist". */
  const loadOwn = async (tx: Tx, ctx: Ctx, id: string, lock = false): Promise<JobRow> => {
    const j = await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1 AND (j.customer_id = $2 OR j.shop_id = $3) ${lock ? 'FOR UPDATE' : ''}`, [id, ctx.customerId, ctx.shopId]);
    if (!j) throw forbidden();
    return j;
  };

  const jobView = async (tx: Tx, ctx: Ctx, j: JobRow) => {
    await elevate(tx); // ownership was established by loadOwn; the joins below cross tenants
    const p = (await one<any>(
      tx,
      `SELECT p.scope_narrative, p.customer_price_cents, p.price_ceiling_cents, p.shop_net_cents, p.platform_fee_cents, p.base_price_cents, p.cancellation_policy,
              s.business_name, c.display_name AS customer_name, r.location_zip, r.location_address, r.category, r.sub_type
       FROM contract_proposals p JOIN shops s ON s.shop_id = p.shop_id JOIN customers c ON c.customer_id = p.customer_id JOIN job_scope_records r ON r.jsr_id = p.jsr_id
       WHERE p.proposal_id = $1`,
      [j.proposal_id],
    ))!;
    const invoice = await one(tx, 'SELECT invoice_id, submitted_at, line_items, total_cents, approved_total_cents, ceiling_cents, exceeds_ceiling, status FROM invoices WHERE job_id = $1', [j.job_id]);
    const dispute = await one(
      tx,
      `SELECT d.dispute_id, d.reason_code, d.description, d.status, d.opened_at, r.outcome, r.captured_cents, r.shop_payout_cents, r.resolved_at
       FROM disputes d LEFT JOIN dispute_resolutions r USING (dispute_id) WHERE d.job_id = $1`,
      [j.job_id],
    );
    const pay = await one<any>(tx, 'SELECT payment_id, status, amount_authorized_cents, amount_captured_cents, amount_refunded_cents, transfer_status, transfer_amount_cents, capture_before FROM payments WHERE job_id = $1', [j.job_id]);
    const events = await many(tx, 'SELECT event_type, from_status, to_status, actor_role, occurred_at FROM job_lifecycle_events WHERE job_id = $1 ORDER BY occurred_at, event_id', [j.job_id]);
    const now = clock.now();
    const done = j.job_completed_at?.getTime() ?? null;
    const { internal_rating: _ir, score_applied: _sa, ...pub } = j;
    return {
      ...pub,
      // internal_rating (3.5 for AUTO_RATED) is never presented as a customer review
      auto_rated: j.status === 'AUTO_RATED' || (j.customer_rating === null && j.internal_rating !== null),
      scope_narrative: p.scope_narrative,
      category: p.category,
      sub_type: p.sub_type,
      shop_business_name: p.business_name,
      customer_display_name: p.customer_name,
      service_zip: p.location_zip,
      // the street address is visible to the two parties only while it is still stored
      service_address: p.location_address,
      terms: ctx.role === 'shop'
        ? { shop_net_cents: p.shop_net_cents, customer_price_cents: p.customer_price_cents, price_ceiling_cents: p.price_ceiling_cents }
        : { customer_price_cents: p.customer_price_cents, price_ceiling_cents: p.price_ceiling_cents, platform_fee_cents: p.platform_fee_cents, base_price_cents: p.base_price_cents },
      invoice,
      dispute,
      payment: pay && ctx.role === 'shop' ? { status: pay.status, transfer_status: pay.transfer_status, transfer_amount_cents: pay.transfer_amount_cents } : pay,
      lifecycle_events: events,
      can: {
        acknowledge: j.status === 'ACTIVATED',
        arrive: j.status === 'ACKNOWLEDGED',
        complete: j.status === 'IN_PROGRESS',
        invoice: !invoice && ['COMPLETED', 'RATED', 'AUTO_RATED'].includes(j.status),
        rate: j.status === 'COMPLETED' && done !== null && now.getTime() <= done + RATING_WINDOW_HOURS * HOUR_MS,
        dispute: !dispute && ['COMPLETED', 'RATED', 'AUTO_RATED'].includes(j.status) && done !== null && now.getTime() <= done + DISPUTE_WINDOW_HOURS * HOUR_MS,
      },
      server_time: now,
    };
  };

  const listJobs = (role: 'customer' | 'shop') => async (req: Parameters<typeof ctxOf>[0]) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ status: z.enum(JOB_STATUSES).optional() }).passthrough(), req.query ?? {});
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const who = role === 'customer' ? ['j.customer_id', ctx.customerId] : ['j.shop_id', ctx.shopId];
      const total = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM jobs j WHERE ${who[0]} = $1 AND ($2::text IS NULL OR j.status = $2)`, [who[1], q.status ?? null]))!.n;
      const rows = await many<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE ${who[0]} = $1 AND ($2::text IS NULL OR j.status = $2) ORDER BY j.created_at DESC LIMIT $3 OFFSET $4`, [who[1], q.status ?? null, limit, offset]);
      await elevate(tx);
      const items = [];
      for (const j of rows) {
        const x = (await one<any>(tx, 'SELECT p.scope_narrative, p.customer_price_cents, p.shop_net_cents, s.business_name, r.location_zip FROM contract_proposals p JOIN shops s ON s.shop_id = p.shop_id JOIN job_scope_records r ON r.jsr_id = p.jsr_id WHERE p.proposal_id = $1', [j.proposal_id]))!;
        items.push({
          job_id: j.job_id, status: j.status, appointment_start: j.appointment_start, appointment_end: j.appointment_end, scope_narrative: x.scope_narrative,
          shop_business_name: x.business_name, service_zip: x.location_zip, scope_creep_flag: j.scope_creep_flag, payment_hold_reason: j.payment_hold_reason,
          amount_cents: role === 'shop' ? x.shop_net_cents : x.customer_price_cents, created_at: j.created_at, job_completed_at: j.job_completed_at, settled_at: j.settled_at,
        });
      }
      return { items, page, limit, total };
    });
  };

  const getJob = async (req: Parameters<typeof ctxOf>[0]) => {
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => jobView(tx, ctx, await loadOwn(tx, ctx, uuidParam(req, 'job_id'))));
  };

  /** Runs one shop/customer lifecycle action under a row lock. A repeat of the same action is a no-op. */
  const act = async (ctx: Ctx, jobId: string, event: JobEvent, doneStates: JobStatus[], apply: (tx: Tx, j: JobRow, now: Date) => Promise<Record<string, unknown> | void>) =>
    withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, jobId, true);
      if (!jobMachine.can(j.status, event)) {
        if (doneStates.includes(j.status)) return jobView(tx, ctx, j); // duplicate action
        throw conflict('INVALID_TRANSITION', `a job that is ${j.status} cannot ${event.toLowerCase().replace(/_/g, ' ')}`, { status: j.status });
      }
      await elevate(tx);
      const payload = (await apply(tx, j, clock.now())) ?? {};
      await transitionJob(deps, tx, ctx, j, event, payload);
      await audit(tx, ctx, clock.now(), { action: `JOB_${event}`, entityType: 'job', entityId: j.job_id, detail: payload });
      return jobView(tx, ctx, (await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1`, [j.job_id]))!);
    });

  /* ----- Customer ----- */
  app.get('/v1/jobs', { preHandler: requireRole('customer') }, listJobs('customer'));
  app.get('/v1/jobs/:job_id', { preHandler: requireRole('customer') }, getJob);

  app.post('/v1/jobs/:job_id/rate', { preHandler: requireRole('customer') }, async (req) => {
    const body = parse(z.object({ rating: z.number().int().min(1).max(5), text: z.string().trim().max(500).optional() }).strict(), req.body);
    return act(ctxOf(req), uuidParam(req, 'job_id'), 'CUSTOMER_RATE', [], async (tx, j, now) => {
      if (!j.job_completed_at || now.getTime() > j.job_completed_at.getTime() + RATING_WINDOW_HOURS * HOUR_MS) throw conflict('RATING_WINDOW_CLOSED', 'the 24-hour rating window has closed');
      await tx.query('UPDATE jobs SET customer_rating = $2, customer_rating_text = $3, rated_at = $4 WHERE job_id = $1', [j.job_id, body.rating, body.text ?? null, now]);
      await notifyParty(tx, now, { shopId: j.shop_id }, { kind: 'JOB_RATED', title: 'A customer rated a job', body: `Rating: ${body.rating} of 5.`, entityType: 'job', entityId: j.job_id });
      return { rating: body.rating };
    });
  });

  app.post('/v1/jobs/:job_id/dispute', { preHandler: requireRole('customer') }, async (req, reply) => {
    const body = parse(
      z.object({
        reason_code: z.enum(['QUALITY', 'INCOMPLETE', 'OVERCHARGE', 'DAMAGE', 'NOT_AS_AGREED', 'OTHER']),
        description: z.string().trim().min(10).max(2000),
        evidence_object_ids: z.array(z.string().uuid()).max(5).optional(),
      }).strict(),
      req.body,
    );
    const ctx = ctxOf(req);
    let shopId = '';
    const out = await withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, uuidParam(req, 'job_id'), true);
      const now = clock.now();
      if (!jobMachine.can(j.status, 'OPEN_DISPUTE')) throw conflict('INVALID_TRANSITION', `a job that is ${j.status} cannot be disputed`, { status: j.status });
      if (!j.job_completed_at || now.getTime() > j.job_completed_at.getTime() + DISPUTE_WINDOW_HOURS * HOUR_MS) throw conflict('DISPUTE_WINDOW_CLOSED', 'the 72-hour dispute window has closed');
      const keys: string[] = [];
      for (const id of body.evidence_object_ids ?? []) {
        const m = await one<{ object_key: string }>(tx, "SELECT object_key FROM media_objects WHERE object_id = $1 AND owner_identity_id = $2 AND purpose = 'DISPUTE_EVIDENCE' AND status = 'UPLOADED'", [id, ctx.identityId]);
        if (!m) throw forbidden();
        keys.push(m.object_key);
      }
      let dispute;
      try {
        dispute = (await one<{ dispute_id: string }>(tx, 'INSERT INTO disputes (job_id, customer_id, shop_id, reason_code, description, evidence_s3_keys, prior_job_status, opened_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING dispute_id', [j.job_id, j.customer_id, j.shop_id, body.reason_code, body.description, keys, j.status, now]))!;
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('DISPUTE_EXISTS', 'this job already has a dispute');
        throw e;
      }
      await elevate(tx);
      // Capture and transfer are frozen from this moment (settlement refuses a disputed job).
      await tx.query("UPDATE invoices SET status = 'DISPUTED' WHERE job_id = $1 AND status IN ('SUBMITTED','APPROVED','HELD')", [j.job_id]);
      await tx.query("UPDATE jobs SET payment_hold_reason = 'DISPUTE_OPEN' WHERE job_id = $1", [j.job_id]);
      await transitionJob(deps, tx, ctx, j, 'OPEN_DISPUTE', { dispute_id: dispute.dispute_id, reason_code: body.reason_code });
      await emit(tx, ctx, now, { topic: TOPICS.JOB_DISPUTED, type: 'JOB_DISPUTED', key: j.job_id, payload: { job_id: j.job_id, dispute_id: dispute.dispute_id, shop_id: j.shop_id, reason_code: body.reason_code } });
      await openOpsItem(tx, now, { type: 'DISPUTE', subjectType: 'dispute', subjectId: dispute.dispute_id, priority: 1, payload: { job_id: j.job_id, reason_code: body.reason_code } });
      await audit(tx, ctx, now, { action: 'DISPUTE_OPENED', entityType: 'dispute', entityId: dispute.dispute_id, detail: { job_id: j.job_id, reason_code: body.reason_code } });
      await notifyParty(tx, now, { shopId: j.shop_id }, { kind: 'DISPUTE_OPENED', title: 'A customer opened a dispute', body: 'Payment for this job is on hold until Operations resolves it.', entityType: 'job', entityId: j.job_id });
      await evaluateShop(deps, tx, j.shop_id); // DISPUTE_OPEN suspension flag
      shopId = j.shop_id;
      return { dispute_id: dispute.dispute_id, job_status: 'DISPUTED' };
    });
    await refreshProjection(deps, shopId);
    return reply.code(201).send(out);
  });

  /* ----- Shop ----- */
  app.get('/v1/shop/jobs', { preHandler: requireRole('shop') }, listJobs('shop'));
  app.get('/v1/shop/jobs/:job_id', { preHandler: requireRole('shop') }, getJob);

  /** Job acknowledgement — a separate action from the proposal ACK. */
  app.post('/v1/shop/jobs/:job_id/ack', { preHandler: requireRole('shop') }, async (req) =>
    act(ctxOf(req), uuidParam(req, 'job_id'), 'SHOP_ACKNOWLEDGE', ['ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED'], async (tx, j, now) => {
      await tx.query('UPDATE jobs SET shop_acknowledged_at = $2 WHERE job_id = $1', [j.job_id, now]);
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'JOB_ACKNOWLEDGED', title: 'The shop acknowledged your job', body: 'They have confirmed the appointment.', entityType: 'job', entityId: j.job_id });
    }),
  );

  app.post('/v1/shop/jobs/:job_id/arrived', { preHandler: requireRole('shop') }, async (req) =>
    act(ctxOf(req), uuidParam(req, 'job_id'), 'SHOP_ARRIVED', ['IN_PROGRESS', 'COMPLETED'], async (tx, j, now) => {
      await tx.query('UPDATE jobs SET shop_arrived_at = $2, job_started_at = $2 WHERE job_id = $1', [j.job_id, now]);
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'JOB_STARTED', title: 'The shop has arrived', body: 'Work on your job has started.', entityType: 'job', entityId: j.job_id });
    }),
  );

  app.post('/v1/shop/jobs/:job_id/completed', { preHandler: requireRole('shop') }, async (req) =>
    act(ctxOf(req), uuidParam(req, 'job_id'), 'SHOP_COMPLETED', ['COMPLETED'], async (tx, j, now) => {
      const creep = j.job_started_at ? isScopeCreep(j.job_started_at, now, j.estimated_hours) : false;
      await tx.query('UPDATE jobs SET job_completed_at = $2, scope_creep_flag = $3 WHERE job_id = $1', [j.job_id, now, creep]);
      await tx.query("UPDATE reservations SET status = 'RELEASED', released_at = $2, release_reason = 'JOB_COMPLETED' WHERE job_id = $1 AND status = 'ACTIVE'", [j.job_id, now]);
      if (creep) await openOpsItem(tx, now, { type: 'SCOPE_CREEP', subjectType: 'job', subjectId: j.job_id, priority: 4, payload: { estimated_hours: j.estimated_hours } });
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'JOB_COMPLETED', title: 'Your job was marked complete', body: 'Please rate the job within 24 hours. You can open a dispute within 72 hours.', entityType: 'job', entityId: j.job_id });
      return { scope_creep: creep };
    }),
  );

  app.post('/v1/shop/jobs/:job_id/invoice', { preHandler: requireRole('shop') }, async (req, reply) => {
    const body = parse(
      z.object({ line_items: z.array(z.object({ description: z.string().trim().min(1).max(200), amount_cents: z.number().int().min(0).max(100_000_000) }).strict()).min(1).max(50) }).strict(),
      req.body,
    );
    const total = body.line_items.reduce((n, l) => n + l.amount_cents, 0);
    if (total <= 0) throw unprocessable('INVALID_INVOICE', 'the invoice total must be greater than zero');
    const ctx = ctxOf(req);
    const out = await withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, uuidParam(req, 'job_id'), true);
      if (!['COMPLETED', 'RATED', 'AUTO_RATED'].includes(j.status)) throw conflict('INVALID_TRANSITION', `an invoice cannot be submitted while the job is ${j.status}`, { status: j.status });
      await elevate(tx);
      const now = clock.now();
      const p = (await one<{ price_ceiling_cents: number }>(tx, 'SELECT price_ceiling_cents FROM contract_proposals WHERE proposal_id = $1', [j.proposal_id]))!;
      // DECISION (documented): the invoice total is the customer-facing total and is compared
      // with the customer-facing ceiling, the same basis used for scoring and capture.
      const exceeds = total > p.price_ceiling_cents;
      let inv;
      try {
        inv = (await one<{ invoice_id: string }>(tx, 'INSERT INTO invoices (job_id, shop_id, submitted_at, line_items, total_cents, ceiling_cents, exceeds_ceiling, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING invoice_id', [j.job_id, j.shop_id, now, JSON.stringify(body.line_items), total, p.price_ceiling_cents, exceeds, exceeds ? 'HELD' : 'APPROVED']))!;
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('INVOICE_EXISTS', 'this job already has an invoice');
        throw e;
      }
      if (exceeds) {
        // Ceiling breach: payment held, Operations queue item with a 2-hour SLA.
        await tx.query("UPDATE jobs SET payment_hold_reason = 'INVOICE_CEILING_BREACH' WHERE job_id = $1", [j.job_id]);
        await openOpsItem(tx, now, { type: 'INVOICE_CEILING_BREACH', subjectType: 'invoice', subjectId: inv.invoice_id, priority: 1, slaMinutes: CEILING_BREACH_SLA_HOURS * 60, payload: { job_id: j.job_id, total_cents: total, ceiling_cents: p.price_ceiling_cents } });
        await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'INVOICE_HELD', title: 'An invoice is above the agreed ceiling', body: 'Payment is on hold while our team reviews it. You will not be charged above the ceiling without your approval.', entityType: 'job', entityId: j.job_id });
      }
      await recordJobEvent(deps, tx, ctx, j, 'INVOICE_SUBMITTED', j.status, j.status, { invoice_id: inv.invoice_id, total_cents: total, exceeds_ceiling: exceeds });
      await audit(tx, ctx, now, { action: 'INVOICE_SUBMITTED', entityType: 'invoice', entityId: inv.invoice_id, detail: { job_id: j.job_id, total_cents: total, exceeds_ceiling: exceeds } });
      return { invoice_id: inv.invoice_id, status: exceeds ? 'HELD' : 'APPROVED', total_cents: total, ceiling_cents: p.price_ceiling_cents, exceeds_ceiling: exceeds };
    });
    return reply.code(201).send(out);
  });

  app.get('/v1/shop/performance', { preHandler: requireRole('shop') }, async (req) => {
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const a = await one<any>(tx, 'SELECT performance_score, jobs_completed, current_utilization, suspension_flags, active FROM shop_agents WHERE shop_id = $1', [ctx.shopId]);
      if (!a) return { configured: false, performance_score: null, jobs_completed: 0, history: [], ratings: { count: 0, average: null } };
      const history = await many(tx, 'SELECT job_id, kind, old_score, job_score, new_score, components, reason, created_at FROM performance_score_events WHERE shop_id = $1 ORDER BY created_at DESC, event_id LIMIT 50', [ctx.shopId]);
      // Real customer ratings only; neutral auto-ratings are not counted as reviews.
      const ratings = (await one<any>(tx, 'SELECT count(customer_rating)::int AS count, round(avg(customer_rating)::numeric, 2) AS average FROM jobs WHERE shop_id = $1 AND customer_rating IS NOT NULL', [ctx.shopId]))!;
      const jobs = await many(tx, 'SELECT status, count(*)::int AS n FROM jobs WHERE shop_id = $1 GROUP BY status', [ctx.shopId]);
      return { configured: true, performance_score: a.performance_score, jobs_completed: a.jobs_completed, current_utilization: a.current_utilization, suspension_flags: a.suspension_flags, active: a.active, ratings, job_counts: jobs, history };
    });
  });

  /* ----- Operations: invoice ceiling breach, disputes ----- */

  app.post('/v1/ops/invoices/:id/resolve', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ action: z.enum(['APPROVE_AT_CEILING', 'KEEP_HELD']), notes: z.string().min(3).max(1000) }).strict(), req.body);
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const inv = await one<any>(tx, 'SELECT * FROM invoices WHERE invoice_id = $1 FOR UPDATE', [uuidParam(req, 'id')]);
      if (!inv) throw notFound('invoice');
      if (inv.status !== 'HELD') throw conflict('NOT_HELD', `invoice is ${inv.status}`);
      const now = clock.now();
      if (body.action === 'APPROVE_AT_CEILING') {
        // Never above the contract ceiling: an increase would need a new, explicit customer authorization.
        await tx.query("UPDATE invoices SET status = 'APPROVED', approved_total_cents = ceiling_cents WHERE invoice_id = $1", [inv.invoice_id]);
        await tx.query("UPDATE jobs SET payment_hold_reason = NULL WHERE job_id = $1 AND payment_hold_reason = 'INVOICE_CEILING_BREACH'", [inv.job_id]);
        await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = $4, resolution_notes = $5 WHERE type = 'INVOICE_CEILING_BREACH' AND subject_id = $1 AND status = 'OPEN'", [inv.invoice_id, now, ctx.identityId, body.action, body.notes]);
      }
      await audit(tx, ctx, now, { action: 'INVOICE_BREACH_REVIEWED', entityType: 'invoice', entityId: inv.invoice_id, detail: { action: body.action, notes: body.notes, total_cents: inv.total_cents, ceiling_cents: inv.ceiling_cents } });
      return one(tx, 'SELECT invoice_id, job_id, status, total_cents, approved_total_cents, ceiling_cents FROM invoices WHERE invoice_id = $1', [inv.invoice_id]);
    });
  });

  app.get('/v1/ops/disputes/:id', { preHandler: requireRole('ops') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const d = await one<any>(tx, 'SELECT * FROM disputes WHERE dispute_id = $1', [uuidParam(req, 'id')]);
      if (!d) throw notFound('dispute');
      const job = (await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1`, [d.job_id]))!;
      const p = await one<any>(tx, 'SELECT p.customer_price_cents, p.price_ceiling_cents, p.platform_fee_cents, p.scope_narrative, s.business_name FROM contract_proposals p JOIN shops s USING (shop_id) WHERE p.proposal_id = $1', [job.proposal_id]);
      const evidence = await many(tx, 'SELECT object_id, mime_type, size_bytes FROM media_objects WHERE object_key = ANY($1)', [d.evidence_s3_keys]);
      return {
        dispute: { dispute_id: d.dispute_id, job_id: d.job_id, shop_id: d.shop_id, reason_code: d.reason_code, description: d.description, status: d.status, prior_job_status: d.prior_job_status, opened_at: d.opened_at },
        evidence, // fetch each through GET /v1/uploads/:id/url (signed, short-lived)
        resolution: await one(tx, 'SELECT outcome, captured_cents, shop_payout_cents, notes, resolved_by, resolved_at FROM dispute_resolutions WHERE dispute_id = $1', [d.dispute_id]),
        job,
        contract: p,
        invoice: await one(tx, 'SELECT invoice_id, line_items, total_cents, approved_total_cents, ceiling_cents, exceeds_ceiling, status FROM invoices WHERE job_id = $1', [d.job_id]),
        payment: await one(tx, 'SELECT payment_id, status, amount_authorized_cents, amount_captured_cents, ceiling_cents, capture_before, transfer_status FROM payments WHERE job_id = $1', [d.job_id]),
        lifecycle_events: await many(tx, 'SELECT event_type, from_status, to_status, actor_role, occurred_at FROM job_lifecycle_events WHERE job_id = $1 ORDER BY occurred_at, event_id', [d.job_id]),
      };
    }),
  );

  /**
   * RELEASE: capture the eligible amount and pay the shop.  PARTIAL: capture amount_cents (less
   * than the eligible amount) and pay the shop its share.  REFUND: release the hold; nothing is
   * charged. The decision is recorded once (idempotent); money moves through the settlement engine.
   */
  app.post('/v1/ops/disputes/:id/resolve', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ outcome: z.enum(DISPUTE_OUTCOMES), notes: z.string().trim().min(3).max(2000), amount_cents: z.number().int().positive().optional() }).strict(), req.body);
    const ctx = ctxOf(req);
    const disputeId = uuidParam(req, 'id');
    const decided = await withTx(ctx, async (tx) => {
      const d = await one<any>(tx, 'SELECT * FROM disputes WHERE dispute_id = $1 FOR UPDATE', [disputeId]);
      if (!d) throw notFound('dispute');
      const prior = await one<any>(tx, 'SELECT outcome, captured_cents, shop_payout_cents FROM dispute_resolutions WHERE dispute_id = $1', [disputeId]);
      if (prior) {
        if (prior.outcome !== body.outcome) throw conflict('ALREADY_RESOLVED', `this dispute was already resolved as ${prior.outcome}`);
        return { job_id: d.job_id as string, shop_id: d.shop_id as string, outcome: prior.outcome as string, fresh: false };
      }
      const job = (await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1 FOR UPDATE`, [d.job_id]))!;
      const pay = await one<any>(tx, 'SELECT * FROM payments WHERE job_id = $1 FOR UPDATE', [d.job_id]);
      const prop = (await one<any>(tx, 'SELECT customer_price_cents, platform_fee_cents, price_ceiling_cents FROM contract_proposals WHERE proposal_id = $1', [job.proposal_id]))!;
      const inv = await one<any>(tx, 'SELECT total_cents, approved_total_cents, ceiling_cents FROM invoices WHERE job_id = $1', [d.job_id]);
      // Eligible amount: the invoice (capped at the contract ceiling), or the contract price if no invoice exists.
      const eligible = Math.min(inv ? (inv.approved_total_cents ?? inv.total_cents) : prop.customer_price_cents, prop.price_ceiling_cents, pay?.amount_authorized_cents ?? 0);
      let captured = 0;
      if (body.outcome === 'RELEASE') {
        if (body.amount_cents !== undefined && body.amount_cents !== eligible) throw unprocessable('INVALID_ALLOCATION', `RELEASE captures the eligible amount (${eligible})`);
        captured = eligible;
      } else if (body.outcome === 'PARTIAL') {
        if (body.amount_cents === undefined || body.amount_cents >= eligible) throw unprocessable('INVALID_ALLOCATION', `PARTIAL needs amount_cents greater than 0 and less than ${eligible}`);
        captured = body.amount_cents;
      } else if (body.amount_cents !== undefined) {
        throw unprocessable('INVALID_ALLOCATION', 'REFUND does not take an amount');
      }
      if (body.outcome !== 'REFUND' && (!pay || pay.status !== 'AUTHORIZED' || captured <= 0)) throw conflict('PAYMENT_NOT_CAPTURABLE', `payment is ${pay?.status ?? 'missing'}; only REFUND is possible`);
      const payout = captured - prorate(captured, prop.platform_fee_cents, prop.customer_price_cents);
      const now = clock.now();
      await tx.query('INSERT INTO dispute_resolutions (dispute_id, outcome, captured_cents, shop_payout_cents, notes, resolved_by, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [disputeId, body.outcome, captured, payout, body.notes, ctx.identityId, now]);
      await tx.query("UPDATE disputes SET status = 'RESOLVED' WHERE dispute_id = $1", [disputeId]);
      await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = $4, resolution_notes = $5 WHERE type = 'DISPUTE' AND subject_id = $1 AND status = 'OPEN'", [disputeId, now, ctx.identityId, body.outcome, body.notes]);
      await audit(tx, ctx, now, { action: 'DISPUTE_RESOLVED', entityType: 'dispute', entityId: disputeId, detail: { outcome: body.outcome, captured_cents: captured, shop_payout_cents: payout, eligible_cents: eligible } });
      if (body.outcome === 'REFUND') {
        if (pay) await voidPayment(deps, tx, pay.payment_id, 'DISPUTE_REFUND');
        await tx.query('UPDATE jobs SET payment_hold_reason = NULL WHERE job_id = $1', [job.job_id]);
        await transitionJob(deps, tx, ctx, job, 'DISPUTE_RESOLVED_REFUNDED', { dispute_id: disputeId });
      }
      await notifyParty(tx, now, { customerId: d.customer_id }, { kind: 'DISPUTE_RESOLVED', title: 'Your dispute was resolved', body: body.outcome === 'REFUND' ? 'The card hold was released. You were not charged.' : body.outcome === 'PARTIAL' ? 'A reduced amount will be charged.' : 'The original amount will be charged.', entityType: 'job', entityId: d.job_id });
      await notifyParty(tx, now, { shopId: d.shop_id }, { kind: 'DISPUTE_RESOLVED', title: 'A dispute was resolved', body: `Outcome: ${body.outcome}.`, entityType: 'job', entityId: d.job_id });
      await evaluateShop(deps, tx, d.shop_id); // clears DISPUTE_OPEN when no dispute remains open
      return { job_id: d.job_id as string, shop_id: d.shop_id as string, outcome: body.outcome as string, fresh: true };
    });
    await refreshProjection(deps, decided.shop_id);
    const settlement = decided.outcome === 'REFUND' ? { state: 'REFUNDED' } : await settleJob(deps, decided.job_id);
    const job = await withTx(ctx, (tx) => one<{ status: string }>(tx, 'SELECT status FROM jobs WHERE job_id = $1', [decided.job_id]));
    return { dispute_id: disputeId, outcome: decided.outcome, job_status: job!.status, settlement };
  });

  /* ----- Internal: Trust & Monitoring Agent ----- */

  app.get('/internal/tma/jobs/:job_id', { preHandler: requireService }, async (req) =>
    withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1`, [uuidParam(req, 'job_id')]);
      if (!j) throw notFound('job');
      const p = (await one<any>(tx, 'SELECT customer_price_cents, price_ceiling_cents FROM contract_proposals WHERE proposal_id = $1', [j.proposal_id]))!;
      const inv = await one<any>(tx, 'SELECT total_cents FROM invoices WHERE job_id = $1', [j.job_id]);
      const scored = await one<any>(tx, "SELECT job_score, components FROM performance_score_events WHERE job_id = $1 AND kind = 'JOB_SCORE'", [j.job_id]);
      return {
        job_id: j.job_id,
        shop_id: j.shop_id,
        status: j.status,
        customer_rating: j.customer_rating,
        internal_rating: j.internal_rating,
        arrived_at: j.shop_arrived_at,
        window_start: j.appointment_start,
        invoice_cents: inv ? (inv.total_cents as number) : null,
        customer_price_cents: p.customer_price_cents,
        ceiling_cents: p.price_ceiling_cents,
        has_dispute: Boolean(await one(tx, 'SELECT 1 FROM disputes WHERE job_id = $1', [j.job_id])),
        score_applied: j.score_applied,
        original: scored,
        adjusted: Boolean(await one(tx, "SELECT 1 FROM performance_score_events WHERE job_id = $1 AND kind = 'ADJUSTMENT'", [j.job_id])),
        auto_rating_default: AUTO_RATING_DEFAULT,
      };
    }),
  );

  const scoreBody = z.object({ job_score: z.number().min(0).max(10), components: z.record(z.unknown()), reason: z.string().max(60).optional() }).strict();

  /** Applies a job score to the shop's EWMA exactly once (unique index + score_applied flag). */
  app.post('/internal/tma/jobs/:job_id/score', { preHandler: requireService }, async (req) => {
    const body = parse(scoreBody, req.body);
    let shopId = '';
    const out = await withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1 FOR UPDATE`, [uuidParam(req, 'job_id')]);
      if (!j) throw notFound('job');
      if (j.score_applied) return { applied: false, reason: 'ALREADY_SCORED' };
      if (!['RATED', 'AUTO_RATED', 'SETTLED', 'REFUNDED'].includes(j.status)) throw conflict('NOT_SCORABLE', `job is ${j.status}`);
      const a = (await one<{ performance_score: number }>(tx, 'SELECT performance_score FROM shop_agents WHERE shop_id = $1 FOR UPDATE', [j.shop_id]))!;
      const next = ewmaUpdate(a.performance_score, body.job_score);
      const now = clock.now();
      await tx.query("INSERT INTO performance_score_events (shop_id, job_id, kind, old_score, job_score, new_score, components, created_at) VALUES ($1,$2,'JOB_SCORE',$3,$4,$5,$6,$7)", [j.shop_id, j.job_id, a.performance_score, body.job_score, next, JSON.stringify(body.components), now]);
      await tx.query('UPDATE shop_agents SET performance_score = $2, jobs_completed = jobs_completed + 1, updated_at = $3 WHERE shop_id = $1', [j.shop_id, next, now]);
      await tx.query('UPDATE jobs SET score_applied = true WHERE job_id = $1', [j.job_id]);
      await audit(tx, SERVICE_CTX, now, { action: 'PERFORMANCE_SCORE_UPDATED', entityType: 'shop', entityId: j.shop_id, detail: { job_id: j.job_id, old: a.performance_score, job_score: body.job_score, new: next } });
      await evaluateShop(deps, tx, j.shop_id);
      shopId = j.shop_id;
      return { applied: true, old_score: a.performance_score, new_score: next };
    });
    if (shopId) await refreshProjection(deps, shopId);
    return out;
  });

  /**
   * A dispute that arrives after the job was scored is reconciled with ONE audited adjustment:
   * the shop score moves by (1 - alpha) x (corrected job score - original job score). The job is
   * never counted twice.
   */
  app.post('/internal/tma/jobs/:job_id/adjustment', { preHandler: requireService }, async (req) => {
    const body = parse(scoreBody, req.body);
    let shopId = '';
    const out = await withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1 FOR UPDATE`, [uuidParam(req, 'job_id')]);
      if (!j) throw notFound('job');
      const orig = await one<{ job_score: number }>(tx, "SELECT job_score FROM performance_score_events WHERE job_id = $1 AND kind = 'JOB_SCORE'", [j.job_id]);
      if (!orig) throw conflict('NOT_SCORED', 'the job has no score to adjust');
      if (await one(tx, "SELECT 1 FROM performance_score_events WHERE job_id = $1 AND kind = 'ADJUSTMENT'", [j.job_id])) return { applied: false, reason: 'ALREADY_ADJUSTED' };
      const a = (await one<{ performance_score: number }>(tx, 'SELECT performance_score FROM shop_agents WHERE shop_id = $1 FOR UPDATE', [j.shop_id]))!;
      const delta = Math.round(15 * (Math.round(body.job_score * 100) - Math.round(orig.job_score * 100))) / 100; // hundredths, alpha = 0.85
      const next = Math.min(10, Math.max(0, Math.round(a.performance_score * 100 + delta) / 100));
      const now = clock.now();
      await tx.query("INSERT INTO performance_score_events (shop_id, job_id, kind, old_score, job_score, new_score, components, reason, created_at) VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,$6,$7,$8)", [j.shop_id, j.job_id, a.performance_score, body.job_score, next, JSON.stringify(body.components), body.reason ?? 'DISPUTE_AFTER_SCORING', now]);
      await tx.query('UPDATE shop_agents SET performance_score = $2, updated_at = $3 WHERE shop_id = $1', [j.shop_id, next, now]);
      await audit(tx, SERVICE_CTX, now, { action: 'PERFORMANCE_SCORE_ADJUSTED', entityType: 'shop', entityId: j.shop_id, detail: { job_id: j.job_id, old: a.performance_score, new: next, original_job_score: orig.job_score, corrected_job_score: body.job_score } });
      await evaluateShop(deps, tx, j.shop_id);
      shopId = j.shop_id;
      return { applied: true, old_score: a.performance_score, new_score: next };
    });
    if (shopId) await refreshProjection(deps, shopId);
    return out;
  });
}

/* ---------- Timers ---------- */

/** No arrival by the end of the appointment window + 2h -> NO_SHOW. */
export async function tickNoShow(deps: Deps): Promise<number> {
  const { clock } = deps;
  const now = clock.now();
  const ids = await withTx(SERVICE_CTX, (tx) => many<{ job_id: string }>(tx, "SELECT job_id FROM jobs WHERE status IN ('ACTIVATED','ACKNOWLEDGED') AND upper(appointment_window) <= $1 LIMIT 50", [new Date(now.getTime() - NO_SHOW_GRACE_HOURS * HOUR_MS)]));
  for (const { job_id } of ids) {
    const shopId = await withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.job_id = $1 FOR UPDATE`, [job_id]);
      if (!j || !jobMachine.can(j.status, 'NO_SHOW')) return null;
      await tx.query('UPDATE jobs SET no_show_at = $2 WHERE job_id = $1', [job_id, now]);
      await transitionJob(deps, tx, SERVICE_CTX, j, 'NO_SHOW');
      await tx.query("UPDATE reservations SET status = 'RELEASED', released_at = $2, release_reason = 'NO_SHOW' WHERE job_id = $1 AND status = 'ACTIVE'", [job_id, now]);
      // The request may be booked again: this activated proposal no longer counts as the live one.
      await tx.query('UPDATE contract_proposals SET superseded_at = $2 WHERE proposal_id = $1', [j.proposal_id, now]);
      const pay = await one<{ payment_id: string }>(tx, 'SELECT payment_id FROM payments WHERE job_id = $1', [job_id]);
      if (pay) await voidPayment(deps, tx, pay.payment_id, 'NO_SHOW'); // the customer is not charged
      // The original request can be matched again; the unique index on jobs stops a second live job.
      await tx.query("UPDATE job_scope_records SET status = 'PENDING', pipeline_stage = 'REMATCH_OFFERED', pipeline_detail = $2, updated_at = $3 WHERE jsr_id = $1", [j.jsr_id, JSON.stringify({ no_show_job_id: job_id }), now]);
      await openOpsItem(tx, now, { type: 'NO_SHOW', subjectType: 'job', subjectId: job_id, priority: 1, payload: { shop_id: j.shop_id, jsr_id: j.jsr_id } });
      await audit(tx, SERVICE_CTX, now, { action: 'JOB_NO_SHOW', entityType: 'job', entityId: job_id, detail: { shop_id: j.shop_id } });
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'NO_SHOW', title: 'The shop did not arrive', body: 'We are sorry. The card hold was released and you were not charged. You can ask us to find another shop.', entityType: 'jsr', entityId: j.jsr_id });
      await notifyParty(tx, now, { shopId: j.shop_id }, { kind: 'NO_SHOW', title: 'A job was recorded as a no-show', body: 'No arrival was recorded within 2 hours of the appointment window.', entityType: 'job', entityId: job_id });
      await evaluateShop(deps, tx, j.shop_id);
      return j.shop_id;
    });
    if (shopId) await refreshProjection(deps, shopId);
  }
  return ids.length;
}

/** No customer rating within 24h -> AUTO_RATED with the neutral internal default (not a review). */
export async function tickAutoRate(deps: Deps): Promise<number> {
  const { clock } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const now = clock.now();
    const rows = await many<JobRow>(tx, `SELECT ${JOB_COLS} FROM jobs j WHERE j.status = 'COMPLETED' AND j.job_completed_at <= $1 LIMIT 100 FOR UPDATE SKIP LOCKED`, [new Date(now.getTime() - RATING_WINDOW_HOURS * HOUR_MS)]);
    for (const j of rows) {
      await tx.query('UPDATE jobs SET internal_rating = $2 WHERE job_id = $1', [j.job_id, AUTO_RATING_DEFAULT]);
      await transitionJob(deps, tx, SERVICE_CTX, j, 'AUTO_RATE', { internal_rating: AUTO_RATING_DEFAULT });
    }
    return rows.length;
  });
}

/**
 * 72h after settlement the street address is deleted and the stored point is coarsened to
 * roughly one kilometre; the ZIP code is retained (source 6.1).
 */
export async function tickAddressCleanup(deps: Deps): Promise<number> {
  const { clock } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const now = clock.now();
    const rows = await many<{ job_id: string; jsr_id: string }>(tx, "SELECT job_id, jsr_id FROM jobs WHERE status IN ('SETTLED','REFUNDED') AND address_removed_at IS NULL AND coalesce(settled_at, updated_at) <= $1 LIMIT 100 FOR UPDATE SKIP LOCKED", [new Date(now.getTime() - 72 * HOUR_MS)]);
    for (const r of rows) {
      await tx.query(
        `UPDATE job_scope_records SET location_address = NULL,
           location = ST_SetSRID(ST_MakePoint(round(ST_X(location::geometry)::numeric, 2)::float8, round(ST_Y(location::geometry)::numeric, 2)::float8), 4326)::geography
         WHERE jsr_id = $1`,
        [r.jsr_id],
      );
      await tx.query('UPDATE jobs SET address_removed_at = $2 WHERE job_id = $1', [r.job_id, now]);
      await audit(tx, SERVICE_CTX, now, { action: 'ADDRESS_REMOVED', entityType: 'job', entityId: r.job_id });
    }
    return rows.length;
  });
}
