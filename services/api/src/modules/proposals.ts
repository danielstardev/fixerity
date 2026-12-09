import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import {
  PLATFORM_CAP_CENTS,
  PROPOSAL_STATUSES,
  autoAcceptSatisfied,
  complexityToHours,
  computePriceBreakdown,
  exceedsPlatformCap,
  findSubType,
  proposalMachine,
  requiredAcknowledgements,
  type ProposalEvent,
} from '@fixerity/domain';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, elevate, isUniqueViolation, many, one, withTx, type Ctx, type Tx } from '../lib/db.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit, emit, notifyParty } from '../lib/events.js';
import { pageOf } from '../lib/util.js';
import { JSR_COLS, P_COLS, type JsrRow, type ProposalRow } from './shared.js';

/* ------------------------------------------------------------------------------------------
 * Contract proposals: persistence for the Contract Generation Agent and the dual-confirmation
 * state machine (source 2.5). The CGA generates; people confirm. Terminal states never move.
 * ---------------------------------------------------------------------------------------- */

const LIVE = ['PENDING', 'CUSTOMER_CONFIRMED', 'SHOP_CONFIRMED'];
type Closable = Pick<ProposalRow, 'proposal_id' | 'jsr_id' | 'shop_id' | 'customer_id' | 'status' | 'customer_confirmed_at'>;

/**
 * Closes a proposal (DECLINED / EXPIRED) through the state machine and, when `advance` is set,
 * hands the request back to the CGA for the next unattempted candidate.
 */
export async function closeProposal(
  deps: Deps,
  tx: Tx,
  ctx: Ctx,
  p: Closable,
  event: ProposalEvent,
  reason: string,
  opts: { advance: boolean; declineReason?: string | null; stage?: string },
): Promise<void> {
  const now = deps.clock.now();
  const to = proposalMachine.next(p.status, event);
  await tx.query(
    'UPDATE contract_proposals SET status = $2, status_reason = $3, decline_reason = $4, closed_at = $5, updated_at = $5, version = version + 1 WHERE proposal_id = $1',
    [p.proposal_id, to, reason, opts.declineReason ?? null, now],
  );
  if (opts.advance) {
    await tx.query(
      `UPDATE job_scope_records SET status = 'MATCHED', pipeline_stage = 'AWAITING_PRICING', pipeline_detail = $2, updated_at = $3
       WHERE jsr_id = $1 AND pipeline_stage NOT IN ('CANCELLED','ACTIVATED')`,
      [p.jsr_id, JSON.stringify({ note: 'NEXT_CANDIDATE', last_proposal_reason: reason }), now],
    );
  } else if (opts.stage) {
    await tx.query(
      `UPDATE job_scope_records SET status = 'PENDING', pipeline_stage = $2, pipeline_detail = $3, updated_at = $4
       WHERE jsr_id = $1 AND pipeline_stage NOT IN ('CANCELLED','ACTIVATED')`,
      [p.jsr_id, opts.stage, JSON.stringify({ last_proposal_reason: reason }), now],
    );
  }
  await emit(tx, ctx, now, {
    topic: event === 'EXPIRE' ? TOPICS.PROPOSAL_EXPIRED : TOPICS.PROPOSAL_DECLINED,
    type: event === 'EXPIRE' ? 'PROPOSAL_EXPIRED' : 'PROPOSAL_DECLINED',
    key: p.jsr_id,
    payload: { proposal_id: p.proposal_id, jsr_id: p.jsr_id, shop_id: p.shop_id, reason, advance: opts.advance },
  });
  await audit(tx, ctx, now, { action: `PROPOSAL_${to}`, entityType: 'proposal', entityId: p.proposal_id, detail: { from: p.status, event, reason } });
  await notifyParty(tx, now, { customerId: p.customer_id }, {
    kind: 'PROPOSAL_CLOSED',
    title: to === 'EXPIRED' ? 'A proposal expired' : 'A proposal was closed',
    body: opts.advance ? `Reason: ${reason}. We are preparing the next available option.` : `Reason: ${reason}.`,
    entityType: 'jsr',
    entityId: p.jsr_id,
    dedupeKey: `proposal-closed:${p.proposal_id}`,
  });
  if (p.customer_confirmed_at) {
    await notifyParty(tx, now, { shopId: p.shop_id }, { kind: 'PROPOSAL_CLOSED', title: 'A proposal was closed', body: `Reason: ${reason}.`, entityType: 'proposal', entityId: p.proposal_id, dedupeKey: `proposal-closed:${p.proposal_id}` });
  }
}

/** Is the shop still allowed to take work, and is the appointment still in the future? */
async function eligibilityProblem(tx: Tx, p: Pick<ProposalRow, 'shop_id' | 'appointment_start'>, now: Date): Promise<string | null> {
  const a = await one<{ active: boolean; suspension_flags: string[] }>(tx, 'SELECT active, suspension_flags FROM shop_agents WHERE shop_id = $1', [p.shop_id]);
  if (!a || !a.active || a.suspension_flags.length > 0) return 'SHOP_INELIGIBLE';
  if (p.appointment_start <= now) return 'SLOT_PASSED';
  return null;
}

