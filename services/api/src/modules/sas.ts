import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TOPICS } from '@fixerity/contracts';
import {
  CATEGORIES,
  HOUR_MS,
  SUSPENSION_FLAGS,
  URGENCY_TIERS,
  activationBlockers,
  availabilityCalendarSchema,
  complexityToHours,
  evaluateSuspensionFlags,
  findSubType,
  firstFailedFilter,
  isDisputeRateSpike,
  isPerformanceSpiral,
  rawPriceCents,
  resolveAvailability,
  shopAgentEditableSchema,
  validateShopAgentConfig,
  workingIntervals,
  type AvailabilityCalendar,
  type Category,
  type ShopAgentEditable,
  type SubTypeConfig,
  type UrgencyTier,
} from '@fixerity/domain';
import { ctxOf, parse, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, many, one, withTx, type Ctx, type Tx } from '../lib/db.js';
import { AppError, conflict, forbidden, unprocessable } from '../lib/errors.js';
import { audit, emit, notifyParty, openOpsItem } from '../lib/events.js';
import { pageOf } from '../lib/util.js';

/* ------------------------------------------------------------------------------------------
 * Shop Agent Service: configuration, validation, the Redis hot-path projection, concierge
 * activation and suspension. It makes no allocation decisions.
 * ---------------------------------------------------------------------------------------- */

const AGENT_SELECT = `SELECT a.shop_id, a.service_categories, a.service_sub_types, a.service_radius_km,
  ST_Y(a.base_location::geometry) AS lat, ST_X(a.base_location::geometry) AS lng,
  a.base_rate_cents_per_hr, a.minimum_job_value_cents, a.maximum_job_value_cents, a.availability_calendar,
  a.auto_accept_threshold, a.preferred_urgency_tiers, a.license_numbers, a.insurance_expiry, a.bank_account_ref,
  a.performance_score, a.jobs_completed, a.current_utilization, a.suspension_flags, a.active,
  a.created_at, a.updated_at, a.version
  FROM shop_agents a`;

export interface AgentRow {
  shop_id: string;
  service_categories: Category[];
  service_sub_types: SubTypeConfig;
  service_radius_km: number;
  lat: number;
  lng: number;
  base_rate_cents_per_hr: number;
  minimum_job_value_cents: number;
  maximum_job_value_cents: number;
  availability_calendar: AvailabilityCalendar;
  auto_accept_threshold: number | null;
  preferred_urgency_tiers: UrgencyTier[];
  license_numbers: Partial<Record<Category, string>> | null;
  insurance_expiry: string | null;
  bank_account_ref: string | null;
  performance_score: number;
  jobs_completed: number;
  current_utilization: number;
  suspension_flags: string[];
  active: boolean;
  created_at: Date;
  updated_at: Date;
  version: number;
}

interface ShopRow {
  shop_id: string;
  business_name: string;
  documents_verified: boolean;
  payout_account_verified: boolean;
  licenses_verified: Partial<Record<Category, boolean>>;
  onboarding_notes: string | null;
  created_at: Date;
}

const editableOf = (a: AgentRow): ShopAgentEditable => ({
  service_categories: a.service_categories,
  service_sub_types: a.service_sub_types as ShopAgentEditable['service_sub_types'],
  service_radius_km: a.service_radius_km,
  base_location: { lat: a.lat, lng: a.lng },
  base_rate_cents_per_hr: a.base_rate_cents_per_hr,
  minimum_job_value_cents: a.minimum_job_value_cents,
  maximum_job_value_cents: a.maximum_job_value_cents,
  availability_calendar: a.availability_calendar,
  auto_accept_threshold: a.auto_accept_threshold,
  preferred_urgency_tiers: a.preferred_urgency_tiers,
  license_numbers: a.license_numbers as ShopAgentEditable['license_numbers'],
  insurance_expiry: a.insurance_expiry,
});

/** What the shop (and Ops) may see. The payout reference is shown only as linked / not linked. */
const agentView = (a: AgentRow) => ({
  ...editableOf(a),
  shop_id: a.shop_id,
  payout_account_linked: a.bank_account_ref !== null,
  performance_score: a.performance_score,
  jobs_completed: a.jobs_completed,
  current_utilization: a.current_utilization,
  suspension_flags: a.suspension_flags,
  active: a.active,
  version: a.version,
  updated_at: a.updated_at,
});

/* ---------- Redis projection (30s TTL, rebuilt on every configuration write) ---------- */

export interface AgentProjection {
  shopId: string;
  active: boolean;
  suspensionFlags: string[];
  serviceCategories: Category[];
  serviceSubTypes: SubTypeConfig;
  serviceRadiusKm: number;
  baseRateCentsPerHr: number;
  minimumJobValueCents: number;
  maximumJobValueCents: number;
  preferredUrgencyTiers: UrgencyTier[];
  performanceScore: number;
  jobsCompleted: number;
  currentUtilization: number;
  calendar: AvailabilityCalendar;
}

