import type { FastifyInstance } from 'fastify';
import { TALK_TURNS, type TalkFit, type TalkJob, type TalkLine, type TalkShop, type TalkSource } from '@fixerity/customer-agent';
import { findSubType, type Category } from '@fixerity/domain';
import { ctxOf, requireRole, requireService, uuidParam, type Deps } from '../app.js';
import { SERVICE_CTX, many, one, withTx, type Tx } from '../lib/db.js';
import { notFound } from '../lib/errors.js';
import { audit } from '../lib/events.js';
import { finishIfDecided } from './pricing.js';

/* ------------------------------------------------------------------------------------------
 * Agent-to-agent conversations (owner decision, 2026-12-07; migration V8).
 *
 * When the matching engine has ranked the shops, the customer's agent talks with the agent of each
 * of the top three candidates, and only those. A conversation is five lines: the customer's agent
 * briefs, the shop's agent answers, one follow-up and its answer, and a closing line with a
 * one-sentence summary for the customer.
 *
 * What a conversation can and cannot do:
 * - It informs. The ranking, the price and the appointment stay exactly what the engine and the
 *   pricing step produced; the proposal is still approved by the customer and confirmed by the shop.
 * - Each agent is given only its own side's facts (see buildFacts). The shop's agent never receives
 *   the customer's budget, name or street address; the customer's agent never receives the shop's rules.
 * - The proposal waits for the conversations, so the customer sees them before being asked to decide.
 *   A conversation that does not finish in time is closed as FAILED/TIMEOUT by a durable timer and the
 *   request goes on: a missing conversation never blocks a booking.
 *
 * Lines are produced one per call of the step endpoint, so each appears to the customer as it is
 * written. The model is called outside any transaction; the unique (talk, seq) key makes a repeated or
 * concurrent step harmless.
 * ---------------------------------------------------------------------------------------- */

interface TalkRow {
  talk_id: string;
  mae_result_id: string;
  jsr_id: string;
  customer_id: string;
  shop_id: string;
  status: 'OPEN' | 'DONE' | 'FAILED';
  raw_price_cents: number;
  distance_m: number;
  slot_start: Date;
  business_name: string;
  category: Category;
  sub_type: string;
  urgency_tier: string;
  location_zip: string;
  scope_narrative: string;
  budget_ceiling_cents: number | null;
  w_start: Date | null;
  w_end: Date | null;
  match_preferences: { min_performance_score?: number; min_jobs_completed?: number; notes?: string[] };
  pipeline_stage: string;
  current_mae_result_id: string | null;
  service_categories: string[];
  base_rate_cents_per_hr: number;
  minimum_job_value_cents: number;
  maximum_job_value_cents: number;
  service_radius_km: string;
  preferred_urgency_tiers: string[];
  license_numbers: Record<string, string> | null;
  availability_calendar: { timezone?: string } | null;
  performance_score: string;
  jobs_completed: number;
}

const TALK_SELECT = `
  SELECT t.talk_id, t.mae_result_id, t.jsr_id, t.customer_id, t.shop_id, t.status,
         c.raw_price_cents, c.distance_m, lower(c.available_slot) AS slot_start, s.business_name,
         j.category, j.sub_type, j.urgency_tier, j.location_zip, j.scope_narrative, j.budget_ceiling_cents,
         lower(j.availability_window) AS w_start, upper(j.availability_window) AS w_end, j.match_preferences, j.pipeline_stage, j.current_mae_result_id,
         a.service_categories, a.base_rate_cents_per_hr, a.minimum_job_value_cents, a.maximum_job_value_cents, a.service_radius_km, a.preferred_urgency_tiers,
         a.license_numbers, a.availability_calendar, a.performance_score, a.jobs_completed
  FROM agent_talks t
  JOIN mae_result_candidates c ON c.candidate_id = t.candidate_id
  JOIN shops s ON s.shop_id = t.shop_id
  JOIN shop_agents a ON a.shop_id = t.shop_id
  JOIN job_scope_records j ON j.jsr_id = t.jsr_id
  WHERE t.talk_id = $1`;