/** CUSTOMER_CONFIRMED -> SHOP_CONFIRMED, by manual ACK or by the shop's own auto-accept rule. */
async function shopConfirm(deps: Deps, tx: Tx, ctx: Ctx, p: ProposalRow, auto: boolean): Promise<void> {
  const now = deps.clock.now();
  const to = proposalMachine.next(p.status, auto ? 'SHOP_AUTO_ACCEPT' : 'SHOP_ACK');
  await tx.query('UPDATE contract_proposals SET status = $2, shop_confirmed_at = $3, shop_auto_accepted = $4, updated_at = $3, version = version + 1 WHERE proposal_id = $1', [p.proposal_id, to, now, auto]);
  await tx.query("UPDATE job_scope_records SET pipeline_stage = 'ACTIVATING', pipeline_detail = '{}', updated_at = $2 WHERE jsr_id = $1", [p.jsr_id, now]);
  // Dual confirmation is complete; the Activation Service takes over (payment hold + reservation).
  await emit(tx, ctx, now, { topic: TOPICS.PROPOSAL_SHOP_CONFIRMED, type: 'PROPOSAL_SHOP_CONFIRMED', key: p.jsr_id, payload: { proposal_id: p.proposal_id, jsr_id: p.jsr_id, shop_id: p.shop_id, auto } });
  await audit(tx, ctx, now, { action: auto ? 'PROPOSAL_SHOP_AUTO_ACCEPTED' : 'PROPOSAL_SHOP_ACKNOWLEDGED', entityType: 'proposal', entityId: p.proposal_id, detail: auto ? { composite_score: p.composite_score } : {} });
  if (auto) await notifyParty(tx, now, { shopId: p.shop_id }, { kind: 'PROPOSAL_AUTO_ACCEPTED', title: 'A proposal was accepted by your agent', body: 'It met your auto-accept rule. The job becomes active once payment is authorized.', entityType: 'proposal', entityId: p.proposal_id });
  await notifyParty(tx, now, { customerId: p.customer_id }, { kind: 'PROPOSAL_SHOP_CONFIRMED', title: 'The shop confirmed', body: 'We are now authorizing payment and reserving your appointment.', entityType: 'proposal', entityId: p.proposal_id });
}

