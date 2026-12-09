import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import {
  CA_MAX_ATTACHMENTS,
  CA_MAX_CONCURRENT_INTENTS,
  CATEGORIES,
  NEEDS_REVIEW_DELAY_MINUTES,
  URGENCY_TIERS,
  estimateScope,
  findQuestion,
  findSubType,
  inferUrgency,
  nextIntakeStep,
  normalizeDescription,
  safetyGuidance,
  sanitizeClassification,
  toNarrative,
  type ClassificationResult,
  type ClassifierInput,
} from '@fixerity/domain';
import { ctxOf, parse, requireRole, uuidParam, type Deps } from '../app.js';
import { elevate, many, one, tstzrange, withTx, type Ctx, type Tx } from '../lib/db.js';
import { GeocodeError, type GeocodeResult } from '../lib/geocoder.js';
import { badRequest, conflict, forbidden, notFound, rateLimited, unprocessable } from '../lib/errors.js';
import { audit, emit, notifyParty, openOpsItem } from '../lib/events.js';
import { MAX_UPLOAD_BYTES, UPLOAD_MIME_TYPES, contentMatchesMime, extensionFor, pageOf } from '../lib/util.js';
import { closeProposal } from './proposals.js';
import { JSR_COLS, P_COLS, STAGE_MESSAGES, type JsrRow, type ProposalRow } from './shared.js';
import { talksForResult } from './talks.js';

/* ------------------------------------------------------------------------------------------
 * Customer Agent intake (source 2.1): the only place a Job Scope Record is produced or released.
 * Classification itself is done by the Classifier adapter (OpenAI, or the local keyword
 * classifier); everything it returns is forced onto the controlled vocabulary before use.
 * ---------------------------------------------------------------------------------------- */

const jsrView = (j: JsrRow) => ({
  jsr_id: j.jsr_id,
  status: j.status,
  version: j.version,
  pipeline: { stage: j.pipeline_stage, detail: j.pipeline_detail, message: STAGE_MESSAGES[j.pipeline_stage] ?? j.pipeline_stage, matching_attempts: j.matching_attempts },
  classification: {
    category: j.category,
    sub_type: j.sub_type,
    sub_type_label: j.category && j.sub_type ? (findSubType(j.category, j.sub_type)?.label ?? null) : null,
    urgency_tier: j.urgency_tier,
    urgency_source: j.urgency_source,
    confidence: j.classification_confidence,
    complexity: j.complexity_estimate,
    scope_narrative: j.scope_narrative,
    estimated_value_cents: j.estimated_value_cents,
    /** which classifier produced this; the local keyword classifier is not a trained model */
    classifier_source: j.classifier_source,
  },
  location: { address: j.location_address, zip: j.location_zip, lat: j.lat, lng: j.lng },
  availability_window: j.window_start && j.window_end ? { start: j.window_start, end: j.window_end } : null,
  budget_ceiling_cents: j.budget_ceiling_cents,
  match_preferences: j.match_preferences,
  scope_exceeds_ceiling: j.scope_exceeds_ceiling,
  media_count: j.media_s3_keys.length,
  safety_notice: j.safety_notice,
  created_at: j.created_at,
  updated_at: j.updated_at,
});

/** Hard requirements a customer gave their agent; applied by the matching engine. */
const preferencesSchema = z.object({ min_performance_score: z.number().min(0).max(10).optional(), min_jobs_completed: z.number().int().min(0).max(1000).optional(), notes: z.array(z.string().max(200)).max(6).optional() }).strict();

const windowSchema = z.object({ start: z.string().datetime({ offset: true }), end: z.string().datetime({ offset: true }) }).strict();

