import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import { NEUTRAL_MULTIPLIER, formatMultiplier, isMultiplierAllowed } from '@fixerity/domain';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, many, one, withTx, type Ctx, type Tx } from '../lib/db.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit, emit, openOpsItem } from '../lib/events.js';

/* ------------------------------------------------------------------------------------------
 * Pricing decisions (source 2.4). The Yield Intelligence Agent only RECOMMENDS a multiplier.
 * Advisory mode (the default): an Operations staff member approves it, overrides it within bounds,
 * or applies no adjustment (1.000). Automatic mode (YIA_ADVISORY_MODE=false) applies the in-band
 * recommendation as computed. Nothing is adjusted silently; every decision carries its signals, a human one the
 * staff id. If the YIA is unavailable the audited fallback is 1.000.
 * ---------------------------------------------------------------------------------------- */

const yiaCfg = (deps: Deps) => ({
  minMultiplier: deps.config.yia.minMultiplier,
  maxMultiplier: deps.config.yia.maxMultiplier,
  demandThresholdLow: deps.config.yia.demandThresholdLow,
  demandThresholdHigh: deps.config.yia.demandThresholdHigh,
});

/**
 * Automatic mode (YIA_ADVISORY_MODE=false): every pending recommendation of a matching result is applied as
 * computed. The recommendation was already checked against the allowed band when it was stored, the decision
 * is recorded as AUTO_APPLIED (no staff id) and audited with its signals, and the request goes on to its
 * proposal exactly as it does after an Operations approval. Only rows still PENDING are touched, so running
 * it twice, or beside an Operations decision, changes nothing more. Returns how many were applied.
 */
async function applyRecommendations(deps: Deps, tx: Tx, maeResultId: string, jsrId: string, reason: string): Promise<number> {
  const now = deps.clock.now();
  const applied = await many<{ pricing_id: string; multiplier: string; signals: unknown }>(
    tx,
    `UPDATE pricing_decisions SET status = 'DECIDED', decision = 'AUTO_APPLIED', approved_multiplier = recommended_multiplier, decided_at = $2
     WHERE mae_result_id = $1 AND status = 'PENDING' RETURNING pricing_id, approved_multiplier::text AS multiplier, signals`,
    [maeResultId, now],
  );
  for (const d of applied) {
    await audit(tx, SERVICE_CTX, now, { action: 'YIA_AUTO_APPLIED', entityType: 'pricing', entityId: d.pricing_id, detail: { decision: 'AUTO_APPLIED', approved: d.multiplier, signals: d.signals, reason } });
  }
  if (applied.length > 0) await finishIfDecided(deps, tx, SERVICE_CTX, maeResultId, jsrId);
  return applied.length;
}

/**
 * All candidates priced, and the agents' conversations about them over -> hand over to the Contract Generation
 * Agent. Called when a price is decided and when a conversation ends (modules/talks.ts). The request row is
 * locked first, so the two cannot each conclude that the other is still outstanding, and the hand-over is
 * made once, for the request's current result only.
 */
export async function finishIfDecided(deps: Deps, tx: Tx, ctx: Ctx, maeResultId: string, jsrId: string): Promise<boolean> {
  const j = await one<{ pipeline_stage: string; current_mae_result_id: string | null }>(tx, 'SELECT pipeline_stage, current_mae_result_id FROM job_scope_records WHERE jsr_id = $1 FOR UPDATE', [jsrId]);
  if (!j || j.current_mae_result_id !== maeResultId || j.pipeline_stage !== 'AWAITING_PRICING') return false;
  const d = (await one<{ total: number; pending: number }>(tx, "SELECT count(*)::int AS total, (count(*) FILTER (WHERE status = 'PENDING'))::int AS pending FROM pricing_decisions WHERE mae_result_id = $1", [maeResultId]))!;
  if (d.total === 0 || d.pending > 0) return false;
  const talking = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM agent_talks WHERE mae_result_id = $1 AND status = 'OPEN'", [maeResultId]))!.n;
  if (talking > 0) return false;
  const now = deps.clock.now();
  await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = 'PRICING_DECIDED' WHERE type = 'PRICING_APPROVAL' AND subject_id = $1 AND status = 'OPEN'", [maeResultId, now, ctx.identityId]);
  await emit(tx, ctx, now, { topic: TOPICS.YIA_PRICING_READY, type: 'YIA_PRICING_READY', key: jsrId, payload: { jsr_id: jsrId, mae_result_id: maeResultId } });
  return true;
}

