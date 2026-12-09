import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, many, one, withTx } from '../lib/db.js';
import { conflict, notFound } from '../lib/errors.js';
import { audit, emit, notifyParty, openOpsItem } from '../lib/events.js';
import { pageOf } from '../lib/util.js';
import { loadProjections } from './sas.js';
import { openTalks } from './talks.js';
import { JSR_COLS, NON_EXCLUDING_REASONS, type JsrRow } from './shared.js';

/* ------------------------------------------------------------------------------------------
 * Persistence for the Matching & Allocation Engine. The MAE itself (services/matching) is a
 * stateless scorer with no database access: it reads its inputs here and posts its result here.
 * Every run is an immutable attempt row; job_scope_records.current_mae_result_id points at the
 * current one (documented change from the source's UNIQUE(jsr_id)).
 * ---------------------------------------------------------------------------------------- */

const MATCHABLE = ['QUEUED_FOR_MATCHING', 'MATCHING', 'MATCHING_TIMEOUT'];

const candidateSchema = z
  .object({
    shopId: z.string().uuid(),
    rank: z.number().int().min(1).max(3),
    compositeScore: z.number().min(0).max(1),
    priceScore: z.number().min(0).max(1),
    performanceScore: z.number().min(0).max(1),
    availabilityScore: z.number().min(0).max(1),
    distanceScore: z.number().min(0).max(1),
    rawPriceCents: z.number().int().positive(),
    distanceM: z.number().int().min(0),
    slot: z.object({ start: z.string().datetime(), end: z.string().datetime(), proximityScore: z.number() }),
    /** immutable snapshot of every shop input the score was computed from */
    scoringInputs: z.record(z.unknown()),
  })
  .passthrough();

const resultSchema = z
  .object({
    jsr_version: z.number().int().positive(),
    duration_ms: z.number().int().min(0),
    data_source: z.enum(['redis', 'postgres']),
    result: z
      .object({
        shopsInPool: z.number().int().min(0),
        shopsFiltered: z.number().int().min(0),
        noMatch: z.boolean(),
        constraintAnalysis: z.record(z.unknown()),
        scoringWeights: z.object({ price: z.number(), performance: z.number(), availability: z.number(), distance: z.number() }),
        tieThreshold: z.number(),
        candidates: z.array(candidateSchema).max(3),
        ties: z.array(z.unknown()),
      })
      .passthrough(),
    excluded_shop_ids: z.array(z.string().uuid()).default([]),
  })
  .strict();