const project = (a: AgentRow): AgentProjection => ({
  shopId: a.shop_id,
  active: a.active,
  suspensionFlags: a.suspension_flags,
  serviceCategories: a.service_categories,
  serviceSubTypes: a.service_sub_types,
  serviceRadiusKm: a.service_radius_km,
  baseRateCentsPerHr: a.base_rate_cents_per_hr,
  minimumJobValueCents: a.minimum_job_value_cents,
  maximumJobValueCents: a.maximum_job_value_cents,
  preferredUrgencyTiers: a.preferred_urgency_tiers,
  performanceScore: a.performance_score,
  jobsCompleted: a.jobs_completed,
  currentUtilization: a.current_utilization,
  calendar: a.availability_calendar,
});

const cacheKey = (shopId: string): string => `sas:agent:${shopId}`;

/** Drops the cached projection and rebuilds it from the committed row. Call AFTER the write commits. */
export async function refreshProjection(deps: Deps, shopId: string): Promise<void> {
  await deps.redis.del(cacheKey(shopId));
  await loadProjections(deps, [shopId]);
}

/** Hot path for the MAE: Redis first, PostgreSQL for anything missing (then re-cached). */
export async function loadProjections(deps: Deps, shopIds: string[]): Promise<{ agents: Map<string, AgentProjection>; source: 'redis' | 'postgres' }> {
  const agents = new Map<string, AgentProjection>();
  if (shopIds.length === 0) return { agents, source: 'redis' };
  let cached: (string | null)[] = [];
  try {
    cached = await deps.redis.mget(shopIds.map(cacheKey));
  } catch {
    cached = shopIds.map(() => null); // Redis down: fall back to the database
  }
  const missing: string[] = [];
  shopIds.forEach((id, i) => {
    const hit = cached[i];
    if (hit) agents.set(id, JSON.parse(hit) as AgentProjection);
    else missing.push(id);
  });
  if (missing.length === 0) return { agents, source: 'redis' };
  const rows = await withTx(SERVICE_CTX, (tx) => many<AgentRow>(tx, `${AGENT_SELECT} WHERE a.shop_id = ANY($1::uuid[])`, [missing]));
  for (const r of rows) {
    const p = project(r);
    agents.set(r.shop_id, p);
    await deps.redis.set(cacheKey(r.shop_id), JSON.stringify(p), 'EX', deps.config.mae.cacheTtlSeconds).catch(() => undefined);
  }
  return { agents, source: 'postgres' };
}

/* ---------- Suspension evaluator (source 2.2.3) ---------- */

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * Re-evaluates one active shop and adds/removes flags atomically. Returns true when the flags
 * changed (the caller refreshes the Redis projection after commit).
 */