export function registerPricingRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;

  const currentResult = async (tx: Tx, maeResultId: string, lock = false) => {
    const r = await one<{ mae_result_id: string; jsr_id: string; category: string; location_zip: string; pipeline_stage: string; current_mae_result_id: string | null }>(
      tx,
      `SELECT m.mae_result_id, m.jsr_id, j.category, j.location_zip, j.pipeline_stage, j.current_mae_result_id
       FROM mae_results m JOIN job_scope_records j USING (jsr_id) WHERE m.mae_result_id = $1 ${lock ? 'FOR UPDATE OF j' : ''}`,
      [maeResultId],
    );
    if (!r) throw notFound('matching result');
    if (r.current_mae_result_id !== maeResultId || r.pipeline_stage !== 'AWAITING_PRICING') throw conflict('STALE_RESULT', 'this matching result is no longer current');
    return r;
  };

  app.get('/internal/pricing/:mae_result_id/inputs', { preHandler: requireService }, async (req) =>
    withTx(SERVICE_CTX, async (tx) => {
      const r = await currentResult(tx, uuidParam(req, 'mae_result_id'));
      const now = clock.now();
      const candidates = await many(
        tx,
        `SELECT c.candidate_id, c.shop_id, c.rank, lower(c.available_slot) AS slot_start, a.current_utilization AS utilization
         FROM mae_result_candidates c JOIN shop_agents a USING (shop_id) WHERE c.mae_result_id = $1 ORDER BY c.rank`,
        [r.mae_result_id],
      );
      // Demand: requests for the same category in the same ZIP during the demand window (default 2h).
      const demand = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM job_scope_records WHERE location_zip = $1 AND category = $2 AND status <> 'CANCELLED' AND created_at > $3", [r.location_zip, r.category, new Date(now.getTime() - config.yia.demandWindowMinutes * 60_000)]))!.n;
      return { now, mae_result_id: r.mae_result_id, jsr_id: r.jsr_id, demand_count: demand, config: yiaCfg(deps), candidates };
    }),
  );

  app.post('/internal/pricing/:mae_result_id/recommendations', { preHandler: requireService }, async (req, reply) => {
    const body = parse(
      z.object({ items: z.array(z.object({ candidate_id: z.string().uuid(), multiplier: z.string().regex(/^[01]\.\d{3}$/), signals: z.record(z.unknown()) }).strict()).min(1).max(3) }).strict(),
      req.body,
    );
    const out = await withTx(SERVICE_CTX, async (tx) => {
      const r = await currentResult(tx, uuidParam(req, 'mae_result_id'), true);
      const now = clock.now();
      for (const it of body.items) {
        if (!isMultiplierAllowed(Number(it.multiplier), yiaCfg(deps))) throw unprocessable('MULTIPLIER_OUT_OF_RANGE', 'recommended multiplier is outside the allowed band');
        await tx.query(
          `INSERT INTO pricing_decisions (mae_result_id, candidate_id, shop_id, recommended_multiplier, signals, created_at)
           SELECT c.mae_result_id, c.candidate_id, c.shop_id, $3, $4, $5 FROM mae_result_candidates c WHERE c.candidate_id = $2 AND c.mae_result_id = $1
           ON CONFLICT (candidate_id) DO NOTHING`,
          [r.mae_result_id, it.candidate_id, it.multiplier, JSON.stringify(it.signals), now],
        );
      }
      // Automatic mode: applied at once, so the proposal follows without anyone having to act.
      if (!config.yia.advisoryMode) {
        await applyRecommendations(deps, tx, r.mae_result_id, r.jsr_id, 'AUTOMATIC_MODE');
        return { status: 'APPLIED' };
      }
      // Advisory mode: surfaced to Operations; never applied automatically.
      await openOpsItem(tx, now, { type: 'PRICING_APPROVAL', subjectType: 'mae_result', subjectId: r.mae_result_id, priority: 2, slaMinutes: 15, payload: { jsr_id: r.jsr_id } });
      return { status: 'AWAITING_OPS_DECISION' };
    });
    return reply.code(201).send(out);
  });

  /* ----- Operations ----- */

  app.get('/v1/ops/pricing', { preHandler: requireRole('ops') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const rows = await many<any>(
        tx,
        `SELECT d.pricing_id, d.mae_result_id, d.candidate_id, d.shop_id, s.business_name, c.rank, c.raw_price_cents, c.composite_score,
                lower(c.available_slot) AS slot_start, d.recommended_multiplier::text AS recommended_multiplier, d.signals, d.yia_available, d.status, d.decision,
                d.approved_multiplier::text AS approved_multiplier, d.created_at, m.jsr_id, j.category, j.sub_type, j.location_zip, j.urgency_tier
         FROM pricing_decisions d JOIN mae_result_candidates c USING (candidate_id) JOIN shops s ON s.shop_id = d.shop_id
         JOIN mae_results m ON m.mae_result_id = d.mae_result_id JOIN job_scope_records j ON j.jsr_id = m.jsr_id
         WHERE j.current_mae_result_id = d.mae_result_id AND j.pipeline_stage = 'AWAITING_PRICING'
           AND EXISTS (SELECT 1 FROM pricing_decisions x WHERE x.mae_result_id = d.mae_result_id AND x.status = 'PENDING')
         ORDER BY d.created_at, c.rank`,
      );
      const groups = new Map<string, any>();
      for (const r of rows) {
        const g = groups.get(r.mae_result_id) ?? { mae_result_id: r.mae_result_id, jsr_id: r.jsr_id, category: r.category, sub_type: r.sub_type, zip: r.location_zip, urgency_tier: r.urgency_tier, created_at: r.created_at, candidates: [] };
        g.candidates.push({ pricing_id: r.pricing_id, candidate_id: r.candidate_id, shop_id: r.shop_id, business_name: r.business_name, rank: r.rank, raw_price_cents: r.raw_price_cents, composite_score: r.composite_score, slot_start: r.slot_start, recommended_multiplier: r.recommended_multiplier, signals: r.signals, status: r.status, decision: r.decision, approved_multiplier: r.approved_multiplier });
        groups.set(r.mae_result_id, g);
      }
      return { advisory_mode: config.yia.advisoryMode, bounds: { min: config.yia.minMultiplier, max: config.yia.maxMultiplier }, items: [...groups.values()] };
    }),
  );

  /**
   * POST /v1/ops/yia/:result_id/approve (source 4.4). Body:
   *   {}                              approve the recommendation as computed
   *   { multiplier }                  override within the allowed band
   *   { action: 'NO_ADJUSTMENT' }     apply 1.000
   * Optional candidate_id limits the decision to one candidate; otherwise all pending ones.
   */
  app.post('/v1/ops/yia/:result_id/approve', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ multiplier: z.number().optional(), action: z.enum(['APPROVE', 'OVERRIDE', 'NO_ADJUSTMENT']).optional(), candidate_id: z.string().uuid().optional() }).strict(), req.body ?? {});
    const action = body.action ?? (body.multiplier !== undefined ? 'OVERRIDE' : 'APPROVE');
    if (action === 'OVERRIDE') {
      if (body.multiplier === undefined) throw unprocessable('MULTIPLIER_REQUIRED', 'an override needs a multiplier');
      if (!isMultiplierAllowed(body.multiplier, yiaCfg(deps)) || Math.abs(body.multiplier * 1000 - Math.round(body.multiplier * 1000)) > 1e-6) {
        throw unprocessable('MULTIPLIER_OUT_OF_RANGE', `multiplier must be between ${config.yia.minMultiplier} and ${config.yia.maxMultiplier} with at most 3 decimals`);
      }
    } else if (body.multiplier !== undefined) {
      throw unprocessable('MULTIPLIER_NOT_ALLOWED', `a multiplier cannot be sent with action ${action}`);
    }
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const r = await currentResult(tx, uuidParam(req, 'result_id'), true);
      const pending = await many<{ pricing_id: string; recommended_multiplier: string; signals: unknown }>(
        tx,
        "SELECT pricing_id, recommended_multiplier::text AS recommended_multiplier, signals FROM pricing_decisions WHERE mae_result_id = $1 AND status = 'PENDING' AND ($2::uuid IS NULL OR candidate_id = $2) FOR UPDATE",
        [r.mae_result_id, body.candidate_id ?? null],
      );
      const now = clock.now();
      for (const d of pending) {
        const approved = action === 'APPROVE' ? d.recommended_multiplier : action === 'OVERRIDE' ? formatMultiplier(body.multiplier!) : NEUTRAL_MULTIPLIER;
        const decision = action === 'APPROVE' ? 'APPROVED' : action === 'OVERRIDE' ? 'OVERRIDDEN' : 'NO_ADJUSTMENT';
        await tx.query("UPDATE pricing_decisions SET status = 'DECIDED', decision = $2, approved_multiplier = $3, decided_by = $4, decided_at = $5 WHERE pricing_id = $1", [d.pricing_id, decision, approved, ctx.identityId, now]);
        await audit(tx, ctx, now, { action: 'PRICING_DECIDED', entityType: 'pricing', entityId: d.pricing_id, detail: { decision, recommended: d.recommended_multiplier, approved, signals: d.signals } });
      }
      const ready = await finishIfDecided(deps, tx, ctx, r.mae_result_id, r.jsr_id);
      return { mae_result_id: r.mae_result_id, decided: pending.length, pricing_ready: ready };
    });
  });
}