export function registerMatchingRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;

  app.get('/internal/matching/:jsr_id/inputs', { preHandler: requireService }, async (req) => {
    const jsrId = uuidParam(req, 'jsr_id');
    const now = clock.now();
    const base = await withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [jsrId]);
      if (!j) throw notFound('jsr');
      if (!MATCHABLE.includes(j.pipeline_stage) || !j.category || !j.sub_type || !j.complexity_estimate) throw conflict('NOT_MATCHABLE', `request is ${j.pipeline_stage}`);
      await tx.query("UPDATE job_scope_records SET pipeline_stage = 'MATCHING', updated_at = $2 WHERE jsr_id = $1", [jsrId, now]);
      // Hard filter 4 uses PostGIS: geodesic distance from each shop base to the job location.
      const geo = await many<{ shop_id: string; distance_m: number; created_at: Date }>(
        tx,
        `SELECT a.shop_id, ST_Distance(a.base_location, j.location)::float8 AS distance_m, s.created_at
         FROM shop_agents a JOIN shops s USING (shop_id), job_scope_records j WHERE j.jsr_id = $1 AND s.deleted_at IS NULL`,
        [jsrId],
      );
      const reservations = await many<{ shop_id: string; s: Date; e: Date }>(tx, "SELECT shop_id, lower(slot) AS s, upper(slot) AS e FROM reservations WHERE status = 'ACTIVE' AND upper(slot) > $1", [now]);
      // Shops already attempted for this request are not offered again (payment-side failures excepted).
      const excluded = await many<{ shop_id: string }>(
        tx,
        `SELECT DISTINCT shop_id FROM contract_proposals WHERE jsr_id = $1 AND status IN ('DECLINED','EXPIRED') AND NOT (coalesce(status_reason,'') = ANY($2))
         UNION SELECT shop_id FROM jobs WHERE jsr_id = $1 AND status = 'NO_SHOW'`,
        [jsrId, NON_EXCLUDING_REASONS],
      );
      return { j, geo, reservations, excluded: excluded.map((e) => e.shop_id) };
    });
    // Shop Agent data: Redis hot cache (30s TTL) first, PostgreSQL for misses.
    const { agents, source } = await loadProjections(deps, base.geo.map((g) => g.shop_id));
    const { j } = base;
    return {
      now,
      data_source: source,
      timeout_ms: config.mae.timeoutMs,
      min_lead_minutes: config.mae.minLeadMinutes,
      weights: config.mae.weights,
      tie_threshold: config.mae.tieThreshold,
      jsr: {
        jsr_id: j.jsr_id,
        version: j.version,
        category: j.category,
        sub_type: j.sub_type,
        urgency_tier: j.urgency_tier,
        complexity: j.complexity_estimate,
        estimated_value_cents: j.estimated_value_cents,
        availability_window: j.window_start && j.window_end ? { start: j.window_start, end: j.window_end } : null,
        preferences: { minPerformanceScore: j.match_preferences.min_performance_score, minJobsCompleted: j.match_preferences.min_jobs_completed },
      },
      excluded_shop_ids: base.excluded,
      pool: base.geo
        .filter((g) => agents.has(g.shop_id))
        .map((g) => ({
          ...agents.get(g.shop_id)!,
          distanceM: g.distance_m,
          createdAt: g.created_at,
          reservations: base.reservations.filter((r) => r.shop_id === g.shop_id).map((r) => ({ start: r.s, end: r.e })),
        })),
    };
  });

  app.post('/internal/matching/:jsr_id/result', { preHandler: requireService }, async (req, reply) => {
    const jsrId = uuidParam(req, 'jsr_id');
    const body = parse(resultSchema, req.body);
    const r = body.result;
    const out = await withTx(SERVICE_CTX, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [jsrId]);
      if (!j) throw notFound('jsr');
      if (j.pipeline_stage !== 'MATCHING' || j.version !== body.jsr_version) throw conflict('STALE_RESULT', 'the request changed while matching was running');
      const now = clock.now();
      const attempt = (await one<{ n: number }>(tx, 'SELECT coalesce(max(attempt_no), 0)::int + 1 AS n FROM mae_results WHERE jsr_id = $1', [jsrId]))!.n;
      const mae = (await one<{ mae_result_id: string }>(
        tx,
        `INSERT INTO mae_results (jsr_id, jsr_version, attempt_no, ran_at, shops_in_pool, shops_filtered, no_match, constraint_analysis, scoring_weights,
           tie_threshold, ties, data_source, duration_ms, excluded_shop_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING mae_result_id`,
        [jsrId, j.version, attempt, now, r.shopsInPool, r.shopsFiltered, r.noMatch, JSON.stringify(r.constraintAnalysis), JSON.stringify(r.scoringWeights),
          r.tieThreshold, JSON.stringify(r.ties), body.data_source, body.duration_ms, body.excluded_shop_ids],
      ))!;
      for (const c of r.candidates) {
        await tx.query(
          `INSERT INTO mae_result_candidates (mae_result_id, shop_id, rank, composite_score, price_score, performance_score, availability_score, distance_score,
             raw_price_cents, distance_m, available_slot, scoring_inputs)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, tstzrange($11::timestamptz, $12::timestamptz, '[)'), $13)`,
          [mae.mae_result_id, c.shopId, c.rank, c.compositeScore, c.priceScore, c.performanceScore, c.availabilityScore, c.distanceScore, c.rawPriceCents, c.distanceM, c.slot.start, c.slot.end, JSON.stringify(c.scoringInputs)],
        );
      }
      if (r.ties.length) await audit(tx, SERVICE_CTX, now, { action: 'MAE_TIE_BROKEN', entityType: 'mae_result', entityId: mae.mae_result_id, detail: { ties: r.ties } });

      if (r.noMatch || r.candidates.length === 0) {
        const priorProposals = (await one<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1', [jsrId]))!.n;
        const stage = priorProposals > 0 ? 'CANDIDATES_EXHAUSTED' : 'NO_MATCH';
        const relaxable = (r.constraintAnalysis as { relaxableOptions?: string[] }).relaxableOptions ?? [];
        await tx.query(
          "UPDATE job_scope_records SET status = 'PENDING', pipeline_stage = $2, pipeline_detail = $3, current_mae_result_id = $4, matching_attempts = 0, next_matching_at = NULL, updated_at = $5 WHERE jsr_id = $1",
          [jsrId, stage, JSON.stringify({ relaxable_options: relaxable }), mae.mae_result_id, now],
        );
        await tx.query('INSERT INTO supply_gaps (jsr_id, mae_result_id, zip, category, sub_type, urgency_tier, constraint_analysis, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [jsrId, mae.mae_result_id, j.location_zip, j.category, j.sub_type, j.urgency_tier, JSON.stringify(r.constraintAnalysis), now]);
        await openOpsItem(tx, now, { type: 'NO_MATCH', subjectType: 'jsr', subjectId: jsrId, payload: { zip: j.location_zip, category: j.category, sub_type: j.sub_type, constraint_analysis: r.constraintAnalysis } });
        await emit(tx, SERVICE_CTX, now, { topic: TOPICS.INTENT_NO_MATCH, type: 'JSR_NO_MATCH', key: jsrId, payload: { jsr_id: jsrId, mae_result_id: mae.mae_result_id, zip: j.location_zip, category: j.category, constraint_analysis: r.constraintAnalysis } });
        await notifyParty(tx, now, { customerId: j.customer_id }, {
          kind: 'NO_MATCH',
          title: 'No shop is available right now',
          body: relaxable.length ? `You can relax your ${relaxable.map((o) => (o === 'BUDGET' ? 'budget' : o === 'PREFERENCES' ? 'rating and experience requirements' : 'time window')).join(' or ')} and try again.` : 'You can revise your request and try again.',
          entityType: 'jsr',
          entityId: jsrId,
          dedupeKey: `no-match:${mae.mae_result_id}`,
        });
        return { mae_result_id: mae.mae_result_id, stage };
      }

      await tx.query(
        "UPDATE job_scope_records SET status = 'MATCHED', pipeline_stage = 'AWAITING_PRICING', pipeline_detail = '{}', current_mae_result_id = $2, matching_attempts = 0, next_matching_at = NULL, updated_at = $3 WHERE jsr_id = $1",
        [jsrId, mae.mae_result_id, now],
      );
      // the customer's agent will talk with the agents of these (at most three) shops; see modules/talks.ts
      await openTalks(deps, tx, now, mae.mae_result_id);
      await emit(tx, SERVICE_CTX, now, { topic: TOPICS.MAE_RESULT_READY, type: 'MAE_RESULT_READY', key: jsrId, payload: { jsr_id: jsrId, mae_result_id: mae.mae_result_id, candidates: r.candidates.length } });
      return { mae_result_id: mae.mae_result_id, stage: 'AWAITING_PRICING' };
    });
    return reply.code(201).send(out);
  });

  /** MAE exceeded its 2s budget or failed: retry after 30s, at most 3 times, then Operations. */
  app.post('/internal/matching/:jsr_id/timeout', { preHandler: requireService }, async (req) => {
    const body = parse(z.object({ reason: z.enum(['TIMEOUT', 'ERROR']), duration_ms: z.number().int().min(0), detail: z.string().max(300).optional() }).strict(), req.body);
    return withTx(SERVICE_CTX, (tx) => recordMatchingTimeout(deps, tx, uuidParam(req, 'jsr_id'), body.reason, body.duration_ms));
  });

  /* ----- Operations: supply gaps ----- */

  app.get('/v1/ops/supply-gaps', { preHandler: requireRole('ops') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    const q = parse(z.object({ zip: z.string().max(10).optional(), category: z.string().max(20).optional(), from: z.string().datetime({ offset: true }).optional() }).passthrough(), req.query ?? {});
    return withTx(ctxOf(req), async (tx) => {
      const where = '($1::text IS NULL OR zip = $1) AND ($2::text IS NULL OR category = $2) AND ($3::timestamptz IS NULL OR created_at >= $3)';
      const args = [q.zip ?? null, q.category ?? null, q.from ?? null];
      const items = await many(tx, `SELECT gap_id, jsr_id, mae_result_id, zip, category, sub_type, urgency_tier, constraint_analysis, created_at FROM supply_gaps WHERE ${where} ORDER BY created_at DESC LIMIT $4 OFFSET $5`, [...args, limit, offset]);
      const total = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM supply_gaps WHERE ${where}`, args))!.n;
      const summary = await many(tx, `SELECT zip, category, count(*)::int AS gaps FROM supply_gaps WHERE ${where} GROUP BY zip, category ORDER BY gaps DESC LIMIT 20`, args);
      return { items, summary, page, limit, total };
    });
  });
}

async function recordMatchingTimeout(deps: Deps, tx: Parameters<Parameters<typeof withTx>[1]>[0], jsrId: string, reason: string, durationMs: number) {
  const { clock, config } = deps;
  const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [jsrId]);
  if (!j) throw notFound('jsr');
  if (j.pipeline_stage !== 'MATCHING') throw conflict('NOT_MATCHING', `request is ${j.pipeline_stage}`);
  const now = clock.now();
  const attempts = j.matching_attempts + 1;
  const exhausted = attempts >= config.mae.maxAttempts;
  await tx.query("UPDATE job_scope_records SET pipeline_stage = 'MATCHING_TIMEOUT', matching_attempts = $2, next_matching_at = $3, pipeline_detail = $4, updated_at = $5 WHERE jsr_id = $1", [
    jsrId,
    attempts,
    exhausted ? null : new Date(now.getTime() + config.mae.retryDelaySeconds * 1000),
    JSON.stringify({ reason, attempts, max_attempts: config.mae.maxAttempts, exhausted }),
    now,
  ]);
  await audit(tx, SERVICE_CTX, now, { action: 'MATCHING_TIMEOUT', entityType: 'jsr', entityId: jsrId, detail: { reason, duration_ms: durationMs, attempts } });
  if (exhausted) await openOpsItem(tx, now, { type: 'MATCHING_FAILED', subjectType: 'jsr', subjectId: jsrId, priority: 1, payload: { reason, attempts } });
  return { attempts, exhausted };
}

/** Re-queues timed-out requests whose 30s delay has passed, and rescues runs that never reported back. */
export async function tickMatchingRetry(deps: Deps): Promise<number> {
  const { clock } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const now = clock.now();
    const stuck = await many<{ jsr_id: string }>(tx, "SELECT jsr_id FROM job_scope_records WHERE pipeline_stage = 'MATCHING' AND updated_at <= $1 FOR UPDATE SKIP LOCKED", [new Date(now.getTime() - 60_000)]);
    for (const s of stuck) await recordMatchingTimeout(deps, tx, s.jsr_id, 'ERROR', 60_000);
    const due = await many<{ jsr_id: string }>(tx, "SELECT jsr_id FROM job_scope_records WHERE pipeline_stage = 'MATCHING_TIMEOUT' AND next_matching_at <= $1 FOR UPDATE SKIP LOCKED", [now]);
    for (const d of due) {
      await tx.query("UPDATE job_scope_records SET pipeline_stage = 'QUEUED_FOR_MATCHING', next_matching_at = NULL, updated_at = $2 WHERE jsr_id = $1", [d.jsr_id, now]);
      await emit(tx, SERVICE_CTX, now, { topic: TOPICS.INTENT_REMATCH_REQUESTED, type: 'JSR_REMATCH_REQUESTED', key: d.jsr_id, payload: { jsr_id: d.jsr_id, reason: 'TIMEOUT_RETRY' } });
    }
    return stuck.length + due.length;
  });
}