const dollars = (cents: number): string => `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const when = (d: Date, tz: string): string => {
  try {
    return new Date(d).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz, timeZoneName: 'short' }); // the zone is said: the reader may be in another one
  } catch {
    return new Date(d).toISOString().slice(0, 16).replace('T', ' ');
  }
};

/** Each agent's own facts. Nothing of the customer's budget or identity is placed on the shop's side. */
function buildFacts(r: TalkRow, notes: { topic: string; statement: string }[]): { job: TalkJob; shop: TalkShop } {
  const tz = r.availability_calendar?.timezone ?? 'America/Los_Angeles';
  const prefs = r.match_preferences ?? {};
  const requirements = [
    ...(prefs.min_performance_score ? [`a pro rated at least ${prefs.min_performance_score}/10`] : []),
    ...(prefs.min_jobs_completed ? [`at least ${prefs.min_jobs_completed} completed jobs`] : []),
    ...(prefs.notes ?? []),
  ];
  const licensed = Object.keys(r.license_numbers ?? {});
  return {
    job: {
      title: findSubType(r.category, r.sub_type)?.label ?? r.sub_type,
      description: r.scope_narrative,
      zip: r.location_zip,
      urgency: r.urgency_tier,
      window: r.w_start && r.w_end ? `${when(r.w_start, tz)} to ${when(r.w_end, tz)}` : null,
      budgetDollars: r.budget_ceiling_cents === null ? null : r.budget_ceiling_cents / 100,
      requirements,
    },
    shop: {
      name: r.business_name,
      rules: [
        `Trades: ${r.service_categories.join(', ')}`,
        `Hourly rate: ${dollars(r.base_rate_cents_per_hr)}`,
        `Takes jobs from ${dollars(r.minimum_job_value_cents)} to ${dollars(r.maximum_job_value_cents)}`,
        `Travels up to ${Number(r.service_radius_km)} km`,
        `Urgent (same-day) jobs: ${r.preferred_urgency_tiers.includes('T1') ? 'yes' : 'no'}`,
        ...(licensed.length ? [`Licence on file for: ${licensed.join(', ')}`] : []),
        `Platform record: rated ${Number(r.performance_score).toFixed(1)}/10, ${r.jobs_completed} completed job${r.jobs_completed === 1 ? '' : 's'}`,
      ],
      notes,
      slot: when(r.slot_start, tz),
      basePriceDollars: r.raw_price_cents / 100,
      distanceKm: r.distance_m / 1000,
    },
  };
}

/** One conversation per candidate of a new matching result. Called in the transaction that stores the result. */
export async function openTalks(deps: Deps, tx: Tx, now: Date, maeResultId: string): Promise<number> {
  if (!deps.config.talks.enabled) return 0;
  const r = await tx.query(
    `INSERT INTO agent_talks (mae_result_id, candidate_id, jsr_id, customer_id, shop_id, created_at)
     SELECT c.mae_result_id, c.candidate_id, m.jsr_id, j.customer_id, c.shop_id, $2
     FROM mae_result_candidates c JOIN mae_results m USING (mae_result_id) JOIN job_scope_records j ON j.jsr_id = m.jsr_id
     WHERE c.mae_result_id = $1 ORDER BY c.rank
     ON CONFLICT (candidate_id) DO NOTHING`,
    [maeResultId, now],
  );
  return r.rowCount ?? 0;
}

export interface TalkView {
  talk_id: string;
  shop_id: string;
  rank: number;
  business_name: string;
  status: 'OPEN' | 'DONE' | 'FAILED';
  status_reason: string | null;
  fit: TalkFit | null;
  summary: string | null;
  started_at: Date;
  finished_at: Date | null;
  messages: { seq: number; author: 'customer_agent' | 'shop_agent'; body: string; created_at: Date }[];
}

/** The conversations of one matching result, as the customer sees them (run in the customer's own context). */
export async function talksForResult(tx: Tx, maeResultId: string): Promise<TalkView[]> {
  const talks = await many<Omit<TalkView, 'messages'>>(
    tx,
    `SELECT t.talk_id, t.shop_id, c.rank, s.business_name, t.status, t.status_reason, t.fit, t.summary, t.created_at AS started_at, t.finished_at
     FROM agent_talks t JOIN mae_result_candidates c ON c.candidate_id = t.candidate_id JOIN shops s ON s.shop_id = t.shop_id
     WHERE t.mae_result_id = $1 ORDER BY c.rank`,
    [maeResultId],
  );
  if (talks.length === 0) return [];
  const lines = await many<{ talk_id: string; seq: number; author: 'customer_agent' | 'shop_agent'; body: string; created_at: Date }>(
    tx,
    'SELECT talk_id, seq, author, body, created_at FROM agent_talk_messages WHERE talk_id = ANY($1::uuid[]) ORDER BY talk_id, seq',
    [talks.map((t) => t.talk_id)],
  );
  return talks.map((t) => ({ ...t, messages: lines.filter((l) => l.talk_id === t.talk_id).map(({ seq, author, body, created_at }) => ({ seq, author, body, created_at })) }));
}

const isCurrent = (r: TalkRow): boolean => r.current_mae_result_id === r.mae_result_id && r.pipeline_stage === 'AWAITING_PRICING';

async function closeFailed(tx: Tx, now: Date, talkId: string, reason: 'TIMEOUT' | 'SUPERSEDED' | 'DISABLED'): Promise<void> {
  await tx.query("UPDATE agent_talks SET status = 'FAILED', status_reason = $2, finished_at = $3 WHERE talk_id = $1 AND status = 'OPEN'", [talkId, reason, now]);
  await audit(tx, SERVICE_CTX, now, { action: 'AGENT_TALK_FAILED', entityType: 'agent_talk', entityId: talkId, detail: { reason } });
}

/** Writes the next line of one conversation. Returns done=true when the conversation is over (for any reason). */
export async function stepTalk(deps: Deps, talkId: string): Promise<{ done: boolean; seq: number | null }> {
  const { clock, talker } = deps;
  const before = await withTx(SERVICE_CTX, async (tx) => {
    const r = await one<TalkRow>(tx, `${TALK_SELECT} FOR UPDATE OF t`, [talkId]);
    if (!r) throw notFound('conversation');
    if (r.status !== 'OPEN') return { done: true as const };
    const now = clock.now();
    if (!isCurrent(r)) {
      await closeFailed(tx, now, talkId, 'SUPERSEDED');
      return { done: true as const };
    }
    const history = await many<TalkLine & { seq: number }>(tx, 'SELECT seq, author, body FROM agent_talk_messages WHERE talk_id = $1 ORDER BY seq', [talkId]);
    const notes = await many<{ topic: string; statement: string }>(tx, 'SELECT topic, statement FROM shop_agent_knowledge WHERE shop_id = $1 AND retired_at IS NULL ORDER BY seq LIMIT 30', [r.shop_id]);
    const facts = buildFacts(r, notes);
    if (history.length === 0) {
      // the brief is the request itself, so it is written here, without a model
      await insertLine(tx, r, 1, 'customer_agent', talker.opening(facts.job), 'local', now);
      return { done: false as const, wrote: 1 };
    }
    return { done: false as const, r, facts, history: history.map(({ author, body }) => ({ author, body })) };
  });
  if (before.done) return { done: true, seq: null };
  if ('wrote' in before) return { done: false, seq: 1 };

  const { r, facts, history } = before;
  const seq = history.length + 1;
  const last = seq >= TALK_TURNS;
  let author: 'customer_agent' | 'shop_agent';
  let body: string;
  let source: TalkSource;
  let closing: { summary: string; fit: TalkFit } | null = null;
  if (seq % 2 === 0) {
    const { budgetDollars: _b, requirements: _r, ...jobForShop } = facts.job; // never handed to the shop's side
    void _b;
    void _r;
    ({ message: body, source } = await talker.shopReply({ job: jobForShop, shop: facts.shop, history }));
    author = 'shop_agent';
  } else if (!last) {
    ({ message: body, source } = await talker.followUp({ job: facts.job, shopName: facts.shop.name, history }));
    author = 'customer_agent';
  } else {
    const c = await talker.close({ job: facts.job, shopName: facts.shop.name, basePriceDollars: facts.shop.basePriceDollars, slot: facts.shop.slot, history });
    ({ message: body, source } = c);
    closing = { summary: c.summary, fit: c.fit };
    author = 'customer_agent';
  }

  return withTx(SERVICE_CTX, async (tx) => {
    const cur = await one<{ status: string }>(tx, 'SELECT status FROM agent_talks WHERE talk_id = $1 FOR UPDATE', [talkId]);
    if (!cur || cur.status !== 'OPEN') return { done: true, seq: null };
    const now = clock.now();
    await insertLine(tx, r, seq, author, body, source, now);
    if (!closing) return { done: false, seq };
    await tx.query("UPDATE agent_talks SET status = 'DONE', fit = $2, summary = $3, finished_at = $4 WHERE talk_id = $1", [talkId, closing.fit, closing.summary.slice(0, 400), now]);
    await audit(tx, SERVICE_CTX, now, { action: 'AGENT_TALK_FINISHED', entityType: 'agent_talk', entityId: talkId, detail: { fit: closing.fit, lines: seq, shop_id: r.shop_id, jsr_id: r.jsr_id } });
    await finishIfDecided(deps, tx, SERVICE_CTX, r.mae_result_id, r.jsr_id);
    return { done: true, seq };
  });
}

async function insertLine(tx: Tx, r: Pick<TalkRow, 'talk_id' | 'customer_id' | 'shop_id'>, seq: number, author: string, body: string, source: TalkSource, now: Date): Promise<void> {
  await tx.query(
    `INSERT INTO agent_talk_messages (talk_id, customer_id, shop_id, seq, author, body, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (talk_id, seq) DO NOTHING`,
    [r.talk_id, r.customer_id, r.shop_id, seq, author, body.slice(0, 1200), source, now],
  );
}

/**
 * Conversations that did not finish (the model or the agent service was unavailable) are closed after the
 * configured time and the request goes on to its proposal. Also closes conversations of requests that have
 * moved on, and everything open when the feature is switched off.
 */
export async function tickTalkTimeout(deps: Deps): Promise<number> {
  const { clock, config } = deps;
  return withTx(SERVICE_CTX, async (tx) => {
    const now = clock.now();
    const rows = await many<{ talk_id: string; mae_result_id: string; jsr_id: string; current: boolean; late: boolean }>(
      tx,
      `SELECT t.talk_id, t.mae_result_id, t.jsr_id,
              (j.current_mae_result_id = t.mae_result_id AND j.pipeline_stage = 'AWAITING_PRICING') AS current,
              (t.created_at <= $1) AS late
       FROM agent_talks t JOIN job_scope_records j ON j.jsr_id = t.jsr_id
       WHERE t.status = 'OPEN' FOR UPDATE OF t SKIP LOCKED`,
      [new Date(now.getTime() - config.talks.timeoutSeconds * 1000)],
    );
    const closed = new Map<string, string>();
    let n = 0;
    for (const r of rows) {
      const reason = !r.current ? 'SUPERSEDED' : !config.talks.enabled ? 'DISABLED' : r.late ? 'TIMEOUT' : null;
      if (!reason) continue;
      await closeFailed(tx, now, r.talk_id, reason);
      if (r.current) closed.set(r.mae_result_id, r.jsr_id);
      n++;
    }
    for (const [maeResultId, jsrId] of closed) await finishIfDecided(deps, tx, SERVICE_CTX, maeResultId, jsrId);
    return n;
  });
}

export function registerTalkRoutes(app: FastifyInstance, deps: Deps): void {
  /** The conversations the agent service has to run for a matching result. */
  app.get('/internal/talks/by-result/:mae_result_id', { preHandler: requireService }, async (req) =>
    withTx(SERVICE_CTX, async (tx) => ({
      talk_ids: (await many<{ talk_id: string }>(tx, "SELECT t.talk_id FROM agent_talks t JOIN mae_result_candidates c ON c.candidate_id = t.candidate_id WHERE t.mae_result_id = $1 AND t.status = 'OPEN' ORDER BY c.rank", [uuidParam(req, 'mae_result_id')])).map((t) => t.talk_id),
    })),
  );

  app.post('/internal/talks/:talk_id/step', { preHandler: requireService }, async (req) => stepTalk(deps, uuidParam(req, 'talk_id')));

  /** What this shop's agent has said on its behalf: its latest conversations, without anything that identifies the customer. */
  app.get('/v1/shop/agent/talks', { preHandler: requireRole('shop') }, async (req) =>
    // read with the service context (the request row itself is not the shop's to read) and filtered to this shop
    withTx(SERVICE_CTX, async (tx) => {
      const talks = await many<{ talk_id: string; status: string; fit: string | null; started_at: Date; finished_at: Date | null; category: Category; sub_type: string; location_zip: string; rank: number }>(
        tx,
        `SELECT t.talk_id, t.status, t.fit, t.created_at AS started_at, t.finished_at, j.category, j.sub_type, j.location_zip, c.rank
         FROM agent_talks t JOIN job_scope_records j ON j.jsr_id = t.jsr_id JOIN mae_result_candidates c ON c.candidate_id = t.candidate_id
         WHERE t.shop_id = $1 ORDER BY t.created_at DESC LIMIT 20`,
        [ctxOf(req).shopId],
      );
      const lines = talks.length
        ? await many<{ talk_id: string; seq: number; author: string; body: string; created_at: Date }>(tx, 'SELECT talk_id, seq, author, body, created_at FROM agent_talk_messages WHERE talk_id = ANY($1::uuid[]) ORDER BY talk_id, seq', [talks.map((t) => t.talk_id)])
        : [];
      return {
        items: talks.map(({ category, sub_type, location_zip, ...t }) => ({
          ...t,
          job: findSubType(category, sub_type)?.label ?? sub_type,
          zip: location_zip,
          messages: lines.filter((l) => l.talk_id === t.talk_id).map(({ seq, author, body, created_at }) => ({ seq, author, body, created_at })),
        })),
      };
    }),
  );
}