/**
 * Automatic mode only: requests still waiting for a pricing decision (for example ones that were waiting for
 * Operations when the mode was switched) get their stored recommendation applied. A request is locked while it
 * is handled and only PENDING decisions change, so nothing is priced twice and nothing already decided, booked
 * or superseded is touched. In advisory mode this does nothing.
 */
export async function tickPricingAuto(deps: Deps): Promise<number> {
  if (deps.config.yia.advisoryMode) return 0;
  return withTx(SERVICE_CTX, async (tx) => {
    const rows = await many<{ mae_result_id: string; jsr_id: string }>(
      tx,
      `SELECT m.mae_result_id, m.jsr_id FROM job_scope_records j JOIN mae_results m ON m.mae_result_id = j.current_mae_result_id
       WHERE j.pipeline_stage = 'AWAITING_PRICING' AND NOT m.no_match
         AND EXISTS (SELECT 1 FROM pricing_decisions d WHERE d.mae_result_id = m.mae_result_id AND d.status = 'PENDING')
       FOR UPDATE OF j SKIP LOCKED`,
    );
    let n = 0;
    for (const r of rows) if ((await applyRecommendations(deps, tx, r.mae_result_id, r.jsr_id, 'RECOVERED_WAITING_REQUEST')) > 0) n++;
    return n;
  });
}