export function registerProposalRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;

  const customerView = async (tx: Tx, p: ProposalRow) => {
    const shop = await one<{ business_name: string }>(tx, 'SELECT business_name FROM shops WHERE shop_id = $1', [p.shop_id]);
    const alternatives = await many(
      tx,
      `SELECT c.rank, s.business_name, c.raw_price_cents, c.composite_score, lower(c.available_slot) AS slot_start, upper(c.available_slot) AS slot_end
       FROM mae_result_candidates c JOIN shops s USING (shop_id) WHERE c.mae_result_id = $1 AND c.shop_id <> $2 ORDER BY c.rank`,
      [p.mae_result_id, p.shop_id],
    );
    const job = await one<{ job_id: string; status: string }>(tx, 'SELECT job_id, status FROM jobs WHERE proposal_id = $1', [p.proposal_id]);
    const payment = await one<{ payment_id: string; status: string; failure_code: string | null }>(tx, 'SELECT payment_id, status, failure_code FROM payments WHERE proposal_id = $1', [p.proposal_id]);
    const now = clock.now();
    const { pdf_s3_key: _key, ...rest } = p;
    return {
      ...rest,
      shop_business_name: shop?.business_name ?? null,
      required_acknowledgements: requiredAcknowledgements({ budgetCeilingExceeded: p.budget_ceiling_exceeded, scopeWarning: p.scope_warning }),
      /** only the current PENDING, unexpired proposal can be acted on */
      actionable: p.status === 'PENDING' && now < p.expiry_at,
      alternatives, // read-only: there is never more than one actionable proposal
      job,
      payment,
      server_time: now,
    };
  };

  const shopView = (p: ProposalRow, zip: string | null) => ({
    proposal_id: p.proposal_id,
    status: p.status,
    status_reason: p.status_reason,
    scope_narrative: p.scope_narrative,
    appointment_start: p.appointment_start,
    appointment_end: p.appointment_end,
    estimated_hours: p.estimated_hours,
    shop_net_cents: p.shop_net_cents,
    customer_price_cents: p.customer_price_cents,
    platform_fee_cents: p.platform_fee_cents,
    price_ceiling_cents: p.price_ceiling_cents,
    yia_multiplier: p.yia_multiplier,
    composite_score: p.composite_score,
    cancellation_policy: p.cancellation_policy,
    service_zip: zip,
    customer_confirmed_at: p.customer_confirmed_at,
    shop_confirmed_at: p.shop_confirmed_at,
    shop_auto_accepted: p.shop_auto_accepted,
    shop_ack_deadline: p.shop_ack_deadline,
    /** the proposal ACK is not the job acknowledgement — that is a separate action on the job */
    awaiting_ack: p.status === 'CUSTOMER_CONFIRMED' && p.shop_ack_deadline !== null && clock.now() <= p.shop_ack_deadline,
    pdf_status: p.pdf_status,
    created_at: p.created_at,
    server_time: clock.now(),
  });

  /* ----- Customer ----- */

  app.get('/v1/proposals', { preHandler: requireRole('customer') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ status: z.enum(PROPOSAL_STATUSES).optional(), jsr_id: z.string().uuid().optional() }).passthrough(), req.query ?? {});
    return withTx(ctxOf(req), async (tx) => {
      const where = 'p.customer_id = $1 AND ($2::text IS NULL OR p.status = $2) AND ($3::uuid IS NULL OR p.jsr_id = $3)';
      const args = [ctxOf(req).customerId, q.status ?? null, q.jsr_id ?? null];
      const items = await many(tx, `SELECT ${P_COLS}, s.business_name AS shop_business_name FROM contract_proposals p JOIN shops s USING (shop_id) WHERE ${where} ORDER BY p.created_at DESC LIMIT $4 OFFSET $5`, [...args, limit, offset]);
      const total = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM contract_proposals p WHERE ${where}`, args))!.n;
      return { items: items.map(({ pdf_s3_key: _k, ...r }: any) => r), page, limit, total };
    });
  });

  app.get('/v1/proposals/:proposal_id', { preHandler: requireRole('customer') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 AND p.customer_id = $2`, [uuidParam(req, 'proposal_id'), ctxOf(req).customerId]);
      if (!p) throw forbidden();
      return customerView(tx, p);
    }),
  );

  app.post('/v1/proposals/:proposal_id/confirm', { preHandler: requireRole('customer') }, async (req) => {
    const id = uuidParam(req, 'proposal_id');
    const body = parse(z.object({ acknowledged_flags: z.array(z.enum(['budget_ceiling_exceeded', 'scope_warning', 'insurance_unverified'])).max(3).optional() }).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const out = await withTx(ctx, async (tx): Promise<{ fail?: AppError; view?: unknown }> => {
      const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 AND p.customer_id = $2 FOR UPDATE`, [id, ctx.customerId]);
      if (!p) throw forbidden();
      await elevate(tx);
      // A repeated confirmation is answered with the current state; it never confirms twice.
      if (['CUSTOMER_CONFIRMED', 'SHOP_CONFIRMED', 'ACTIVATED'].includes(p.status)) return { view: await customerView(tx, p) };
      if (p.status !== 'PENDING') throw conflict('PROPOSAL_NOT_ACTIONABLE', `this proposal is ${p.status}`, { status: p.status, reason: p.status_reason });
      const now = clock.now();
      if (now >= p.expiry_at) {
        await closeProposal(deps, tx, ctx, p, 'EXPIRE', 'EXPIRED', { advance: true });
        return { fail: conflict('PROPOSAL_EXPIRED', 'this proposal has expired; the next option is being prepared') };
      }
      const missing = requiredAcknowledgements({ budgetCeilingExceeded: p.budget_ceiling_exceeded, scopeWarning: p.scope_warning }).filter((f) => !(body.acknowledged_flags ?? []).includes(f));
      if (missing.length) throw unprocessable('ACKNOWLEDGEMENT_REQUIRED', 'acknowledge the flagged terms before confirming', { required: missing });
      const method = await one(tx, 'SELECT 1 FROM payment_methods WHERE customer_id = $1 AND is_default AND deleted_at IS NULL', [p.customer_id]);
      if (!method) throw unprocessable('PAYMENT_METHOD_REQUIRED', 'add a payment method before confirming');
      const problem = await eligibilityProblem(tx, p, now);
      if (problem) {
        await closeProposal(deps, tx, ctx, p, 'INELIGIBLE', problem, { advance: true });
        return { fail: conflict('PROPOSAL_NO_LONGER_AVAILABLE', 'this option is no longer available; the next one is being prepared', { reason: problem }) };
      }
      const to = proposalMachine.next(p.status, 'CUSTOMER_CONFIRM');
      const deadline = new Date(now.getTime() + config.cga.shopAckSeconds * 1000);
      await tx.query('UPDATE contract_proposals SET status = $2, customer_confirmed_at = $3, acknowledged_flags = $4, shop_ack_deadline = $5, updated_at = $3, version = version + 1 WHERE proposal_id = $1', [id, to, now, body.acknowledged_flags ?? [], deadline]);
      await tx.query("UPDATE job_scope_records SET pipeline_stage = 'AWAITING_SHOP', pipeline_detail = '{}', updated_at = $2 WHERE jsr_id = $1", [p.jsr_id, now]);
      await emit(tx, ctx, now, { topic: TOPICS.PROPOSAL_CUSTOMER_CONFIRMED, type: 'PROPOSAL_CUSTOMER_CONFIRMED', key: p.jsr_id, payload: { proposal_id: id, jsr_id: p.jsr_id, shop_id: p.shop_id } });
      await audit(tx, ctx, now, { action: 'PROPOSAL_CUSTOMER_CONFIRMED', entityType: 'proposal', entityId: id, detail: { acknowledged_flags: body.acknowledged_flags ?? [] } });
      await notifyParty(tx, now, { shopId: p.shop_id }, { kind: 'PROPOSAL_AWAITING_ACK', title: 'A customer confirmed a proposal', body: `Acknowledge within ${Math.round(config.cga.shopAckSeconds / 60)} minutes or it moves to the next shop.`, entityType: 'proposal', entityId: id });
      return { view: await customerView(tx, (await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1`, [id]))!) };
    });
    if (out.fail) throw out.fail;
    return out.view;
  });

  app.post('/v1/proposals/:proposal_id/decline', { preHandler: requireRole('customer') }, async (req) => {
    const id = uuidParam(req, 'proposal_id');
    const body = parse(z.object({ decline_reason: z.string().trim().max(500).optional() }).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 AND p.customer_id = $2 FOR UPDATE`, [id, ctx.customerId]);
      if (!p) throw forbidden();
      await elevate(tx);
      if (p.status === 'DECLINED') return customerView(tx, p);
      if (p.status !== 'PENDING') throw conflict('PROPOSAL_NOT_ACTIONABLE', `this proposal is ${p.status}`, { status: p.status, reason: p.status_reason });
      await closeProposal(deps, tx, ctx, p, 'CUSTOMER_DECLINE', 'CUSTOMER_DECLINED', { advance: true, declineReason: body.decline_reason });
      return customerView(tx, (await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1`, [id]))!);
    });
  });

  /** Signed, short-lived link to the private contract PDF (either party to the proposal). */
  app.get('/v1/proposals/:proposal_id/pdf', { preHandler: requireRole('customer', 'shop') }, async (req) => {
    const ctx = ctxOf(req);
    const p = await withTx(ctx, (tx) =>
      one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 AND (p.customer_id = $2 OR (p.shop_id = $3 AND p.customer_confirmed_at IS NOT NULL))`, [uuidParam(req, 'proposal_id'), ctx.customerId, ctx.shopId]),
    );
    if (!p) throw forbidden();
    if (p.pdf_status !== 'READY' || !p.pdf_s3_key) throw conflict('PDF_NOT_READY', p.pdf_status === 'FAILED' ? 'the PDF could not be generated' : 'the PDF is still being generated');
    return { url: deps.storage.signedUrl('get', p.pdf_s3_key, 300, new Date()), expires_in: 300 };
  });

  /* ----- Shop: proposals awaiting ACK (never an open marketplace of leads) ----- */

  app.get('/v1/shop/proposals', { preHandler: requireRole('shop') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ status: z.enum([...PROPOSAL_STATUSES, 'ALL']).optional() }).passthrough(), req.query ?? {});
    // The source's "?status=PENDING" means "pending the shop's ACK", i.e. CUSTOMER_CONFIRMED.
    const status = q.status === undefined || q.status === 'PENDING' ? 'CUSTOMER_CONFIRMED' : q.status;
    return withTx(ctxOf(req), async (tx) => {
      // Rows are restricted to the caller's shop id from the JWT; the ZIP join needs the service context.
      await elevate(tx);
      const where = "p.shop_id = $1 AND p.customer_confirmed_at IS NOT NULL AND ($2 = 'ALL' OR p.status = $2)";
      const rows = await many<ProposalRow & { location_zip: string }>(tx, `SELECT ${P_COLS}, j.location_zip FROM contract_proposals p JOIN job_scope_records j USING (jsr_id) WHERE ${where} ORDER BY p.created_at DESC LIMIT $3 OFFSET $4`, [ctxOf(req).shopId, status, limit, offset]);
      const total = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM contract_proposals p WHERE ${where}`, [ctxOf(req).shopId, status]))!.n;
      return { items: rows.map((r) => shopView(r, r.location_zip)), page, limit, total };
    });
  });

  // The join to job_scope_records is done under the service context (the shop cannot read JSRs).
  const loadForShop = async (tx: Tx, ctx: Ctx, id: string, lock: boolean): Promise<ProposalRow & { location_zip: string }> => {
    const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 AND p.shop_id = $2 AND p.customer_confirmed_at IS NOT NULL ${lock ? 'FOR UPDATE' : ''}`, [id, ctx.shopId]);
    if (!p) throw forbidden();
    await elevate(tx);
    const j = await one<{ location_zip: string }>(tx, 'SELECT location_zip FROM job_scope_records WHERE jsr_id = $1', [p.jsr_id]);
    return { ...p, location_zip: j?.location_zip ?? '' };
  };

  app.get('/v1/shop/proposals/:id', { preHandler: requireRole('shop') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const p = await loadForShop(tx, ctxOf(req), uuidParam(req, 'id'), false);
      return shopView(p, p.location_zip);
    }),
  );

  app.post('/v1/shop/proposals/:id/ack', { preHandler: requireRole('shop') }, async (req) => {
    parse(z.object({}).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'id');
    const out = await withTx(ctx, async (tx): Promise<{ fail?: AppError; view?: unknown }> => {
      const p = await loadForShop(tx, ctx, id, true);
      if (p.status === 'SHOP_CONFIRMED' || p.status === 'ACTIVATED') return { view: shopView(p, p.location_zip) }; // duplicate ACK
      if (p.status !== 'CUSTOMER_CONFIRMED') throw conflict('PROPOSAL_NOT_ACTIONABLE', `this proposal is ${p.status}`, { status: p.status, reason: p.status_reason });
      const now = clock.now();
      if (p.shop_ack_deadline && now > p.shop_ack_deadline) {
        await closeProposal(deps, tx, ctx, p, 'SHOP_TIMEOUT', 'SHOP_TIMEOUT', { advance: true });
        return { fail: conflict('ACK_WINDOW_CLOSED', 'the acknowledgement window has closed') };
      }
      const problem = await eligibilityProblem(tx, p, now);
      if (problem) {
        await closeProposal(deps, tx, ctx, p, 'INELIGIBLE', problem, { advance: true });
        return { fail: conflict('PROPOSAL_NO_LONGER_AVAILABLE', 'this proposal can no longer be accepted', { reason: problem }) };
      }
      await shopConfirm(deps, tx, ctx, p, false);
      const fresh = (await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1`, [id]))!;
      return { view: shopView(fresh, p.location_zip) };
    });
    if (out.fail) throw out.fail;
    return out.view;
  });

  app.post('/v1/shop/proposals/:id/decline', { preHandler: requireRole('shop') }, async (req) => {
    const body = parse(z.object({ decline_reason: z.string().trim().min(1).max(500) }).strict(), req.body);
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'id');
    return withTx(ctx, async (tx) => {
      const p = await loadForShop(tx, ctx, id, true);
      if (p.status === 'DECLINED') return shopView(p, p.location_zip);
      if (p.status !== 'CUSTOMER_CONFIRMED') throw conflict('PROPOSAL_NOT_ACTIONABLE', `this proposal is ${p.status}`, { status: p.status, reason: p.status_reason });
      await closeProposal(deps, tx, ctx, p, 'SHOP_DECLINE', 'SHOP_DECLINED', { advance: true, declineReason: body.decline_reason });
      const fresh = (await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1`, [id]))!;
      return shopView(fresh, p.location_zip);
    });
  });

  /* ----- Internal: Shop Agent auto-accept ----- */

  app.post('/internal/sas/proposals/:id/auto-accept', { preHandler: requireService }, async (req) =>
    withTx(SERVICE_CTX, async (tx) => {
      const p = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.proposal_id = $1 FOR UPDATE`, [uuidParam(req, 'id')]);
      if (!p) throw notFound('proposal');
      if (p.status !== 'CUSTOMER_CONFIRMED') return { status: p.status, applied: false };
      const a = await one<{ auto_accept_threshold: number | null }>(tx, 'SELECT auto_accept_threshold FROM shop_agents WHERE shop_id = $1', [p.shop_id]);
      // Auto-accept only replaces the shop's manual ACK. It never bypasses customer confirmation or payment.
      if (!autoAcceptSatisfied(a?.auto_accept_threshold, p.composite_score)) return { status: p.status, applied: false };
      if (await eligibilityProblem(tx, p, clock.now())) return { status: p.status, applied: false };
      await shopConfirm(deps, tx, SERVICE_CTX, p, true);
      return { status: 'SHOP_CONFIRMED', applied: true };
    }),
  );

  /* ----- Internal: Contract Generation Agent ----- */

  const todayIso = (): string => clock.now().toISOString().slice(0, 10);

  app.get('/internal/contracts/:jsr_id/next', { preHandler: requireService }, async (req) =>
    withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [uuidParam(req, 'jsr_id')]);
      if (!j) throw notFound('jsr');
      if (j.pipeline_stage !== 'AWAITING_PRICING' || !j.current_mae_result_id) throw conflict('NOT_READY', `request is ${j.pipeline_stage}`);
      if (await one(tx, 'SELECT 1 FROM contract_proposals WHERE jsr_id = $1 AND status = ANY($2)', [j.jsr_id, LIVE])) throw conflict('LIVE_PROPOSAL_EXISTS', 'a proposal is already live for this request');
      const pricing = (await one<{ total: number; pending: number }>(tx, "SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'PENDING')::int AS pending FROM pricing_decisions WHERE mae_result_id = $1", [j.current_mae_result_id]))!;
      if (pricing.total === 0 || pricing.pending > 0) throw conflict('PRICING_PENDING', 'pricing has not been decided yet');
      const now = clock.now();
      const rows = await many<any>(
        tx,
        `SELECT c.candidate_id, c.shop_id, c.rank, c.composite_score, c.raw_price_cents, lower(c.available_slot) AS slot_start, upper(c.available_slot) AS slot_end,
                c.scoring_inputs, d.pricing_id, d.approved_multiplier::text AS approved_multiplier, s.business_name, s.documents_verified,
                a.active, a.suspension_flags, a.insurance_expiry,
                EXISTS (SELECT 1 FROM contract_proposals p WHERE p.mae_result_id = c.mae_result_id AND p.shop_id = c.shop_id) AS attempted,
                EXISTS (SELECT 1 FROM reservations r WHERE r.shop_id = c.shop_id AND r.status = 'ACTIVE' AND r.slot && c.available_slot) AS slot_taken
         FROM mae_result_candidates c
         JOIN pricing_decisions d ON d.candidate_id = c.candidate_id
         JOIN shops s ON s.shop_id = c.shop_id
         JOIN shop_agents a ON a.shop_id = c.shop_id
         WHERE c.mae_result_id = $1 ORDER BY c.rank`,
        [j.current_mae_result_id],
      );
      return {
        now,
        jsr: {
          jsr_id: j.jsr_id,
          version: j.version,
          category: j.category,
          sub_type: j.sub_type,
          sub_type_label: j.category && j.sub_type ? (findSubType(j.category, j.sub_type)?.label ?? j.sub_type) : null,
          urgency_tier: j.urgency_tier,
          complexity: j.complexity_estimate,
          scope_narrative: j.scope_narrative,
          budget_ceiling_cents: j.budget_ceiling_cents,
          scope_exceeds_ceiling: j.scope_exceeds_ceiling,
          zip: j.location_zip,
        },
        mae_result_id: j.current_mae_result_id,
        attempted_from_result: rows.filter((r) => r.attempted).length,
        candidates: rows
          .filter((r) => !r.attempted)
          .map((r) => {
            const ineligible = !r.active || r.suspension_flags.length > 0 ? 'SHOP_INELIGIBLE' : r.slot_start <= now ? 'SLOT_PASSED' : r.slot_taken ? 'SLOT_TAKEN' : null;
            return {
              candidate_id: r.candidate_id,
              shop_id: r.shop_id,
              business_name: r.business_name,
              rank: r.rank,
              composite_score: r.composite_score,
              slot: { start: r.slot_start, end: r.slot_end },
              base_rate_cents_per_hr: r.scoring_inputs.baseRateCentsPerHr as number, // immutable MAE input
              approved_multiplier: r.approved_multiplier,
              insurance_verified: Boolean(r.documents_verified && r.insurance_expiry && r.insurance_expiry >= todayIso()),
              eligible: ineligible === null,
              ineligible_reason: ineligible,
            };
          }),
        config: {
          fee_rate: config.cga.feeRate,
          ceiling_multiplier: config.cga.ceilingMultiplier,
          platform_cap_cents: PLATFORM_CAP_CENTS,
          expiry_seconds: config.cga.proposalExpirySeconds,
          // Recorded on the contract; the fee is NOT charged automatically until the policy is approved.
          cancellation_policy: { customer_free_cancel_hrs: 4, fee_cents: 2500, auto_charge: false },
        },
      };
    }),
  );

  const termsSchema = z
    .object({
      base_price_cents: z.number().int().positive(),
      platform_fee_cents: z.number().int().min(0),
      customer_price_cents: z.number().int().positive(),
      shop_net_cents: z.number().int().positive(),
      price_ceiling_cents: z.number().int().positive(),
      yia_multiplier: z.string().regex(/^[01]\.\d{3}$/),
      estimated_hours: z.number().positive(),
    })
    .strict();

  app.post('/internal/contracts/:jsr_id/proposals', { preHandler: requireService }, async (req, reply) => {
    const jsrId = uuidParam(req, 'jsr_id');
    const body = parse(
      z
        .object({
          candidate_id: z.string().uuid(),
          terms: termsSchema,
          flags: z.object({ budget_ceiling_exceeded: z.boolean(), insurance_unverified: z.boolean(), scope_warning: z.boolean() }).strict(),
          cancellation_policy: z.object({ customer_free_cancel_hrs: z.number(), fee_cents: z.number().int(), auto_charge: z.literal(false) }).strict(),
        })
        .strict(),
      req.body,
    );
    try {
      const created = await withTx(SERVICE_CTX, async (tx) => {
        const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [jsrId]);
        if (!j) throw notFound('jsr');
        if (j.pipeline_stage !== 'AWAITING_PRICING' || !j.current_mae_result_id || !j.complexity_estimate) throw conflict('NOT_READY', `request is ${j.pipeline_stage}`);
        const c = await one<any>(
          tx,
          `SELECT c.*, lower(c.available_slot) AS slot_start, upper(c.available_slot) AS slot_end, d.pricing_id, d.status AS pricing_status, d.approved_multiplier::text AS approved_multiplier,
                  s.documents_verified, a.insurance_expiry, a.active, a.suspension_flags
           FROM mae_result_candidates c JOIN pricing_decisions d ON d.candidate_id = c.candidate_id JOIN shops s ON s.shop_id = c.shop_id JOIN shop_agents a ON a.shop_id = c.shop_id
           WHERE c.candidate_id = $1 AND c.mae_result_id = $2`,
          [body.candidate_id, j.current_mae_result_id],
        );
        if (!c) throw unprocessable('UNKNOWN_CANDIDATE', 'candidate does not belong to the current matching result');
        if (c.pricing_status !== 'DECIDED') throw conflict('PRICING_PENDING', 'pricing has not been decided for this candidate');
        const now = clock.now();
        if (!c.active || c.suspension_flags.length > 0 || c.slot_start <= now) throw conflict('CANDIDATE_INELIGIBLE', 'candidate is no longer eligible');

        // The API owns the persisted truth: terms are recomputed from the approved multiplier and
        // the immutable MAE inputs, and must match what the CGA generated to the cent.
        const expected = computePriceBreakdown({
          baseRateCentsPerHr: c.scoring_inputs.baseRateCentsPerHr,
          complexity: j.complexity_estimate,
          multiplier: c.approved_multiplier,
          feeRate: config.cga.feeRate,
          ceilingMultiplier: config.cga.ceilingMultiplier,
        });
        const t = body.terms;
        if (
          t.base_price_cents !== expected.basePriceCents || t.platform_fee_cents !== expected.platformFeeCents || t.customer_price_cents !== expected.customerPriceCents ||
          t.shop_net_cents !== expected.shopNetCents || t.price_ceiling_cents !== expected.priceCeilingCents || t.yia_multiplier !== expected.yiaMultiplier ||
          t.estimated_hours !== complexityToHours(j.complexity_estimate)
        ) {
          throw unprocessable('TERMS_MISMATCH', 'proposal terms do not match the approved pricing');
        }
        if (exceedsPlatformCap(expected)) throw unprocessable('EXCEEDS_PLATFORM_CAP', 'customer total is above the platform cap');
        const flags = {
          budget_ceiling_exceeded: j.budget_ceiling_cents !== null && expected.customerPriceCents > j.budget_ceiling_cents,
          scope_warning: j.scope_exceeds_ceiling,
          insurance_unverified: !(c.documents_verified && c.insurance_expiry && c.insurance_expiry >= todayIso()),
        };
        if (flags.budget_ceiling_exceeded !== body.flags.budget_ceiling_exceeded || flags.scope_warning !== body.flags.scope_warning || flags.insurance_unverified !== body.flags.insurance_unverified) {
          throw unprocessable('FLAGS_MISMATCH', 'proposal flags do not match the business rules');
        }
        const expiry = new Date(now.getTime() + config.cga.proposalExpirySeconds * 1000);
        const snapshot = {
          jsr: { jsr_id: j.jsr_id, version: j.version, category: j.category, sub_type: j.sub_type, urgency_tier: j.urgency_tier, complexity: j.complexity_estimate, estimated_value_cents: j.estimated_value_cents, budget_ceiling_cents: j.budget_ceiling_cents, zip: j.location_zip, scope_narrative: j.scope_narrative },
          candidate: { candidate_id: c.candidate_id, shop_id: c.shop_id, rank: c.rank, composite_score: c.composite_score, raw_price_cents: c.raw_price_cents, distance_m: c.distance_m, slot: { start: c.slot_start, end: c.slot_end }, scoring_inputs: c.scoring_inputs },
          terms: t,
          flags,
          cancellation_policy: body.cancellation_policy,
        };
        const p = (await one<{ proposal_id: string }>(
          tx,
          `INSERT INTO contract_proposals (jsr_id, shop_id, customer_id, mae_result_id, base_price_cents, platform_fee_cents, customer_price_cents, shop_net_cents,
             price_ceiling_cents, yia_multiplier, scope_narrative, appointment_window, cancellation_policy, expiry_at, budget_ceiling_exceeded, insurance_unverified,
             scope_warning, created_at, updated_at, candidate_id, pricing_id, jsr_version, composite_score, estimated_hours, snapshot)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::tstzrange,$13,$14,$15,$16,$17,$18,$18,$19,$20,$21,$22,$23,$24) RETURNING proposal_id`,
          [
            j.jsr_id, c.shop_id, j.customer_id, j.current_mae_result_id, t.base_price_cents, t.platform_fee_cents, t.customer_price_cents, t.shop_net_cents,
            t.price_ceiling_cents, t.yia_multiplier, j.scope_narrative, c.available_slot, JSON.stringify(body.cancellation_policy), expiry,
            flags.budget_ceiling_exceeded, flags.insurance_unverified, flags.scope_warning, now, c.candidate_id, c.pricing_id, j.version, c.composite_score,
            t.estimated_hours, JSON.stringify(snapshot),
          ],
        ))!;
        await tx.query("UPDATE job_scope_records SET pipeline_stage = 'PROPOSAL_PENDING', pipeline_detail = '{}', updated_at = $2 WHERE jsr_id = $1", [j.jsr_id, now]);
        await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PROPOSAL_CREATED, type: 'PROPOSAL_CREATED', key: j.jsr_id, payload: { proposal_id: p.proposal_id, jsr_id: j.jsr_id, shop_id: c.shop_id } });
        await audit(tx, SERVICE_CTX, now, { action: 'PROPOSAL_CREATED', entityType: 'proposal', entityId: p.proposal_id, detail: { candidate_id: c.candidate_id, rank: c.rank } });
        await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'PROPOSAL_READY', title: 'A proposal is ready', body: `Review and confirm within ${Math.round(config.cga.proposalExpirySeconds / 60)} minutes.`, entityType: 'proposal', entityId: p.proposal_id });
        return p;
      });
      return reply.code(201).send(created);
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('PROPOSAL_EXISTS', 'a proposal already exists for this request or candidate');
      throw e;
    }
  });

  /** No candidate of the current result can be offered. Decide between a re-match and giving up. */
  app.post('/internal/contracts/:jsr_id/exhausted', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ skipped: z.array(z.object({ candidate_id: z.string().uuid(), reason: z.string().max(60) }).strict()).max(10).default([]) }).strict(), req.body ?? {});
    return withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [uuidParam(req, 'jsr_id')]);
      if (!j) throw notFound('jsr');
      if (j.pipeline_stage !== 'AWAITING_PRICING') throw conflict('NOT_READY', `request is ${j.pipeline_stage}`);
      const now = clock.now();
      const attempted = (await one<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM contract_proposals WHERE mae_result_id = $1', [j.current_mae_result_id]))!.n;
      // A fresh run can only help if something changed: a shop was attempted (now excluded) or a
      // skip reason that matching itself re-evaluates. Price-cap skips alone would loop forever.
      const rematchUseful = attempted > 0 || body.skipped.some((s) => s.reason !== 'EXCEEDS_PLATFORM_CAP');
      if (rematchUseful) {
        await tx.query("UPDATE job_scope_records SET pipeline_stage = 'QUEUED_FOR_MATCHING', pipeline_detail = $2, matching_attempts = 0, updated_at = $3 WHERE jsr_id = $1", [j.jsr_id, JSON.stringify({ note: 'REMATCH_AFTER_CANDIDATES_EXHAUSTED' }), now]);
        await emit(tx, SERVICE_CTX, now, { topic: TOPICS.INTENT_REMATCH_REQUESTED, type: 'JSR_REMATCH_REQUESTED', key: j.jsr_id, payload: { jsr_id: j.jsr_id, reason: 'CANDIDATES_EXHAUSTED' } });
        return { action: 'REMATCH' };
      }
      await tx.query("UPDATE job_scope_records SET status = 'PENDING', pipeline_stage = 'CANDIDATES_EXHAUSTED', pipeline_detail = $2, updated_at = $3 WHERE jsr_id = $1", [j.jsr_id, JSON.stringify({ skipped: body.skipped }), now]);
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'CANDIDATES_EXHAUSTED', title: 'No shop could take this job', body: 'Please revise your request (time window or budget) and try again.', entityType: 'jsr', entityId: j.jsr_id });
      return { action: 'EXHAUSTED' };
    });
  });

  /** Everything the PDF template needs. No contact details: names, scope, schedule and money only. */
  app.get('/internal/contracts/proposals/:id', { preHandler: requireService }, async (req) => {
    const r = await withTx(SERVICE_CTX, (tx) =>
      one<any>(
        tx,
        `SELECT ${P_COLS}, s.business_name, cu.display_name AS customer_name, j.category, j.sub_type, j.location_zip, a.availability_calendar->>'timezone' AS timezone
         FROM contract_proposals p JOIN shops s ON s.shop_id = p.shop_id JOIN customers cu ON cu.customer_id = p.customer_id
         JOIN job_scope_records j ON j.jsr_id = p.jsr_id JOIN shop_agents a ON a.shop_id = p.shop_id WHERE p.proposal_id = $1`,
        [uuidParam(req, 'id')],
      ),
    );
    if (!r) throw notFound('proposal');
    const { pdf_s3_key: _k, ...rest } = r;
    return rest;
  });

  app.put('/internal/contracts/proposals/:id/pdf', { preHandler: requireService }, async (req) => {
    const id = uuidParam(req, 'id');
    const body = parse(z.object({ content_base64: z.string().min(8).max(900_000) }).strict(), req.body);
    const pdf = Buffer.from(body.content_base64, 'base64');
    if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw unprocessable('NOT_A_PDF', 'content is not a PDF');
    const key = `contracts/${id}.pdf`;
    await deps.storage.put(key, pdf);
    await withTx(SERVICE_CTX, (tx) => tx.query("UPDATE contract_proposals SET pdf_s3_key = $2, pdf_status = 'READY', pdf_next_attempt_at = NULL, updated_at = $3 WHERE proposal_id = $1", [id, key, clock.now()]));
    return { status: 'READY' };
  });

  /** A failed render never loses the proposal: it is retried with backoff, up to 5 times. */
  app.post('/internal/contracts/proposals/:id/pdf-failed', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ error: z.string().max(300) }).strict(), req.body);
    return withTx(SERVICE_CTX, async (tx) => {
      const p = await one<{ pdf_attempts: number; pdf_status: string }>(tx, 'SELECT pdf_attempts, pdf_status FROM contract_proposals WHERE proposal_id = $1 FOR UPDATE', [uuidParam(req, 'id')]);
      if (!p) throw notFound('proposal');
      if (p.pdf_status === 'READY') return { status: 'READY' };
      const attempts = Math.min(5, p.pdf_attempts + 1);
      const failed = attempts >= 5;
      const now = clock.now();
      await tx.query('UPDATE contract_proposals SET pdf_attempts = $2, pdf_status = $3, pdf_next_attempt_at = $4, updated_at = $5 WHERE proposal_id = $1', [
        uuidParam(req, 'id'), attempts, failed ? 'FAILED' : 'PENDING', failed ? null : new Date(now.getTime() + 30_000 * 2 ** (attempts - 1)), now,
      ]);
      await audit(tx, SERVICE_CTX, now, { action: 'PROPOSAL_PDF_RENDER_FAILED', entityType: 'proposal', entityId: uuidParam(req, 'id'), detail: { attempts, error: body.error } });
      return { status: failed ? 'FAILED' : 'PENDING', attempts };
    });
  });
}