export async function evaluateShop(deps: Deps, tx: Tx, shopId: string): Promise<boolean> {
  const now = deps.clock.now();
  const a = await one<{ active: boolean; suspension_flags: string[]; insurance_expiry: string | null; service_categories: Category[]; bank_account_ref: string | null }>(
    tx,
    'SELECT active, suspension_flags, insurance_expiry, service_categories, bank_account_ref FROM shop_agents WHERE shop_id = $1 FOR UPDATE',
    [shopId],
  );
  if (!a || !a.active) return false;
  const shop = (await one<ShopRow>(tx, 'SELECT * FROM shops WHERE shop_id = $1', [shopId]))!;
  const facts = (await one<{ open_disputes: number; unack: number; last_unack: Date | null; disputes_90d: number; completed_90d: number }>(
    tx,
    `SELECT
       (SELECT count(*)::int FROM disputes WHERE shop_id = $1 AND status = 'OPEN') AS open_disputes,
       (SELECT count(*)::int FROM jobs WHERE shop_id = $1 AND shop_acknowledged_at IS NULL
          AND created_at > $2::timestamptz - interval '30 days' AND (status = 'NO_SHOW' OR lower(appointment_window) <= $2::timestamptz)) AS unack,
       (SELECT max(lower(appointment_window)) FROM jobs WHERE shop_id = $1 AND shop_acknowledged_at IS NULL
          AND (status = 'NO_SHOW' OR lower(appointment_window) <= $2::timestamptz)) AS last_unack,
       (SELECT count(*)::int FROM disputes WHERE shop_id = $1 AND opened_at > $2::timestamptz - interval '90 days') AS disputes_90d,
       (SELECT count(*)::int FROM jobs WHERE shop_id = $1 AND job_completed_at > $2::timestamptz - interval '90 days') AS completed_90d`,
    [shopId, now],
  ))!;
  const scores = await many<{ new_score: number; job_score: number }>(
    tx,
    `SELECT new_score, job_score FROM performance_score_events WHERE shop_id = $1 AND kind = 'JOB_SCORE' ORDER BY created_at DESC, event_id LIMIT 3`,
    [shopId],
  );
  const next = new Set<string>(
    evaluateSuspensionFlags(a.suspension_flags, {
      today: now.toISOString().slice(0, 10),
      insuranceExpiry: a.insurance_expiry,
      serviceCategories: a.service_categories,
      licensesVerified: shop.licenses_verified,
      bankAccountRef: a.bank_account_ref,
      openDisputes: facts.open_disputes,
      unacknowledgedJobs30d: facts.unack,
      daysSinceLastUnacknowledged: facts.last_unack ? Math.floor((now.getTime() - facts.last_unack.getTime()) / (24 * HOUR_MS)) : null,
      recentShopScores: scores.map((s) => s.new_score),
    }),
  );
  if (isPerformanceSpiral(scores.map((s) => s.job_score))) next.add('PERFORMANCE_SPIRAL');
  if (isDisputeRateSpike(facts.disputes_90d, facts.completed_90d)) {
    await openOpsItem(tx, now, { type: 'PERFORMANCE_REVIEW', subjectType: 'shop', subjectId: shopId, payload: { reason: 'DISPUTE_RATE_SPIKE', disputes_90d: facts.disputes_90d, completed_90d: facts.completed_90d } });
    await notifyParty(tx, now, { shopId }, { kind: 'PERFORMANCE_REVIEW', title: 'Performance review opened', body: 'Your dispute rate over the last 90 days is above 10%. Our team will be in touch.', dedupeKey: `dispute-rate:${shopId}:${now.toISOString().slice(0, 7)}` });
  }

  const flags = [...next].sort();
  if (sameSet(flags, a.suspension_flags)) return false;
  const added = flags.filter((f) => !a.suspension_flags.includes(f));
  const removed = a.suspension_flags.filter((f) => !flags.includes(f));
  await tx.query('UPDATE shop_agents SET suspension_flags = $2, updated_at = $3, version = version + 1 WHERE shop_id = $1', [shopId, flags, now]);
  await audit(tx, SERVICE_CTX, now, { action: 'SUSPENSION_FLAGS_CHANGED', entityType: 'shop', entityId: shopId, detail: { added, removed, by: 'SuspensionEvaluator' } });
  if (added.length) {
    await emit(tx, SERVICE_CTX, now, { topic: TOPICS.SHOP_SUSPENDED, type: 'SHOP_SUSPENDED', key: shopId, payload: { shop_id: shopId, flags: added } });
    await notifyParty(tx, now, { shopId }, { kind: 'SHOP_SUSPENDED', title: 'Your agent is paused', body: `New proposals are paused: ${added.join(', ')}.`, entityType: 'shop', entityId: shopId });
    if (added.some((f) => f === 'PERFORMANCE_LOW' || f === 'PERFORMANCE_SPIRAL')) {
      await openOpsItem(tx, now, { type: 'PERFORMANCE_REVIEW', subjectType: 'shop', subjectId: shopId, priority: 2, payload: { flags: added } });
    }
  }
  if (removed.length) {
    await notifyParty(tx, now, { shopId }, { kind: 'SHOP_FLAG_CLEARED', title: 'A pause on your agent was cleared', body: `Cleared: ${removed.join(', ')}.`, entityType: 'shop', entityId: shopId });
  }
  await emit(tx, SERVICE_CTX, now, { topic: TOPICS.SHOP_AGENT_UPDATED, type: 'SHOP_AGENT_UPDATED', key: shopId, payload: { shop_id: shopId, reason: 'SUSPENSION_FLAGS' } });
  return true;
}

/** Background job: every active shop, every 5 minutes. */
export async function tickSuspension(deps: Deps): Promise<number> {
  const ids = await withTx(SERVICE_CTX, (tx) => many<{ shop_id: string }>(tx, 'SELECT shop_id FROM shop_agents WHERE active'));
  let changed = 0;
  for (const { shop_id } of ids) {
    if (await withTx(SERVICE_CTX, (tx) => evaluateShop(deps, tx, shop_id))) {
      changed += 1;
      await refreshProjection(deps, shop_id);
    }
  }
  return changed;
}

/**
 * current_utilization: reserved hours / working hours over the coming 7 days (the hours a
 * discount could still fill). Source says "rolling 7-day fill rate, updated hourly by YIA";
 * the forward-looking reading is a documented decision.
 */
export async function tickUtilization(deps: Deps): Promise<number> {
  const now = deps.clock.now();
  const to = new Date(now.getTime() + 7 * 24 * HOUR_MS);
  const agents = await withTx(SERVICE_CTX, (tx) => many<{ shop_id: string; availability_calendar: AvailabilityCalendar; current_utilization: number }>(tx, 'SELECT shop_id, availability_calendar, current_utilization FROM shop_agents'));
  let changed = 0;
  for (const a of agents) {
    const working = workingIntervals(a.availability_calendar, now.getTime(), to.getTime()).reduce((n, [s, e]) => n + (Math.min(e, to.getTime()) - Math.max(s, now.getTime())), 0);
    const reserved = await withTx(SERVICE_CTX, (tx) =>
      one<{ ms: number }>(
        tx,
        `SELECT coalesce(sum(extract(epoch FROM (least(upper(slot), $3::timestamptz) - greatest(lower(slot), $2::timestamptz))) * 1000), 0)::float8 AS ms
         FROM reservations WHERE shop_id = $1 AND status = 'ACTIVE' AND slot && tstzrange($2::timestamptz, $3::timestamptz)`,
        [a.shop_id, now, to],
      ),
    );
    const u = working > 0 ? Math.min(1, Math.round(((reserved?.ms ?? 0) / working) * 100) / 100) : 0;
    if (u !== a.current_utilization) {
      await withTx(SERVICE_CTX, (tx) => tx.query('UPDATE shop_agents SET current_utilization = $2 WHERE shop_id = $1', [a.shop_id, u]));
      await refreshProjection(deps, a.shop_id);
      changed += 1;
    }
  }
  return changed;
}