export function registerIntakeRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock, config } = deps;

  const classify = async (input: ClassifierInput): Promise<ClassificationResult> => {
    try {
      return sanitizeClassification(await deps.classifier.classify(input));
    } catch {
      // Classifier failure never fabricates a scope: the request goes to clarification / Ops review.
      return { category: null, subType: null, confidence: 0, source: 'local-keyword' };
    }
  };

  /**
   * Applies one step of the clarification protocol to a JSR: release to matching, ask the next
   * question, or hand over to Operations (source 2.1.2).
   */
  const applyStep = async (tx: Tx, ctx: Ctx, jsr: { jsr_id: string; customer_id: string; version: number; urgency_tier: string; location_zip: string }, result: ClassificationResult, roundsAsked: number, askedIds: string[]) => {
    const now = clock.now();
    const step = nextIntakeStep(result, roundsAsked, askedIds, config.ca.confidenceThreshold, config.ca.maxClarifications);
    const scope = result.category && result.subType ? estimateScope(result.category, result.subType) : null;
    const set = async (status: string, stage: string, detail: Record<string, unknown>, rounds: number): Promise<void> => {
      await tx.query(
        `UPDATE job_scope_records SET category = $2, sub_type = $3, complexity_estimate = $4, estimated_value_cents = $5, classification_confidence = $6,
           scope_exceeds_ceiling = $7, classifier_source = $8, taxonomy_version = $9, status = $10, pipeline_stage = $11, pipeline_detail = $12,
           clarification_rounds = $13, updated_at = $14 WHERE jsr_id = $1`,
        [jsr.jsr_id, result.category, scope ? result.subType : null, scope?.complexity ?? null, scope?.estimatedValueCents ?? null, result.confidence,
          scope?.scopeExceedsCeiling ?? false, result.source, scope?.taxonomyVersion ?? null, status, stage, JSON.stringify(detail), rounds, now],
      );
    };
    if (step.kind === 'RELEASE') {
      await set('PENDING', 'QUEUED_FOR_MATCHING', {}, roundsAsked);
      await emit(tx, ctx, now, { topic: TOPICS.INTENT_CREATED, type: 'JSR_CREATED', key: jsr.jsr_id, payload: { jsr_id: jsr.jsr_id, version: jsr.version, category: result.category, sub_type: result.subType, urgency_tier: jsr.urgency_tier, zip: jsr.location_zip } });
      await audit(tx, ctx, now, { action: 'JSR_RELEASED', entityType: 'jsr', entityId: jsr.jsr_id, detail: { category: result.category, sub_type: result.subType, confidence: result.confidence, classifier: result.source } });
    } else if (step.kind === 'ASK') {
      await set('PENDING', 'CLARIFYING', { question_id: step.question.id }, roundsAsked + 1);
      await tx.query(
        'INSERT INTO clarification_rounds (jsr_id, round_no, question_id, question_text, options, classification_before, asked_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [jsr.jsr_id, roundsAsked + 1, step.question.id, step.question.text, JSON.stringify(step.question.options.map((o) => ({ id: o.id, label: o.label }))), JSON.stringify(result), now],
      );
    } else {
      await set('NEEDS_REVIEW', 'NEEDS_REVIEW', { estimated_delay_minutes: NEEDS_REVIEW_DELAY_MINUTES }, roundsAsked);
      await elevate(tx);
      await openOpsItem(tx, now, { type: 'JSR_NEEDS_REVIEW', subjectType: 'jsr', subjectId: jsr.jsr_id, priority: 2, slaMinutes: NEEDS_REVIEW_DELAY_MINUTES, payload: { confidence: result.confidence, suggested_category: result.category } });
      await emit(tx, ctx, now, { topic: TOPICS.INTENT_REVIEW_NEEDED, type: 'JSR_NEEDS_REVIEW', key: jsr.jsr_id, payload: { jsr_id: jsr.jsr_id, confidence: result.confidence } });
      await audit(tx, ctx, now, { action: 'JSR_NEEDS_REVIEW', entityType: 'jsr', entityId: jsr.jsr_id, detail: { confidence: result.confidence } });
    }
    return step;
  };

  const openQuestion = async (tx: Tx, jsrId: string) => {
    const r = await one<{ round_no: number; question_id: string; question_text: string; options: { id: string; label: string }[] }>(
      tx,
      'SELECT round_no, question_id, question_text, options FROM clarification_rounds WHERE jsr_id = $1 AND answered_at IS NULL ORDER BY round_no DESC LIMIT 1',
      [jsrId],
    );
    return r ? { round: r.round_no, max_rounds: config.ca.maxClarifications, question_id: r.question_id, text: r.question_text, options: r.options } : null;
  };

  const loadOwn = async (tx: Tx, ctx: Ctx, id: string, lock = false): Promise<JsrRow> => {
    const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 AND j.customer_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [id, ctx.customerId]);
    if (!j) throw forbidden(); // not yours and does-not-exist are indistinguishable
    return j;
  };

  const intentResponse = async (tx: Tx, j: JsrRow) => ({ ...jsrView(j), clarification: j.pipeline_stage === 'CLARIFYING' ? await openQuestion(tx, j.jsr_id) : null });

  /* ----- Uploads: owned objects, presigned PUT, validated MIME + size, signed downloads ----- */

  app.post('/v1/uploads', { preHandler: requireRole('customer', 'shop') }, async (req, reply) => {
    const body = parse(z.object({ purpose: z.enum(['INTAKE_MEDIA', 'DISPUTE_EVIDENCE', 'SHOP_DOCUMENT']), mime_type: z.enum(UPLOAD_MIME_TYPES), size_bytes: z.number().int().positive().max(MAX_UPLOAD_BYTES) }).strict(), req.body);
    const ctx = ctxOf(req);
    if ((ctx.role === 'shop') !== (body.purpose === 'SHOP_DOCUMENT')) throw forbidden();
    const key = `${body.purpose.toLowerCase()}/${ctx.identityId}/${randomUUID()}.${extensionFor(body.mime_type)}`;
    const obj = await withTx(ctx, (tx) => one<{ object_id: string }>(tx, 'INSERT INTO media_objects (owner_identity_id, object_key, purpose, mime_type, size_bytes, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING object_id', [ctx.identityId, key, body.purpose, body.mime_type, body.size_bytes, clock.now()]));
    return reply.code(201).send({ object_id: obj!.object_id, upload: { method: 'PUT', url: deps.storage.signedUrl('put', key, 600, new Date()), headers: { 'content-type': body.mime_type }, expires_in: 600 } });
  });

  const storageQuery = z.object({ key: z.string().min(3).max(512), op: z.enum(['put', 'get']), exp: z.coerce.number().int(), sig: z.string().min(10).max(100) }).strict();

  // The signature IS the authorization here, exactly like an S3 pre-signed URL.
  app.put('/v1/storage/object', async (req, reply) => {
    const q = parse(storageQuery, req.query);
    if (q.op !== 'put' || !deps.storage.verify('put', q.key, q.exp, q.sig, new Date())) throw forbidden();
    const body = req.body;
    if (!Buffer.isBuffer(body)) throw badRequest('unsupported content type');
    const obj = await withTx({ role: 'service', identityId: null, customerId: null, shopId: null }, (tx) => one<{ object_id: string; mime_type: string; size_bytes: number; status: string }>(tx, 'SELECT object_id, mime_type, size_bytes, status FROM media_objects WHERE object_key = $1', [q.key]));
    if (!obj) throw forbidden();
    if (obj.status !== 'PENDING') throw conflict('ALREADY_UPLOADED', 'this object was already uploaded');
    const mime = String(req.headers['content-type'] ?? '').split(';')[0]!.trim();
    if (mime !== obj.mime_type || !contentMatchesMime(obj.mime_type, body)) throw unprocessable('INVALID_FILE', 'file content does not match the declared type');
    if (body.length === 0 || body.length > Math.min(MAX_UPLOAD_BYTES, obj.size_bytes)) throw unprocessable('INVALID_FILE', 'file size does not match the declared size');
    await deps.storage.put(q.key, body);
    await withTx({ role: 'service', identityId: null, customerId: null, shopId: null }, (tx) => tx.query("UPDATE media_objects SET status = 'UPLOADED', size_bytes = $2, uploaded_at = $3 WHERE object_id = $1", [obj.object_id, body.length, clock.now()]));
    return reply.code(200).send({ object_id: obj.object_id, status: 'UPLOADED' });
  });

  app.get('/v1/storage/object', async (req, reply) => {
    const q = parse(storageQuery, req.query);
    if (q.op !== 'get' || !deps.storage.verify('get', q.key, q.exp, q.sig, new Date())) throw forbidden();
    let body: Buffer;
    try {
      body = await deps.storage.get(q.key);
    } catch {
      throw notFound('object');
    }
    const mime = q.key.endsWith('.pdf') ? 'application/pdf' : q.key.endsWith('.png') ? 'image/png' : q.key.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return reply.header('content-type', mime).header('x-content-type-options', 'nosniff').header('content-disposition', 'inline').send(body);
  });

  /** Signed download link — the owner, or Operations. */
  app.get('/v1/uploads/:id/url', { preHandler: requireRole('customer', 'shop', 'ops') }, async (req) => {
    const ctx = ctxOf(req);
    const obj = await withTx(ctx, (tx) => one<{ object_key: string; owner_identity_id: string; status: string }>(tx, 'SELECT object_key, owner_identity_id, status FROM media_objects WHERE object_id = $1', [uuidParam(req, 'id')]));
    if (!obj || (ctx.role !== 'ops' && obj.owner_identity_id !== ctx.identityId)) throw forbidden();
    if (obj.status !== 'UPLOADED') throw conflict('NOT_UPLOADED', 'the file has not been uploaded yet');
    return { url: deps.storage.signedUrl('get', obj.object_key, 300, new Date()), expires_in: 300 };
  });

  /* ----- POST /v1/intents (source 2.1.3) ----- */

  app.post('/v1/intents', { preHandler: requireRole('customer') }, async (req, reply) => {
    const body = parse(
      z
        .object({
          customer_id: z.string().uuid().optional(),
          raw_description: z.string().min(1).max(4000),
          location: z.object({ address: z.string().trim().min(3).max(300), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional() }).strict(),
          availability_window: windowSchema.nullable().optional(),
          budget_ceiling_cents: z.number().int().positive().max(100_000_000).nullable().optional(),
          urgency_tier: z.enum(URGENCY_TIERS).nullable().optional(),
          media_attachments: z.array(z.string().uuid()).max(CA_MAX_ATTACHMENTS, `at most ${CA_MAX_ATTACHMENTS} attachments`).optional(),
          match_preferences: preferencesSchema.optional(),
        })
        .strict(),
      req.body,
    );
    const ctx = ctxOf(req);
    // The customer is always the caller; a different customer_id in the body is a cross-tenant attempt.
    if (body.customer_id && body.customer_id !== ctx.customerId) throw forbidden();

    let normalized: string;
    try {
      normalized = normalizeDescription(body.raw_description);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
    const now = clock.now();
    const win = body.availability_window ? { start: new Date(body.availability_window.start), end: new Date(body.availability_window.end) } : null;
    if (win && (win.end <= win.start || win.end <= now)) throw badRequest('availability_window must end after it starts and be in the future');

    const open = await withTx(ctx, (tx) => one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM job_scope_records WHERE customer_id = $1 AND pipeline_stage NOT IN ('ACTIVATED','CANCELLED')", [ctx.customerId]));
    if (open!.n >= CA_MAX_CONCURRENT_INTENTS) throw rateLimited(`you already have ${CA_MAX_CONCURRENT_INTENTS} open requests; cancel or finish one first`);

    // Geocode: one attempt plus two retries, then 422.
    let geo: GeocodeResult | null = null;
    for (let attempt = 1; attempt <= 3 && !geo; attempt++) {
      try {
        geo = await deps.geocoder.resolve(body.location, attempt);
      } catch (e) {
        if (!(e instanceof GeocodeError)) throw e;
      }
    }
    if (!geo) throw unprocessable('LOCATION_UNRESOLVABLE', 'we could not resolve that address inside the service area');

    const urgency = inferUrgency(normalized, body.urgency_tier ?? null);
    const result = await classify({ text: normalized, answers: [] });

    const created = await withTx(ctx, async (tx) => {
      await tx.query('SELECT 1 FROM customers WHERE customer_id = $1 FOR UPDATE', [ctx.customerId]); // serialize the limit check
      const n = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM job_scope_records WHERE customer_id = $1 AND pipeline_stage NOT IN ('ACTIVATED','CANCELLED')", [ctx.customerId]))!.n;
      if (n >= CA_MAX_CONCURRENT_INTENTS) throw rateLimited(`you already have ${CA_MAX_CONCURRENT_INTENTS} open requests; cancel or finish one first`);
      const keys: string[] = [];
      for (const objectId of body.media_attachments ?? []) {
        const m = await one<{ object_key: string; status: string }>(tx, "SELECT object_key, status FROM media_objects WHERE object_id = $1 AND owner_identity_id = $2 AND purpose = 'INTAKE_MEDIA'", [objectId, ctx.identityId]);
        if (!m) throw forbidden(); // someone else's object, or not an intake attachment
        if (m.status !== 'UPLOADED') throw badRequest('an attachment has not finished uploading');
        keys.push(m.object_key);
      }
      const j = (await one<{ jsr_id: string }>(
        tx,
        `INSERT INTO job_scope_records (customer_id, urgency_tier, location, location_zip, location_address, availability_window, budget_ceiling_cents,
           scope_narrative, classification_confidence, media_s3_keys, status, pipeline_stage, urgency_source, safety_notice, normalized_text, created_at, updated_at, match_preferences)
         VALUES ($1,$2, ST_SetSRID(ST_MakePoint($3,$4),4326)::geography, $5,$6,$7::tstzrange,$8,$9,$10,$11,'PENDING','CLARIFYING',$12,$13,$14,$15,$15,$16) RETURNING jsr_id`,
        [ctx.customerId, urgency.tier, geo.lng, geo.lat, geo.zip, geo.address, win ? tstzrange(win.start, win.end) : null, body.budget_ceiling_cents ?? null,
          toNarrative(normalized), result.confidence, keys, urgency.source, safetyGuidance(normalized), normalized, now, JSON.stringify(body.match_preferences ?? {})],
      ))!;
      await applyStep(tx, ctx, { jsr_id: j.jsr_id, customer_id: ctx.customerId!, version: 1, urgency_tier: urgency.tier, location_zip: geo.zip }, result, 0, []);
      return intentResponse(tx, (await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [j.jsr_id]))!);
    });
    return reply.code(201).send(created);
  });

  app.get('/v1/intents', { preHandler: requireRole('customer') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    return withTx(ctxOf(req), async (tx) => {
      const items = await many<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.customer_id = $1 ORDER BY j.created_at DESC LIMIT $2 OFFSET $3`, [ctxOf(req).customerId, limit, offset]);
      const total = (await one<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM job_scope_records WHERE customer_id = $1', [ctxOf(req).customerId]))!.n;
      return { items: items.map(jsrView), page, limit, total };
    });
  });

  /** Full request view: progress, open clarification, the ranked top three and proposal history. */
  app.get('/v1/intents/:jsr_id', { preHandler: requireRole('customer') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const j = await loadOwn(tx, ctxOf(req), uuidParam(req, 'jsr_id'));
      const proposals = await many<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.jsr_id = $1 ORDER BY p.created_at`, [j.jsr_id]);
      const job = await one(tx, 'SELECT job_id, status FROM jobs WHERE jsr_id = $1 ORDER BY created_at DESC LIMIT 1', [j.jsr_id]);
      const mae = j.current_mae_result_id
        ? await one<any>(tx, 'SELECT mae_result_id, attempt_no, ran_at, shops_in_pool, shops_filtered, no_match, constraint_analysis FROM mae_results WHERE mae_result_id = $1', [j.current_mae_result_id])
        : null;
      const candidates = mae
        ? await many<any>(
            tx,
            `SELECT c.rank, c.shop_id, s.business_name, c.composite_score, c.price_score, c.performance_score, c.availability_score, c.distance_score,
                    c.raw_price_cents, c.distance_m, lower(c.available_slot) AS slot_start, upper(c.available_slot) AS slot_end
             FROM mae_result_candidates c JOIN shops s USING (shop_id) WHERE c.mae_result_id = $1 ORDER BY c.rank`,
            [mae.mae_result_id],
          )
        : [];
      const live = proposals.find((p) => ['PENDING', 'CUSTOMER_CONFIRMED', 'SHOP_CONFIRMED'].includes(p.status));
      return {
        ...(await intentResponse(tx, j)),
        matching: mae
          ? {
              attempt_no: mae.attempt_no,
              ran_at: mae.ran_at,
              no_match: mae.no_match,
              eligible_shops: mae.shops_filtered,
              /** the customer may relax time or budget only — never credentials or safety filters */
              relaxable_options: mae.no_match ? (mae.constraint_analysis?.relaxableOptions ?? []) : [],
              candidates: [1, 2, 3].map((rank) => {
                const c = candidates.find((x) => x.rank === rank);
                return c
                  ? { rank, available: true, ...c, proposal_status: proposals.find((p) => p.mae_result_id === mae.mae_result_id && p.shop_id === c.shop_id)?.status ?? null }
                  : { rank, available: false };
              }),
            }
          : null,
        /** the customer's agent's conversations with the agents of the shops of the current matching result */
        talks: mae && !mae.no_match ? await talksForResult(tx, mae.mae_result_id) : [],
        current_proposal_id: live?.proposal_id ?? null,
        proposals: proposals.map((p) => ({ proposal_id: p.proposal_id, status: p.status, status_reason: p.status_reason, created_at: p.created_at, expiry_at: p.expiry_at, customer_price_cents: p.customer_price_cents })),
        job,
        can_cancel: !['AWAITING_SHOP', 'ACTIVATING', 'ACTIVATED', 'CANCELLED'].includes(j.pipeline_stage),
        can_retry: RETRYABLE.includes(j.pipeline_stage),
        can_edit: EDITABLE.includes(j.pipeline_stage),
        server_time: clock.now(),
      };
    }),
  );

  /* ----- Clarification (one question at a time, at most two rounds) ----- */

  app.post('/v1/intents/:jsr_id/clarifications', { preHandler: requireRole('customer') }, async (req) => {
    const id = uuidParam(req, 'jsr_id');
    const body = parse(z.object({ question_id: z.string().min(1).max(40), option_id: z.string().min(1).max(40) }).strict(), req.body);
    const ctx = ctxOf(req);
    const question = findQuestion(body.question_id);
    const option = question?.options.find((o) => o.id === body.option_id);
    if (!question || !option) throw badRequest('unknown question or option');

    // Read, classify outside the transaction (a model call), then write under a row lock.
    const before = await withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, id);
      const rounds = await many<{ round_no: number; question_id: string; option_id: string | null }>(tx, 'SELECT round_no, question_id, option_id FROM clarification_rounds WHERE jsr_id = $1 ORDER BY round_no', [id]);
      return { j, rounds };
    });
    const open = before.rounds.find((r) => r.option_id === null);
    if (before.j.pipeline_stage !== 'CLARIFYING' || !open || open.question_id !== body.question_id) throw conflict('NOT_AWAITING_ANSWER', 'this request is not waiting for that answer');

    const answers: ClassifierInput['answers'] = [];
    for (const r of before.rounds) {
      const q = findQuestion(r.question_id);
      const o = r.round_no === open.round_no ? option : q?.options.find((x) => x.id === r.option_id);
      if (q && o) answers.push({ question: q.text, answer: o.label, implies: o.implies });
    }
    const result = await classify({ text: before.j.normalized_text ?? before.j.scope_narrative, answers });

    return withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, id, true);
      const upd = await tx.query(
        'UPDATE clarification_rounds SET option_id = $3, answer_label = $4, classification_after = $5, answered_at = $6 WHERE jsr_id = $1 AND round_no = $2 AND answered_at IS NULL',
        [id, open.round_no, option.id, option.label, JSON.stringify(result), clock.now()],
      );
      if (j.pipeline_stage !== 'CLARIFYING' || upd.rowCount !== 1) throw conflict('NOT_AWAITING_ANSWER', 'this request is not waiting for that answer');
      await applyStep(tx, ctx, j, result, before.rounds.length, before.rounds.map((r) => r.question_id));
      return intentResponse(tx, (await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [id]))!);
    });
  });

  /* ----- Cancel / edit constraints / retry ----- */

  const invalidateLiveProposal = async (tx: Tx, ctx: Ctx, jsrId: string, reason: string): Promise<void> => {
    const live = await one<ProposalRow>(tx, `SELECT ${P_COLS} FROM contract_proposals p WHERE p.jsr_id = $1 AND p.status IN ('PENDING','CUSTOMER_CONFIRMED') FOR UPDATE`, [jsrId]);
    if (live) await closeProposal(deps, tx, ctx, live, 'INVALIDATED', reason, { advance: false });
  };
  const supersedeOpsItems = async (tx: Tx, j: JsrRow, action: string): Promise<void> => {
    await tx.query(
      "UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $3, resolution_action = $4 WHERE status = 'OPEN' AND (subject_id = $1 OR subject_id = $2) AND type IN ('JSR_NEEDS_REVIEW','PRICING_APPROVAL','NO_MATCH','MATCHING_FAILED')",
      [j.jsr_id, j.current_mae_result_id, clock.now(), action],
    );
  };

  app.delete('/v1/intents/:jsr_id', { preHandler: requireRole('customer') }, async (req, reply) => {
    const ctx = ctxOf(req);
    await withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, uuidParam(req, 'jsr_id'), true);
      if (j.pipeline_stage === 'CANCELLED') return;
      if (['AWAITING_SHOP', 'ACTIVATING', 'ACTIVATED'].includes(j.pipeline_stage)) throw conflict('CANNOT_CANCEL', `a request that is ${j.pipeline_stage} can no longer be cancelled here`);
      await elevate(tx);
      const now = clock.now();
      await invalidateLiveProposal(tx, ctx, j.jsr_id, 'JSR_CANCELLED');
      await supersedeOpsItems(tx, j, 'JSR_CANCELLED');
      await tx.query("UPDATE job_scope_records SET status = 'CANCELLED', pipeline_stage = 'CANCELLED', pipeline_detail = '{}', cancelled_at = $2, updated_at = $2 WHERE jsr_id = $1", [j.jsr_id, now]);
      await emit(tx, ctx, now, { topic: TOPICS.INTENT_CANCELLED, type: 'JSR_CANCELLED', key: j.jsr_id, payload: { jsr_id: j.jsr_id, reason: 'CUSTOMER_CANCELLED' } });
      await audit(tx, ctx, now, { action: 'JSR_CANCELLED', entityType: 'jsr', entityId: j.jsr_id });
    });
    return reply.code(204).send();
  });

  const requeue = async (tx: Tx, ctx: Ctx, j: JsrRow, reason: string): Promise<void> => {
    const now = clock.now();
    await tx.query("UPDATE job_scope_records SET status = 'PENDING', pipeline_stage = 'QUEUED_FOR_MATCHING', pipeline_detail = $2, matching_attempts = 0, next_matching_at = NULL, updated_at = $3 WHERE jsr_id = $1", [j.jsr_id, JSON.stringify({ note: reason }), now]);
    await emit(tx, ctx, now, { topic: TOPICS.INTENT_REMATCH_REQUESTED, type: 'JSR_REMATCH_REQUESTED', key: j.jsr_id, payload: { jsr_id: j.jsr_id, reason } });
  };

  /** Versioned constraint edit: the old version is kept, stale proposals are invalidated, matching re-runs. */
  app.patch('/v1/intents/:jsr_id', { preHandler: requireRole('customer') }, async (req) => {
    const body = parse(
      z.object({ availability_window: windowSchema.nullable().optional(), budget_ceiling_cents: z.number().int().positive().max(100_000_000).nullable().optional(), urgency_tier: z.enum(URGENCY_TIERS).optional(), match_preferences: preferencesSchema.optional(), expected_version: z.number().int().positive().optional() }).strict(),
      req.body,
    );
    if (body.availability_window === undefined && body.budget_ceiling_cents === undefined && body.urgency_tier === undefined && body.match_preferences === undefined) throw badRequest('no constraint to change');
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'jsr_id');
    return withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, id, true);
      if (!EDITABLE.includes(j.pipeline_stage)) throw conflict('CANNOT_EDIT', `a request that is ${j.pipeline_stage} cannot be edited`);
      if (body.expected_version !== undefined && body.expected_version !== j.version) throw conflict('VERSION_CONFLICT', 'the request changed since you loaded it', { current_version: j.version });
      const now = clock.now();
      const win = body.availability_window === undefined ? (j.window_start && j.window_end ? { start: j.window_start, end: j.window_end } : null) : body.availability_window ? { start: new Date(body.availability_window.start), end: new Date(body.availability_window.end) } : null;
      if (win && (win.end <= win.start || win.end <= now)) throw badRequest('availability_window must end after it starts and be in the future');
      await elevate(tx);
      await tx.query('INSERT INTO jsr_revisions (jsr_id, version, snapshot, reason, created_at) VALUES ($1,$2,$3,$4,$5)', [j.jsr_id, j.version, JSON.stringify(jsrView(j)), 'CONSTRAINTS_EDITED', now]);
      await invalidateLiveProposal(tx, ctx, j.jsr_id, 'CONSTRAINTS_EDITED');
      await supersedeOpsItems(tx, j, 'SUPERSEDED');
      await tx.query(
        `UPDATE job_scope_records SET availability_window = $2::tstzrange, budget_ceiling_cents = $3, urgency_tier = $4, urgency_source = $5, match_preferences = $6, version = version + 1 WHERE jsr_id = $1`,
        [j.jsr_id, win ? tstzrange(win.start, win.end) : null, body.budget_ceiling_cents === undefined ? j.budget_ceiling_cents : body.budget_ceiling_cents, body.urgency_tier ?? j.urgency_tier, body.urgency_tier ? 'explicit' : j.urgency_source, JSON.stringify(body.match_preferences ?? j.match_preferences)],
      );
      await requeue(tx, ctx, j, 'CONSTRAINTS_EDITED');
      await audit(tx, ctx, now, { action: 'JSR_CONSTRAINTS_EDITED', entityType: 'jsr', entityId: j.jsr_id, detail: { from_version: j.version, fields: Object.keys(body) } });
      return intentResponse(tx, (await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [id]))!);
    });
  });

  app.post('/v1/intents/:jsr_id/retry', { preHandler: requireRole('customer') }, async (req) => {
    parse(z.object({}).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'jsr_id');
    return withTx(ctx, async (tx) => {
      const j = await loadOwn(tx, ctx, id, true);
      if (!RETRYABLE.includes(j.pipeline_stage)) throw conflict('CANNOT_RETRY', `a request that is ${j.pipeline_stage} cannot be retried`);
      if (!j.category || !j.sub_type) throw conflict('CANNOT_RETRY', 'this request has not been classified');
      await elevate(tx);
      if (await one(tx, "SELECT 1 FROM jobs WHERE jsr_id = $1 AND status NOT IN ('NO_SHOW','REFUNDED')", [id])) throw conflict('CANNOT_RETRY', 'this request already has an active job');
      await requeue(tx, ctx, j, 'CUSTOMER_RETRY');
      await audit(tx, ctx, clock.now(), { action: 'JSR_RETRY_REQUESTED', entityType: 'jsr', entityId: id, detail: { from_stage: j.pipeline_stage } });
      return intentResponse(tx, (await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [id]))!);
    });
  });

  /* ----- Operations: manual classification of NEEDS_REVIEW records ----- */

  app.get('/v1/ops/intents/:jsr_id', { preHandler: requireRole('ops') }, async (req) =>
    withTx(ctxOf(req), async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [uuidParam(req, 'jsr_id')]);
      if (!j) throw notFound('request');
      return {
        ...jsrView(j),
        normalized_text: j.normalized_text, // PII-stripped at intake
        clarification_rounds: await many(tx, 'SELECT round_no, question_text, answer_label, classification_before, classification_after, asked_at, answered_at FROM clarification_rounds WHERE jsr_id = $1 ORDER BY round_no', [j.jsr_id]),
      };
    }),
  );

  app.post('/v1/ops/intents/:jsr_id/classify', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ category: z.enum(CATEGORIES), sub_type: z.string().min(1).max(100), urgency_tier: z.enum(URGENCY_TIERS).optional(), notes: z.string().max(1000).optional() }).strict(), req.body);
    if (!findSubType(body.category, body.sub_type)) throw unprocessable('UNKNOWN_SUB_TYPE', 'sub-type is not in the taxonomy');
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'jsr_id');
    return withTx(ctx, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [id]);
      if (!j) throw notFound('request');
      if (j.pipeline_stage !== 'NEEDS_REVIEW') throw conflict('NOT_IN_REVIEW', `request is ${j.pipeline_stage}`);
      const now = clock.now();
      if (body.urgency_tier) await tx.query("UPDATE job_scope_records SET urgency_tier = $2, urgency_source = 'explicit' WHERE jsr_id = $1", [id, body.urgency_tier]);
      // A human decision: recorded as ops-manual, never as model output.
      const result: ClassificationResult = { category: body.category, subType: body.sub_type, confidence: 1, source: 'ops-manual' };
      await applyStep(tx, ctx, { ...j, urgency_tier: body.urgency_tier ?? j.urgency_tier }, result, j.clarification_rounds, []);
      await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = 'CLASSIFIED', resolution_notes = $4 WHERE type = 'JSR_NEEDS_REVIEW' AND subject_id = $1 AND status = 'OPEN'", [id, now, ctx.identityId, body.notes ?? null]);
      await audit(tx, ctx, now, { action: 'JSR_CLASSIFIED_BY_OPS', entityType: 'jsr', entityId: id, detail: { category: body.category, sub_type: body.sub_type } });
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'JSR_REVIEWED', title: 'Your request was reviewed', body: 'We are now looking for eligible shops.', entityType: 'jsr', entityId: id });
      return jsrView((await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [id]))!);
    });
  });

  app.post('/v1/ops/intents/:jsr_id/reject', { preHandler: requireRole('ops') }, async (req) => {
    const body = parse(z.object({ notes: z.string().min(3).max(1000) }).strict(), req.body);
    const ctx = ctxOf(req);
    const id = uuidParam(req, 'jsr_id');
    return withTx(ctx, async (tx) => {
      const j = await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1 FOR UPDATE`, [id]);
      if (!j) throw notFound('request');
      if (j.pipeline_stage !== 'NEEDS_REVIEW') throw conflict('NOT_IN_REVIEW', `request is ${j.pipeline_stage}`);
      const now = clock.now();
      await tx.query("UPDATE job_scope_records SET status = 'CANCELLED', pipeline_stage = 'CANCELLED', cancelled_at = $2, updated_at = $2 WHERE jsr_id = $1", [id, now]);
      await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = 'REJECTED', resolution_notes = $4 WHERE type = 'JSR_NEEDS_REVIEW' AND subject_id = $1 AND status = 'OPEN'", [id, now, ctx.identityId, body.notes]);
      await emit(tx, ctx, now, { topic: TOPICS.INTENT_CANCELLED, type: 'JSR_CANCELLED', key: id, payload: { jsr_id: id, reason: 'REJECTED_BY_OPS' } });
      await audit(tx, ctx, now, { action: 'JSR_REJECTED_BY_OPS', entityType: 'jsr', entityId: id, detail: { notes: body.notes } });
      await notifyParty(tx, now, { customerId: j.customer_id }, { kind: 'JSR_REJECTED', title: 'We could not take this request', body: 'Our team could not turn the description into a job we support. You can submit a new request with more detail.', entityType: 'jsr', entityId: id });
      return jsrView((await one<JsrRow>(tx, `SELECT ${JSR_COLS} FROM job_scope_records j WHERE j.jsr_id = $1`, [id]))!);
    });
  });
}

const RETRYABLE = ['NO_MATCH', 'CANDIDATES_EXHAUSTED', 'PAYMENT_FAILED', 'REMATCH_OFFERED', 'MATCHING_TIMEOUT'];
const EDITABLE = ['QUEUED_FOR_MATCHING', 'MATCHING_TIMEOUT', 'NO_MATCH', 'AWAITING_PRICING', 'PROPOSAL_PENDING', 'CANDIDATES_EXHAUSTED', 'PAYMENT_FAILED', 'REMATCH_OFFERED'];