/** YIA unavailable: after 60s without a recommendation, use 1.000 and audit the fallback. */
export async function tickPricingFallback(deps: Deps): Promise<number> {
  const { clock } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const now = clock.now();
    const rows = await many<{ mae_result_id: string; jsr_id: string }>(
      tx,
      `SELECT m.mae_result_id, m.jsr_id FROM job_scope_records j JOIN mae_results m ON m.mae_result_id = j.current_mae_result_id
       WHERE j.pipeline_stage = 'AWAITING_PRICING' AND m.ran_at <= $1 AND NOT m.no_match
         AND NOT EXISTS (SELECT 1 FROM pricing_decisions d WHERE d.mae_result_id = m.mae_result_id)
       FOR UPDATE OF j SKIP LOCKED`,
      [new Date(now.getTime() - 60_000)],
    );
    for (const r of rows) {
      await tx.query(
        `INSERT INTO pricing_decisions (mae_result_id, candidate_id, shop_id, recommended_multiplier, signals, yia_available, status, decision, approved_multiplier, decided_at, created_at)
         SELECT c.mae_result_id, c.candidate_id, c.shop_id, 1.000, '{}', false, 'DECIDED', 'FALLBACK', 1.000, $2, $2 FROM mae_result_candidates c WHERE c.mae_result_id = $1
         ON CONFLICT (candidate_id) DO NOTHING`,
        [r.mae_result_id, now],
      );
      await audit(tx, SERVICE_CTX, now, { action: 'YIA_FALLBACK_APPLIED', entityType: 'mae_result', entityId: r.mae_result_id, detail: { multiplier: NEUTRAL_MULTIPLIER, reason: 'YIA_UNAVAILABLE' } });
      await finishIfDecided(deps, tx, SERVICE_CTX, r.mae_result_id, r.jsr_id);
    }
    return rows.length;
  });
}