/* ---------- Routes ---------- */

async function blockersFor(tx: Tx, shop: ShopRow, agent: AgentRow | null, today: string): Promise<string[]> {
  return activationBlockers({
    config: agent ? editableOf(agent) : null,
    bankAccountRef: agent?.bank_account_ref ?? null,
    payoutAccountVerified: shop.payout_account_verified,
    documentsVerified: shop.documents_verified,
    licensesVerified: shop.licenses_verified,
    insuranceExpiry: agent?.insurance_expiry ?? null,
    today,
  });
}

export function registerSasRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock } = deps;
  const today = (): string => clock.now().toISOString().slice(0, 10);

  const loadOwn = async (tx: Tx, ctx: Ctx): Promise<{ shop: ShopRow; agent: AgentRow | null }> => {
    const shop = await one<ShopRow>(tx, 'SELECT * FROM shops WHERE shop_id = $1 AND deleted_at IS NULL', [ctx.shopId]);
    if (!shop) throw forbidden();
    const agent = await one<AgentRow>(tx, `${AGENT_SELECT} WHERE a.shop_id = $1`, [ctx.shopId]);
    return { shop, agent };
  };

  const ownView = async (tx: Tx, ctx: Ctx) => {
    const { shop, agent } = await loadOwn(tx, ctx);
    return {
      configured: agent !== null,
      agent: agent ? agentView(agent) : null,
      shop: {
        shop_id: shop.shop_id,
        business_name: shop.business_name,
        documents_verified: shop.documents_verified,
        payout_account_verified: shop.payout_account_verified,
        licenses_verified: shop.licenses_verified,
      },
      activation_blockers: await blockersFor(tx, shop, agent, today()),
    };
  };

  app.get('/v1/shop/agent', { preHandler: requireRole('shop') }, async (req) => withTx(ctxOf(req), (tx) => ownView(tx, ctxOf(req))));

  /** Shared by PATCH (partial) and PUT calendar. Privileged fields are rejected by the strict schema. */
  const writeConfig = async (ctx: Ctx, patch: Partial<ShopAgentEditable>) => {
    const out = await withTx(ctx, async (tx) => {
      const { shop, agent } = await loadOwn(tx, ctx);
      const merged = { ...(agent ? editableOf(agent) : {}), ...patch };
      const full = shopAgentEditableSchema.safeParse(merged);
      if (!full.success) {
        throw new AppError(
          400,
          'INVALID_INPUT',
          agent ? 'request validation failed' : 'the first save must include the complete agent configuration',
          full.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        );
      }
      const cfg = full.data;
      const errors = validateShopAgentConfig(cfg);
      if (!('accept_all' in cfg.service_sub_types)) {
        for (const [cat, list] of Object.entries(cfg.service_sub_types)) {
          for (const st of list ?? []) if (!findSubType(cat as Category, st)) errors.push(`unknown sub-type ${cat}/${st}`);
        }
      }
      if (errors.length) throw unprocessable('INVALID_AGENT_CONFIG', 'agent configuration is not valid', errors);
      const now = clock.now();
      await tx.query(
        `INSERT INTO shop_agents (shop_id, service_categories, service_sub_types, service_radius_km, base_location, base_rate_cents_per_hr,
           minimum_job_value_cents, maximum_job_value_cents, availability_calendar, auto_accept_threshold, preferred_urgency_tiers,
           license_numbers, insurance_expiry, created_at, updated_at)
         VALUES ($1,$2,$3,$4, ST_SetSRID(ST_MakePoint($5,$6),4326)::geography, $7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
         ON CONFLICT (shop_id) DO UPDATE SET service_categories = EXCLUDED.service_categories, service_sub_types = EXCLUDED.service_sub_types,
           service_radius_km = EXCLUDED.service_radius_km, base_location = EXCLUDED.base_location,
           base_rate_cents_per_hr = EXCLUDED.base_rate_cents_per_hr, minimum_job_value_cents = EXCLUDED.minimum_job_value_cents,
           maximum_job_value_cents = EXCLUDED.maximum_job_value_cents, availability_calendar = EXCLUDED.availability_calendar,
           auto_accept_threshold = EXCLUDED.auto_accept_threshold, preferred_urgency_tiers = EXCLUDED.preferred_urgency_tiers,
           license_numbers = EXCLUDED.license_numbers, insurance_expiry = EXCLUDED.insurance_expiry,
           updated_at = EXCLUDED.updated_at, version = shop_agents.version + 1`,
        [
          ctx.shopId,
          cfg.service_categories,
          JSON.stringify(cfg.service_sub_types),
          cfg.service_radius_km,
          cfg.base_location.lng,
          cfg.base_location.lat,
          cfg.base_rate_cents_per_hr,
          cfg.minimum_job_value_cents,
          cfg.maximum_job_value_cents,
          JSON.stringify(cfg.availability_calendar),
          cfg.auto_accept_threshold,
          cfg.preferred_urgency_tiers,
          cfg.license_numbers ? JSON.stringify(cfg.license_numbers) : null,
          cfg.insurance_expiry,
          now,
        ],
      );
      // A changed license number is unverified again until Ops re-checks it (no self-verification).
      const changedLicenses = CATEGORIES.filter((c) => (agent?.license_numbers?.[c] ?? null) !== (cfg.license_numbers?.[c] ?? null) && shop.licenses_verified[c]);
      if (changedLicenses.length) {
        const lv = { ...shop.licenses_verified };
        for (const c of changedLicenses) delete lv[c];
        await tx.query("SELECT set_config('app.role', 'service', true)");
        await tx.query('UPDATE shops SET licenses_verified = $2 WHERE shop_id = $1', [ctx.shopId, JSON.stringify(lv)]);
      }
      await audit(tx, ctx, now, { action: 'SHOP_AGENT_CONFIG_WRITTEN', entityType: 'shop', entityId: ctx.shopId, detail: { fields: Object.keys(patch) } });
      await emit(tx, ctx, now, { topic: TOPICS.SHOP_AGENT_UPDATED, type: 'SHOP_AGENT_UPDATED', key: ctx.shopId!, payload: { shop_id: ctx.shopId, reason: 'CONFIG' } });
      await tx.query("SELECT set_config('app.role', 'service', true)");
      await evaluateShop(deps, tx, ctx.shopId!);
      return ownView(tx, ctx);
    });
    await refreshProjection(deps, ctx.shopId!); // cache invalidated and rebuilt on every write
    return out;
  };

  app.patch('/v1/shop/agent', { preHandler: requireRole('shop') }, async (req) => {
    const patch = parse(shopAgentEditableSchema.partial().strict(), req.body);
    if (Object.keys(patch).length === 0) throw new AppError(400, 'INVALID_INPUT', 'no fields to update');
    return writeConfig(ctxOf(req), patch);
  });

  app.put('/v1/shop/agent/calendar', { preHandler: requireRole('shop') }, async (req) => {
    const body = parse(z.object({ availability_calendar: availabilityCalendarSchema }).strict(), req.body);
    return writeConfig(ctxOf(req), { availability_calendar: body.availability_calendar });
  });

  /** Rules preview: would a sample job pass this shop's own filters, and at what raw price? */
  app.get('/v1/shop/agent/preview', { preHandler: requireRole('shop') }, async (req) => {
    const q = parse(z.object({ category: z.enum(CATEGORIES), sub_type: z.string().min(1).max(100), urgency_tier: z.enum(URGENCY_TIERS) }).strict(), req.query);
    const def = findSubType(q.category, q.sub_type);
    if (!def) throw unprocessable('UNKNOWN_SUB_TYPE', 'sub-type is not in the taxonomy');
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const { agent } = await loadOwn(tx, ctx);
      if (!agent) throw conflict('AGENT_NOT_CONFIGURED', 'configure the agent first');
      const now = clock.now();
      const reservations = await many<{ s: Date; e: Date }>(tx, "SELECT lower(slot) AS s, upper(slot) AS e FROM reservations WHERE shop_id = $1 AND status = 'ACTIVE' AND upper(slot) > $2", [ctx.shopId, now]);
      const slot = resolveAvailability(agent.availability_calendar, q.urgency_tier, now, {
        durationHours: complexityToHours(def.complexity),
        reservations: reservations.map((r) => ({ start: r.s, end: r.e })),
      });
      const p = project(agent);
      const failed = firstFailedFilter(
        { ...p, createdAt: agent.created_at, distanceM: 0, slot },
        { jsrId: '', category: q.category, subType: q.sub_type, urgencyTier: q.urgency_tier, complexity: def.complexity, estimatedValueCents: def.p50ValueCents },
      );
      return {
        would_match: failed === null,
        first_failed_filter: failed,
        note: 'Distance is not part of this preview; a real job must also be inside your service radius.',
        complexity: def.complexity,
        estimated_hours: complexityToHours(def.complexity),
        estimated_job_value_cents: def.p50ValueCents,
        raw_price_cents: rawPriceCents(agent.base_rate_cents_per_hr, def.complexity),
        earliest_slot: slot ? { start: slot.start, end: slot.end } : null,
      };
    });
  });

  /** Links a payout account reference. Verification is an Ops action, never the shop's. */
  app.post('/v1/shop/payout-account', { preHandler: requireRole('shop') }, async (req) => {
    parse(z.object({}).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const existing = await withTx(ctx, async (tx) => (await loadOwn(tx, ctx)).agent);
    if (!existing) throw conflict('AGENT_NOT_CONFIGURED', 'configure the agent before linking a payout account');
    if (existing.bank_account_ref) return { payout_account_linked: true, onboarding_url: null };
    const account = await deps.gateway.createConnectAccount({ shopId: ctx.shopId!, returnUrl: `${deps.config.webOrigin}/shop/onboarding` });
    await withTx(SERVICE_CTX, async (tx) => {
      await tx.query('UPDATE shop_agents SET bank_account_ref = $2, updated_at = $3 WHERE shop_id = $1 AND bank_account_ref IS NULL', [ctx.shopId, account.accountRef, clock.now()]);
      await tx.query('UPDATE shops SET payout_account_verified = false WHERE shop_id = $1', [ctx.shopId]);
      await audit(tx, ctx, clock.now(), { action: 'PAYOUT_ACCOUNT_LINKED', entityType: 'shop', entityId: ctx.shopId });
      await evaluateShop(deps, tx, ctx.shopId!);
    });
    await refreshProjection(deps, ctx.shopId!);
    return { payout_account_linked: true, onboarding_url: account.onboardingUrl };
  });

  app.get('/v1/shop/documents', { preHandler: requireRole('shop') }, async (req) => ({
    items: await withTx(ctxOf(req), (tx) => many(tx, 'SELECT document_id, kind, category, status, created_at, reviewed_at FROM shop_documents WHERE shop_id = $1 ORDER BY created_at DESC', [ctxOf(req).shopId])),
  }));

  app.post('/v1/shop/documents', { preHandler: requireRole('shop') }, async (req, reply) => {
    const body = parse(z.object({ kind: z.enum(['LICENSE', 'INSURANCE', 'OTHER']), category: z.enum(CATEGORIES).optional(), object_id: z.string().uuid() }).strict(), req.body);
    const ctx = ctxOf(req);
    const doc = await withTx(ctx, async (tx) => {
      const obj = await one<{ object_key: string }>(tx, "SELECT object_key FROM media_objects WHERE object_id = $1 AND owner_identity_id = $2 AND purpose = 'SHOP_DOCUMENT' AND status = 'UPLOADED'", [body.object_id, ctx.identityId]);
      if (!obj) throw forbidden();
      const d = await one(tx, 'INSERT INTO shop_documents (shop_id, kind, category, object_key, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING document_id, kind, category, status, created_at', [ctx.shopId, body.kind, body.category ?? null, obj.object_key, clock.now()]);
      await audit(tx, ctx, clock.now(), { action: 'SHOP_DOCUMENT_SUBMITTED', entityType: 'shop', entityId: ctx.shopId, detail: { kind: body.kind } });
      return d;
    });
    return reply.code(201).send(doc);
  });

  /** Asks Ops to review and activate. Activation itself is concierge-only. */
  app.post('/v1/shop/agent/request-activation', { preHandler: requireRole('shop') }, async (req) => {
    parse(z.object({}).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    return withTx(ctx, async (tx) => {
      const { shop, agent } = await loadOwn(tx, ctx);
      if (!agent) throw conflict('AGENT_NOT_CONFIGURED', 'configure the agent first');
      if (agent.active) return { status: 'ALREADY_ACTIVE', activation_blockers: [] };
      const errors = validateShopAgentConfig(editableOf(agent));
      if (!agent.bank_account_ref) errors.push('no payout account linked');
      if (errors.length) throw unprocessable('ACTIVATION_NOT_READY', 'fix these before requesting activation', errors);
      await tx.query("SELECT set_config('app.role', 'service', true)");
      await openOpsItem(tx, clock.now(), { type: 'SHOP_ACTIVATION', subjectType: 'shop', subjectId: shop.shop_id, payload: { business_name: shop.business_name } });
      return { status: 'REQUESTED', activation_blockers: await blockersFor(tx, shop, agent, today()) };
    });
  });

  /* ----- Operations: shop review, verification, concierge activation, suspension ----- */

  app.get('/v1/ops/shops', { preHandler: requireRole('ops') }, async (req) => {
    const { page, limit, offset } = pageOf(req.query);
    return withTx(ctxOf(req), async (tx) => {
      const items = await many(
        tx,
        `SELECT s.shop_id, s.business_name, s.documents_verified, s.payout_account_verified, s.created_at,
                a.shop_id IS NOT NULL AS configured, coalesce(a.active, false) AS active, coalesce(a.suspension_flags, '{}') AS suspension_flags,
                a.performance_score, a.jobs_completed, a.service_categories
         FROM shops s LEFT JOIN shop_agents a USING (shop_id) WHERE s.deleted_at IS NULL ORDER BY s.created_at LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      const total = (await one<{ n: number }>(tx, 'SELECT count(*)::int AS n FROM shops WHERE deleted_at IS NULL'))!.n;
      return { items, page, limit, total };
    });
  });

  const opsShopView = async (tx: Tx, shopId: string) => {
    const shop = await one<ShopRow>(tx, 'SELECT * FROM shops WHERE shop_id = $1', [shopId]);
    if (!shop) throw new AppError(404, 'NOT_FOUND', 'shop not found');
    const agent = await one<AgentRow>(tx, `${AGENT_SELECT} WHERE a.shop_id = $1`, [shopId]);
    return {
      shop: { shop_id: shop.shop_id, business_name: shop.business_name, documents_verified: shop.documents_verified, payout_account_verified: shop.payout_account_verified, licenses_verified: shop.licenses_verified, onboarding_notes: shop.onboarding_notes, created_at: shop.created_at },
      agent: agent ? agentView(agent) : null,
      activation_blockers: await blockersFor(tx, shop, agent, today()),
      documents: await many(tx, 'SELECT document_id, kind, category, status, created_at, reviewed_at FROM shop_documents WHERE shop_id = $1 ORDER BY created_at DESC', [shopId]),
      performance_history: await many(tx, 'SELECT event_id, job_id, kind, old_score, job_score, new_score, components, reason, created_at FROM performance_score_events WHERE shop_id = $1 ORDER BY created_at DESC LIMIT 50', [shopId]),
      job_counts: await many(tx, 'SELECT status, count(*)::int AS n FROM jobs WHERE shop_id = $1 GROUP BY status', [shopId]),
    };
  };

  app.get('/v1/ops/shops/:id', { preHandler: requireRole('ops') }, async (req) => withTx(ctxOf(req), (tx) => opsShopView(tx, uuidParam(req, 'id'))));

  app.post('/v1/ops/shops/:id/verify', { preHandler: requireRole('ops') }, async (req) => {
    const shopId = uuidParam(req, 'id');
    const body = parse(
      z
        .object({
          documents_verified: z.boolean().optional(),
          payout_account_verified: z.boolean().optional(),
          licenses_verified: z.record(z.enum(CATEGORIES), z.boolean()).optional(),
          document: z.object({ document_id: z.string().uuid(), status: z.enum(['VERIFIED', 'REJECTED']) }).strict().optional(),
          notes: z.string().max(1000).optional(),
        })
        .strict(),
      req.body,
    );
    const ctx = ctxOf(req);
    if (body.payout_account_verified) {
      const ref = await withTx(ctx, (tx) => one<{ bank_account_ref: string | null }>(tx, 'SELECT bank_account_ref FROM shop_agents WHERE shop_id = $1', [shopId]));
      if (!ref?.bank_account_ref) throw unprocessable('NO_PAYOUT_ACCOUNT', 'the shop has not linked a payout account');
      if (!(await deps.gateway.accountStatus(ref.bank_account_ref)).payoutsEnabled) throw unprocessable('PAYOUT_ACCOUNT_NOT_READY', 'the payment processor reports payouts are not enabled for this account');
    }
    const out = await withTx(ctx, async (tx) => {
      const shop = await one<ShopRow>(tx, 'SELECT * FROM shops WHERE shop_id = $1 FOR UPDATE', [shopId]);
      if (!shop) throw new AppError(404, 'NOT_FOUND', 'shop not found');
      const now = clock.now();
      await tx.query('UPDATE shops SET documents_verified = $2, payout_account_verified = $3, licenses_verified = $4, onboarding_notes = coalesce($5, onboarding_notes) WHERE shop_id = $1', [
        shopId,
        body.documents_verified ?? shop.documents_verified,
        body.payout_account_verified ?? shop.payout_account_verified,
        JSON.stringify({ ...shop.licenses_verified, ...(body.licenses_verified ?? {}) }),
        body.notes ?? null,
      ]);
      if (body.document) {
        await tx.query('UPDATE shop_documents SET status = $3, reviewed_by = $4, reviewed_at = $5 WHERE document_id = $1 AND shop_id = $2', [body.document.document_id, shopId, body.document.status, ctx.identityId, now]);
      }
      await audit(tx, ctx, now, { action: 'SHOP_VERIFICATION_UPDATED', entityType: 'shop', entityId: shopId, detail: { ...body, notes: undefined } });
      await evaluateShop(deps, tx, shopId);
      return opsShopView(tx, shopId);
    });
    await refreshProjection(deps, shopId);
    return out;
  });

  /** Concierge activation: only Ops, only after validation. */
  app.post('/v1/ops/shops/:id/activate', { preHandler: requireRole('ops') }, async (req) => {
    const shopId = uuidParam(req, 'id');
    parse(z.object({ notes: z.string().max(1000).optional() }).strict(), req.body ?? {});
    const ctx = ctxOf(req);
    const out = await withTx(ctx, async (tx) => {
      const shop = await one<ShopRow>(tx, 'SELECT * FROM shops WHERE shop_id = $1 FOR UPDATE', [shopId]);
      if (!shop) throw new AppError(404, 'NOT_FOUND', 'shop not found');
      const agent = await one<AgentRow>(tx, `${AGENT_SELECT} WHERE a.shop_id = $1`, [shopId]);
      const blockers = await blockersFor(tx, shop, agent, today());
      if (blockers.length) throw unprocessable('ACTIVATION_BLOCKED', 'the shop cannot be activated yet', blockers);
      const now = clock.now();
      await tx.query('UPDATE shop_agents SET active = true, updated_at = $2, version = version + 1 WHERE shop_id = $1', [shopId, now]);
      await tx.query("UPDATE ops_queue_items SET status = 'RESOLVED', resolved_at = $2, resolved_by = $3, resolution_action = 'ACTIVATED' WHERE type = 'SHOP_ACTIVATION' AND subject_id = $1 AND status = 'OPEN'", [shopId, now, ctx.identityId]);
      await audit(tx, ctx, now, { action: 'SHOP_ACTIVATED', entityType: 'shop', entityId: shopId });
      await emit(tx, ctx, now, { topic: TOPICS.SHOP_AGENT_UPDATED, type: 'SHOP_AGENT_UPDATED', key: shopId, payload: { shop_id: shopId, reason: 'ACTIVATED' } });
      await notifyParty(tx, now, { shopId }, { kind: 'SHOP_ACTIVATED', title: 'Your agent is active', body: 'You can now receive contract proposals.', entityType: 'shop', entityId: shopId });
      await evaluateShop(deps, tx, shopId);
      return opsShopView(tx, shopId);
    });
    await refreshProjection(deps, shopId);
    return out;
  });

  app.post('/v1/ops/shops/:id/deactivate', { preHandler: requireRole('ops') }, async (req) => {
    const shopId = uuidParam(req, 'id');
    const body = parse(z.object({ reason: z.string().min(3).max(1000) }).strict(), req.body);
    const ctx = ctxOf(req);
    const out = await withTx(ctx, async (tx) => {
      const r = await tx.query('UPDATE shop_agents SET active = false, updated_at = $2, version = version + 1 WHERE shop_id = $1', [shopId, clock.now()]);
      if (r.rowCount !== 1) throw new AppError(404, 'NOT_FOUND', 'shop agent not found');
      await audit(tx, ctx, clock.now(), { action: 'SHOP_DEACTIVATED', entityType: 'shop', entityId: shopId, detail: { reason: body.reason } });
      await emit(tx, ctx, clock.now(), { topic: TOPICS.SHOP_AGENT_UPDATED, type: 'SHOP_AGENT_UPDATED', key: shopId, payload: { shop_id: shopId, reason: 'DEACTIVATED' } });
      return opsShopView(tx, shopId);
    });
    await refreshProjection(deps, shopId);
    return out;
  });

  const flagChange = (mode: 'suspend' | 'reinstate') => async (req: Parameters<typeof ctxOf>[0]) => {
    const shopId = uuidParam(req, 'id');
    const body = parse(z.object({ flag_code: z.enum(SUSPENSION_FLAGS), reason: z.string().min(3).max(1000).optional(), notes: z.string().min(3).max(1000).optional() }).strict(), req.body);
    const why = body.reason ?? body.notes;
    if (!why) throw new AppError(400, 'INVALID_INPUT', mode === 'suspend' ? 'reason is required' : 'notes are required');
    const ctx = ctxOf(req);
    const out = await withTx(ctx, async (tx) => {
      const a = await one<{ suspension_flags: string[] }>(tx, 'SELECT suspension_flags FROM shop_agents WHERE shop_id = $1 FOR UPDATE', [shopId]);
      if (!a) throw new AppError(404, 'NOT_FOUND', 'shop agent not found');
      const set = new Set(a.suspension_flags);
      if (mode === 'suspend') set.add(body.flag_code);
      else set.delete(body.flag_code);
      const now = clock.now();
      await tx.query('UPDATE shop_agents SET suspension_flags = $2, updated_at = $3, version = version + 1 WHERE shop_id = $1', [shopId, [...set].sort(), now]);
      await audit(tx, ctx, now, { action: mode === 'suspend' ? 'SHOP_FLAG_ADDED' : 'SHOP_FLAG_CLEARED', entityType: 'shop', entityId: shopId, detail: { flag_code: body.flag_code, notes: why } });
      if (mode === 'suspend') await emit(tx, ctx, now, { topic: TOPICS.SHOP_SUSPENDED, type: 'SHOP_SUSPENDED', key: shopId, payload: { shop_id: shopId, flags: [body.flag_code] } });
      await emit(tx, ctx, now, { topic: TOPICS.SHOP_AGENT_UPDATED, type: 'SHOP_AGENT_UPDATED', key: shopId, payload: { shop_id: shopId, reason: 'SUSPENSION_FLAGS' } });
      await notifyParty(tx, now, { shopId }, mode === 'suspend'
        ? { kind: 'SHOP_SUSPENDED', title: 'Your agent is paused', body: `Operations paused new proposals (${body.flag_code}).`, entityType: 'shop', entityId: shopId }
        : { kind: 'SHOP_FLAG_CLEARED', title: 'A pause on your agent was cleared', body: `Cleared: ${body.flag_code}.`, entityType: 'shop', entityId: shopId });
      // Auto-managed flags whose condition still holds are re-applied straight away.
      if (mode === 'reinstate') await evaluateShop(deps, tx, shopId);
      return opsShopView(tx, shopId);
    });
    await refreshProjection(deps, shopId);
    return out;
  };
  app.post('/v1/ops/shops/:id/suspend', { preHandler: requireRole('ops') }, flagChange('suspend'));
  app.post('/v1/ops/shops/:id/reinstate', { preHandler: requireRole('ops') }, flagChange('reinstate'));

  /* ----- Internal (Shop Agent service): auto-accept and cache rebuild ----- */

  app.get('/internal/sas/proposals/:id', { preHandler: requireService }, async (req) => {
    const p = await withTx(SERVICE_CTX, (tx) =>
      one(tx, `SELECT p.proposal_id, p.status, p.composite_score, p.shop_id, a.auto_accept_threshold, a.active, a.suspension_flags
               FROM contract_proposals p JOIN shop_agents a USING (shop_id) WHERE p.proposal_id = $1`, [uuidParam(req, 'id')]),
    );
    if (!p) throw new AppError(404, 'NOT_FOUND', 'proposal not found');
    return p;
  });

  app.post('/internal/sas/agents/:id/refresh', { preHandler: requireService }, async (req) => {
    await refreshProjection(deps, uuidParam(req, 'id'));
    return { status: 'ok' };
  });
}