/* ---------- Durable timers (driven by services/worker through /internal/tick) ---------- */

/** ProposalExpiry: PENDING proposals past expiry_at -> EXPIRED, next candidate. */
export async function tickProposalExpiry(deps: Deps): Promise<number> {
  return withTx(SERVICE_CTX, async (tx) => {
    const rows = await many<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.status = 'PENDING' AND p.expiry_at <= $1 ORDER BY p.expiry_at LIMIT 100 FOR UPDATE SKIP LOCKED`, [deps.clock.now()]);
    for (const p of rows) await closeProposal(deps, tx, SERVICE_CTX, p, 'EXPIRE', 'EXPIRED', { advance: true });
    return rows.length;
  });
}

/** Shop ACK timeout: CUSTOMER_CONFIRMED past the 15-minute deadline -> DECLINED, next candidate. */
export async function tickShopAckTimeout(deps: Deps): Promise<number> {
  return withTx(SERVICE_CTX, async (tx) => {
    const rows = await many<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.status = 'CUSTOMER_CONFIRMED' AND p.shop_ack_deadline <= $1 ORDER BY p.shop_ack_deadline LIMIT 100 FOR UPDATE SKIP LOCKED`, [deps.clock.now()]);
    for (const p of rows) await closeProposal(deps, tx, SERVICE_CTX, p, 'SHOP_TIMEOUT', 'SHOP_TIMEOUT', { advance: true });
    return rows.length;
  });
}

/** Asks the CGA to render PDFs whose earlier attempt failed. */
export async function tickPdfRetry(deps: Deps): Promise<number> {
  return withTx(SERVICE_CTX, async (tx) => {
    const now = deps.clock.now();
    const rows = await many<{ proposal_id: string; jsr_id: string }>(tx, "SELECT proposal_id, jsr_id FROM contract_proposals WHERE pdf_status = 'PENDING' AND pdf_attempts > 0 AND pdf_next_attempt_at <= $1 LIMIT 50 FOR UPDATE SKIP LOCKED", [now]);
    for (const p of rows) {
      await tx.query('UPDATE contract_proposals SET pdf_next_attempt_at = $2 WHERE proposal_id = $1', [p.proposal_id, new Date(now.getTime() + 10 * 60_000)]);
      await emit(tx, SERVICE_CTX, now, { topic: TOPICS.PROPOSAL_CREATED, type: 'PROPOSAL_PDF_RETRY', key: p.jsr_id, payload: { proposal_id: p.proposal_id, jsr_id: p.jsr_id } });
    }
    return rows.length;
  });
}
