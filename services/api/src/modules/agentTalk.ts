import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEMO_ZIP_CENTROIDS,
  EMPTY_SHOP_UPDATE,
  KNOWLEDGE_TOPIC_LABEL,
  ONLY_FOUR_TRADES,
  SHOP_AGENT_DEFAULTS,
  applyCustomerBrief,
  applyKnowledge,
  knowledgeCoverage,
  openKnowledgeQuestions,
  applyShopTraining,
  completeShopConfig,
  customerBriefQuestions,
  describeShopAgent,
  describeShopDraft,
  isForgetRequest,
  isSkipAnswer,
  mentionsOtherTrade,
  parseForget,
  shopAgentEditableSchema,
  shopFirstSaveQuestions,
  type Category,
  type CustomerDraft,
  type KnowledgeStatement,
  type ShopAgentEditable,
  type ShopDraft,
} from '@fixerity/domain';
import { ctxOf, parse, requireRole, uuidParam, type Deps } from '../app.js';
import { many, one, withTx, type Ctx } from '../lib/db.js';
import { notFound } from '../lib/errors.js';
import { audit } from '../lib/events.js';
import { GeocodeError, FIXTURE_ADDRESSES } from '../lib/geocoder.js';

/* ------------------------------------------------------------------------------------------
 * Conversational agents (owner decision, 2026-11-26).
 *
 * A shop owner trains the shop's agent, and a customer briefs their agent, by talking to it. Each
 * message is interpreted (language model, or the keyword interpreter), merged by pure domain code,
 * and then saved through the SAME endpoints a hand-made request would use (PATCH /v1/shop/agent,
 * POST /v1/intents), called in-process with the caller's own token. So every validation,
 * authorization rule, audit entry and event is exactly the existing one; this module adds no second
 * way to write a record. The reply is composed here from what was actually saved.
 * ---------------------------------------------------------------------------------------- */

const messageBody = z.object({ message: z.string().trim().min(1).max(2000) }).strict();

interface MessageRow {
  message_id: string;
  author: 'user' | 'agent';
  body: string;
  state: Record<string, unknown> | null;
  thread_id: string;
  created_at: Date;
}

const publicMessage = (m: MessageRow) => ({ message_id: m.message_id, author: m.author, body: m.body, created_at: m.created_at });

const EDITABLE_KEYS = Object.keys(shopAgentEditableSchema.shape) as (keyof ShopAgentEditable)[];
const editableFrom = (agent: Record<string, unknown>): ShopAgentEditable => Object.fromEntries(EDITABLE_KEYS.map((k) => [k, agent[k]])) as ShopAgentEditable;

const paragraphs = (...parts: (string | null | undefined | false)[]): string => parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '').join('\n\n');
const bullets = (items: string[]): string => items.map((i) => `• ${i}`).join('\n');

const SHOP_GREETING =
  'Hi, I am your Fixerity agent. I find jobs for you, answer customers’ agents and book work into your free hours — you never fill in a form.\n\nJust tell me how you work, in your own words. For example: “I’m a plumber in 98101. I don’t do repairs, only new installations. My minimum job is $500. I only work in my zip code, no evenings or weekends.”';
const CUSTOMER_GREETING =
  'Hi, I am your Fixerity agent. Tell me what you need and what matters to you, in your own words, and I will talk to the agents of the pros near you and bring back the best match.\n\nFor example: “My kitchen sink is leaking at 100 Demo Way, Seattle, WA 98101. My budget is $300 and I want someone rated at least 4.5 out of 5 with at least 5 jobs done.”';

export function registerAgentTalkRoutes(app: FastifyInstance, deps: Deps): void {
  const { clock } = deps;

  /** Calls another route of this API in-process as the same caller. */
  const call = async (req: FastifyRequest, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown): Promise<{ ok: boolean; status: number; body: any }> => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: req.headers.authorization ?? '', ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID(), 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    let body: any = null;
    try {
      body = res.json();
    } catch {
      body = null;
    }
    return { ok: res.statusCode < 400, status: res.statusCode, body };
  };
  const errorText = (r: { body: any }): string => {
    const e = r.body?.error ?? {};
    const details = Array.isArray(e.details) ? e.details.map((d: unknown) => (typeof d === 'string' ? d : ((d as { message?: string }).message ?? ''))).filter(Boolean) : [];
    return details.length ? `${e.message ?? 'that could not be saved'} (${details.join('; ')})` : (e.message ?? 'that could not be saved');
  };

  const store = async (ctx: Ctx, row: { scope: 'shop' | 'customer'; threadId: string; author: 'user' | 'agent'; body: string; state?: unknown; jsrId?: string | null }): Promise<void> => {
    await withTx(ctx, (tx) =>
      tx.query('INSERT INTO agent_messages (scope, shop_id, customer_id, thread_id, author, body, state, jsr_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
        row.scope,
        row.scope === 'shop' ? ctx.shopId : null,
        row.scope === 'customer' ? ctx.customerId : null,
        row.threadId,
        row.author,
        row.body.slice(0, 4000),
        row.state === undefined ? null : JSON.stringify(row.state),
        row.jsrId ?? null,
        clock.now(),
      ]),
    );
  };

  /* ------------------------------------ shop: train the agent ------------------------------------ */

  const shopMessages = (ctx: Ctx): Promise<MessageRow[]> =>
    withTx(ctx, (tx) => many<MessageRow>(tx, 'SELECT message_id, author, body, state, thread_id, created_at FROM (SELECT * FROM agent_messages WHERE shop_id = $1 ORDER BY seq DESC LIMIT 200) m ORDER BY seq', [ctx.shopId]));

  const shopStatus = (view: any): string => {
    if (!view.configured) return '';
    if (view.agent.active) return 'I am live: these rules apply to every job from now on.';
    const blockers: string[] = view.activation_blockers ?? [];
    return blockers.length
      ? `I am set up and waiting for Fixerity to finish its checks before I go live:\n${bullets(blockers)}`
      : 'I am set up. Fixerity is doing a final check and then I go live.';
  };

  /* What the agent knows beyond its fixed rules (shop_agent_knowledge), and the questions it has been told to skip. */
  type KnowledgeRow = KnowledgeStatement & { knowledge_id: string };
  const shopKnowledge = (ctx: Ctx): Promise<KnowledgeRow[]> =>
    withTx(ctx, (tx) => many<KnowledgeRow>(tx, 'SELECT knowledge_id, topic, trade, statement FROM shop_agent_knowledge WHERE shop_id = $1 AND retired_at IS NULL ORDER BY seq', [ctx.shopId]));
  const skippedQuestions = async (ctx: Ctx): Promise<string[]> =>
    (await withTx(ctx, (tx) => many<{ k: string }>(tx, "SELECT DISTINCT state->>'skipped' AS k FROM agent_messages WHERE shop_id = $1 AND state->>'skipped' IS NOT NULL", [ctx.shopId]))).map((r) => r.k);
  const SKIP_CHIP = 'Skip this question';

  const shopView = async (req: FastifyRequest) => {
    const ctx = ctxOf(req);
    const view = (await call(req, 'GET', '/v1/shop/agent')).body;
    const rows = await shopMessages(ctx);
    const draft = (rows.filter((m) => m.author === 'agent').at(-1)?.state?.draft as ShopDraft | undefined) ?? null;
    const questions = view.configured ? [] : shopFirstSaveQuestions(draft ?? { config: {} });
    const knowledge = await shopKnowledge(ctx);
    const trades = (view.agent?.service_categories ?? []) as Category[];
    // Once the fixed rules exist, the agent asks about the rest, one question at a time.
    const open = view.configured ? openKnowledgeQuestions(trades, knowledge, await skippedQuestions(ctx)) : [];
    // the skip chip is offered only for a question the agent has actually put to the owner
    const lastAsked = rows.filter((m) => m.author === 'agent').at(-1)?.state?.asked;
    const asking = open.find((q) => q.key === lastAsked) ?? null;
    return {
      greeting: SHOP_GREETING,
      messages: rows.map(publicMessage),
      configured: view.configured as boolean,
      active: Boolean(view.agent?.active),
      // before the first save, the rules stated so far are shown as they are learned
      rules: view.configured ? describeShopAgent(editableFrom(view.agent)) : draft ? describeShopDraft(draft) : [],
      knowledge: knowledge.map((k) => ({ knowledge_id: k.knowledge_id, topic: k.topic, topic_label: KNOWLEDGE_TOPIC_LABEL[k.topic], trade: k.trade, statement: k.statement })),
      knowledge_coverage: view.configured ? knowledgeCoverage(trades, knowledge) : { covered: 0, total: 0 },
      activation_blockers: (view.activation_blockers ?? []) as string[],
      next_question: view.configured ? ((asking ?? open[0])?.question ?? null) : (questions[0]?.question ?? null),
      suggestions: view.configured ? (asking ? [SKIP_CHIP] : []) : questions[0]?.field === 'base_location' ? Object.entries(DEMO_ZIP_CENTROIDS).slice(0, 4).map(([zip, z]) => `${zip} (${z.place})`) : [],
      interpreter: deps.interpreter.name,
    };
  };

  app.get('/v1/shop/agent/training', { preHandler: requireRole('shop') }, async (req) => shopView(req));

  /** The owner removes something the agent noted (a correction is: remove it, then say it again). */
  app.delete('/v1/shop/agent/knowledge/:knowledge_id', { preHandler: requireRole('shop') }, async (req) => {
    const id = uuidParam(req, 'knowledge_id');
    const ctx = ctxOf(req);
    const now = clock.now();
    await withTx(ctx, async (tx) => {
      const row = await one<{ topic: string }>(tx, 'UPDATE shop_agent_knowledge SET retired_at = $3 WHERE knowledge_id = $1 AND shop_id = $2 AND retired_at IS NULL RETURNING topic', [id, ctx.shopId, now]);
      if (!row) throw notFound('note');
      await audit(tx, ctx, now, { action: 'SHOP_AGENT_KNOWLEDGE_REMOVED', entityType: 'shop_agent_knowledge', entityId: id, detail: { topic: row.topic } });
    });
    return shopView(req);
  });

  app.post('/v1/shop/agent/training', { preHandler: requireRole('shop') }, async (req) => {
    const { message } = parse(messageBody, req.body);
    const ctx = ctxOf(req);
    const threadId = ctx.shopId!;
    const before = (await call(req, 'GET', '/v1/shop/agent')).body;
    const current: ShopAgentEditable | null = before.configured ? editableFrom(before.agent) : null;
    const rows = await shopMessages(ctx);
    const previousDraft = current ? null : ((rows.filter((m) => m.author === 'agent').at(-1)?.state?.draft as ShopDraft | undefined) ?? null);
    // The question the agent asked last, when it is still open: this message may be its answer.
    const knownBefore = await shopKnowledge(ctx);
    const skippedBefore = await skippedQuestions(ctx);
    const lastAsked = rows.filter((m) => m.author === 'agent').at(-1)?.state?.asked as string | undefined;
    const pending = current ? (openKnowledgeQuestions(current.service_categories, knownBefore, skippedBefore).find((q) => q.key === lastAsked) ?? null) : null;
    await store(ctx, { scope: 'shop', threadId, author: 'user', body: message });

    // "Skip" is decided here, not by the interpreter: a model shown the question may answer it itself.
    const { update, source } =
      pending && isSkipAnswer(message)
        ? { update: { ...EMPTY_SHOP_UPDATE, unsupported: [], knowledge: [], forget_notes: [] }, source: 'local-keyword' as const }
        : await deps.interpreter.shop({
            text: message,
            knownTrades: current?.service_categories ?? previousDraft?.config.service_categories ?? [],
            pendingQuestion: pending?.question ?? null,
            heldNotes: knownBefore.map((k) => `[${KNOWLEDGE_TOPIC_LABEL[k.topic]}${k.trade ? `, ${k.trade}` : ''}] ${k.statement}`),
            // the conversation so far and the rules already held, so a short follow-up is understood in context
            history: rows.map((m) => ({ author: m.author, body: m.body })),
            knownRules: (current ? describeShopAgent(current) : previousDraft ? describeShopDraft(previousDraft) : []).map((r) => `${r.label}: ${r.value}`),
          });
    // An answer about one trade ("furnaces and heat pumps") is not a decision to drop the others:
    // while a question is open, trades can be added but not narrowed.
    if (pending && current && update.service_categories?.every((c) => current.service_categories.includes(c))) update.service_categories = null;
    const outcome = applyShopTraining(update, current, previousDraft);
    const declined = [...outcome.declined];
    let learned = outcome.learned;
    let justCreated = false;
    let saveFailed: string | null = null;

    if (current) {
      if (Object.keys(outcome.patch).length) {
        const r = await call(req, 'PATCH', '/v1/shop/agent', outcome.patch);
        if (!r.ok) {
          saveFailed = errorText(r);
          learned = [];
        }
      }
    } else if (shopFirstSaveQuestions(outcome.draft).length === 0) {
      const r = await call(req, 'PATCH', '/v1/shop/agent', completeShopConfig(outcome.draft));
      if (r.ok) justCreated = true;
      else saveFailed = errorText(r);
    }

    // Everything after the rules is automatic: payout account and the request for Fixerity's checks.
    const automatic: string[] = [];
    if (justCreated) {
      const payout = await call(req, 'POST', '/v1/shop/payout-account', {});
      if (payout.ok) automatic.push('opened your payout account so you can be paid');
      const activation = await call(req, 'POST', '/v1/shop/agent/request-activation', {});
      if (activation.ok) automatic.push('asked Fixerity to verify your details');
    }

    // What the owner said beyond the fixed rules is kept as notes the agent answers other agents from.
    const noRule = outcome.learned.length === 0 && outcome.declined.length === 0 && Object.keys(outcome.patch).length === 0;
    // Notes are corrected the way they are made: by saying so. The owner asks the agent to forget
    // one (or says something that replaces it) and the old row is retired.
    // The model's own choice to drop a note is honoured only when the owner asked to forget something,
    // or stated a new note on the same topic that replaces it. Otherwise an unrelated message (a
    // licence number, say) could silently erase what the agent had learned.
    const askedToForget = isForgetRequest(message);
    const byModel = update.forget_notes.map((n) => n - 1).filter((i) => i >= 0 && i < knownBefore.length && (askedToForget || update.knowledge.some((k) => k.topic === knownBefore[i]!.topic)));
    const forgetIdx = [...new Set([...byModel, ...parseForget(message, knownBefore)])].filter((i) => i >= 0 && i < knownBefore.length);
    const forgotten = forgetIdx.map((i) => knownBefore[i]!);
    const held = knownBefore.filter((_, i) => !forgetIdx.includes(i));
    if (forgotten.length) {
      const now = clock.now();
      await withTx(ctx, async (tx) => {
        await tx.query('UPDATE shop_agent_knowledge SET retired_at = $3 WHERE shop_id = $1 AND knowledge_id = ANY($2::uuid[]) AND retired_at IS NULL', [ctx.shopId, forgotten.map((k) => k.knowledge_id), now]);
        await audit(tx, ctx, now, { action: 'SHOP_AGENT_KNOWLEDGE_REMOVED', entityType: 'shop', entityId: ctx.shopId ?? null, detail: { topics: forgotten.map((k) => k.topic), by: 'conversation' } });
      });
    }
    // A request to forget is never itself taken for a note (the keyword interpreter cannot tell; a model can add the corrected fact).
    const forgetting = isForgetRequest(message);
    const notes = applyKnowledge({ stated: forgetting && source !== 'openai' ? [] : update.knowledge, existing: held, pending, message, nothingElseLearned: noRule && forgotten.length === 0 && !forgetting });
    if (forgetting && forgotten.length === 0 && noRule) declined.push('I do not hold a note like that, so there was nothing to forget.');
    // Only the platform's four trades: anything said about another one is refused, never stored.
    if (!notes.otherTrade && mentionsOtherTrade(message) && update.unsupported.length === 0) declined.push(ONLY_FOUR_TRADES);
    learned = [...learned, ...forgotten.map((k) => `I no longer hold this note: “${k.statement}”`)];
    if (notes.add.length) {
      const now = clock.now();
      await withTx(ctx, async (tx) => {
        for (const k of notes.add) await tx.query('INSERT INTO shop_agent_knowledge (shop_id, topic, trade, statement, created_at) VALUES ($1,$2,$3,$4,$5)', [ctx.shopId, k.topic, k.trade, k.statement, now]);
        await audit(tx, ctx, now, { action: 'SHOP_AGENT_KNOWLEDGE_ADDED', entityType: 'shop', entityId: ctx.shopId ?? null, detail: { topics: notes.add.map((k) => k.topic) } });
      });
    }
    learned = [...learned, ...notes.learned];
    declined.push(...notes.declined);

    const after = (await call(req, 'GET', '/v1/shop/agent')).body;
    const questions = after.configured ? [] : shopFirstSaveQuestions(outcome.draft);
    // The agent's next question about how the owner works (only once the fixed rules exist).
    const openNow = after.configured ? openKnowledgeQuestions(after.agent.service_categories as Category[], [...held, ...notes.add], [...skippedBefore, ...(notes.skipped ? [notes.skipped] : [])]) : [];
    const ask = openNow[0] ?? null;
    const interviewStarted = rows.some((m) => typeof m.state?.asked === 'string');
    const nothing = learned.length === 0 && declined.length === 0 && !saveFailed && !notes.skipped;
    const D = SHOP_AGENT_DEFAULTS;
    // Only the defaults that were really applied (the owner may have set some of these already).
    const said = outcome.draft.config;
    const usedDefaults = [
      !said.availability_calendar && `${D.day_start}–${D.day_end} on weekdays`,
      said.base_rate_cents_per_hr === undefined && `$${D.base_rate_cents_per_hr / 100} an hour`,
      said.service_radius_km === undefined && `jobs within ${D.service_radius_km} km`,
      said.minimum_job_value_cents === undefined && 'no minimum job size',
    ].filter((x): x is string => typeof x === 'string');
    const reply = paragraphs(
      learned.length > 0 && `Got it. From now on:\n${bullets(learned)}`,
      declined.length > 0 && `${learned.length ? 'A few things I could not take on' : 'I could not take that on'}:\n${bullets(declined)}`,
      saveFailed && `I could not save that: ${saveFailed}.`,
      notes.skipped && 'No problem, I left that one out.',
      nothing && (after.configured ? 'I did not find a rule in that. You can tell me things like the trades you take, your smallest job, how far you travel, or the days and hours you work.' : 'I did not catch that.'),
      justCreated &&
        `That is everything I need to start.${usedDefaults.length ? ` For what you did not mention I used standard settings — ${usedDefaults.join(', ')} — and you can change any of them just by telling me.` : ''}${automatic.length ? ` I have also ${automatic.join(' and ')}.` : ''}`,
      !after.configured && questions[0] && questions[0].question,
      after.configured && shopStatus(after),
      ask && (interviewStarted ? ask.question : `So I can answer customers’ agents properly, I have a few questions about how you work. Answer in your own words, or skip any of them.\n\n${ask.question}`),
      !ask && pending && (notes.add.length > 0 || notes.skipped) && 'That covers everything I wanted to ask. You can tell me more about how you work at any time.',
    );
    await store(ctx, { scope: 'shop', threadId, author: 'agent', body: reply, state: { draft: after.configured ? null : outcome.draft, update, source, ...(ask ? { asked: ask.key } : {}), ...(notes.skipped ? { skipped: notes.skipped } : {}) } });
    return shopView(req);
  });

  /* ------------------------------------ customer: brief the agent ------------------------------------ */

  /** The open thread: messages not yet turned into a request. */
  const customerThread = (ctx: Ctx): Promise<MessageRow[]> =>
    withTx(ctx, (tx) => many<MessageRow>(tx, 'SELECT message_id, author, body, state, thread_id, created_at FROM agent_messages WHERE customer_id = $1 AND jsr_id IS NULL ORDER BY seq', [ctx.customerId]));

  const draftOf = (rows: MessageRow[]): CustomerDraft | null => (rows.filter((m) => m.author === 'agent').at(-1)?.state?.draft as CustomerDraft | undefined) ?? null;

  const draftSummary = (d: CustomerDraft | null): { label: string; value: string }[] => {
    if (!d) return [];
    const out: { label: string; value: string }[] = [];
    if (d.job_description) out.push({ label: 'The job', value: d.job_description });
    if (d.address) out.push({ label: 'Where', value: d.address });
    if (d.budget_cents) out.push({ label: 'Budget', value: `$${(d.budget_cents / 100).toLocaleString('en-US')}` });
    if (d.urgency) out.push({ label: 'When', value: d.urgency === 'T1' ? 'Within 24 hours' : d.urgency === 'T2' ? 'In 1–2 days' : 'In 2–3 days' });
    if (d.preferences.min_performance_score !== undefined) out.push({ label: 'Minimum rating', value: `${d.preferences.min_performance_score / 2} out of 5` });
    if (d.preferences.min_jobs_completed !== undefined) out.push({ label: 'Experience', value: `At least ${d.preferences.min_jobs_completed} completed jobs` });
    for (const n of d.preferences.notes ?? []) out.push({ label: 'Note', value: n });
    return out;
  };

  const customerView = async (req: FastifyRequest, extra: { jsr_id?: string | null } = {}) => {
    const rows = await customerThread(ctxOf(req));
    const draft = draftOf(rows);
    const questions = customerBriefQuestions(draft ?? { preferences: {} });
    return {
      greeting: CUSTOMER_GREETING,
      messages: rows.map(publicMessage),
      understood: draftSummary(draft),
      next_question: rows.length ? (questions[0]?.question ?? null) : null,
      suggestions: questions[0]?.field === 'address' && rows.length ? FIXTURE_ADDRESSES.map((a) => a.address) : [],
      jsr_id: extra.jsr_id ?? null,
      interpreter: deps.interpreter.name,
    };
  };

  app.get('/v1/customer/agent/brief', { preHandler: requireRole('customer') }, async (req) => customerView(req));

  /** Resolves what the customer said about the place into something the intake endpoint accepts. */
  const locate = async (draft: CustomerDraft): Promise<{ address: string; lat?: number; lng?: number } | null> => {
    const address = draft.address;
    if (!address) return null;
    try {
      const g = await deps.geocoder.resolve({ address }, 2);
      return { address: g.address, lat: g.lat, lng: g.lng };
    } catch (e) {
      if (!(e instanceof GeocodeError)) throw e;
    }
    const zip = /\b(\d{5})\b(?!.*\b\d{5}\b)/.exec(address)?.[1] ?? draft.zip;
    const centre = zip ? DEMO_ZIP_CENTROIDS[zip] : undefined;
    if (!centre || !zip) return null;
    return { address: address.includes(zip) ? address : `${address}, ${zip}`, lat: centre.lat, lng: centre.lng };
  };

  app.post('/v1/customer/agent/brief', { preHandler: requireRole('customer') }, async (req) => {
    const { message } = parse(messageBody, req.body);
    const ctx = ctxOf(req);
    const rows = await customerThread(ctx);
    const threadId = rows[0]?.thread_id ?? randomUUID();
    const previous = draftOf(rows);
    await store(ctx, { scope: 'customer', threadId, author: 'user', body: message });

    const { update, source } = await deps.interpreter.customer({
      text: message,
      hasDescription: Boolean(previous?.job_description),
      history: rows.map((m) => ({ author: m.author, body: m.body })),
      understood: draftSummary(previous).map((r) => `${r.label}: ${r.value}`),
    });
    const outcome = applyCustomerBrief(update, previous);
    const { draft } = outcome;
    const declined = [...outcome.declined];
    let learned = outcome.learned;

    let location: Awaited<ReturnType<typeof locate>> = null;
    if (draft.address) {
      location = await locate(draft);
      if (!location) {
        learned = learned.filter((l) => !l.startsWith('Where:'));
        declined.push(`I could not place “${draft.address}” inside the area Fixerity serves. In this demo, use one of the suggested addresses, or an address with one of these ZIP codes: ${Object.keys(DEMO_ZIP_CENTROIDS).join(', ')}.`);
        delete draft.address;
      } else {
        draft.address = location.address;
      }
    }

    const questions = customerBriefQuestions(draft);
    let jsrId: string | null = null;
    let created: any = null;
    let failed: string | null = null;
    if (questions.length === 0 && location) {
      const notes = draft.preferences.notes ?? [];
      const description = `${draft.job_description!}${notes.length ? ` ${notes.join(' ')}` : ''}`.slice(0, deps.config.ca.maxInputChars - 10);
      const r = await call(req, 'POST', '/v1/intents', {
        raw_description: description,
        location,
        ...(draft.budget_cents ? { budget_ceiling_cents: draft.budget_cents } : {}),
        ...(draft.urgency ? { urgency_tier: draft.urgency } : {}),
        match_preferences: draft.preferences,
      });
      if (r.ok) {
        created = r.body;
        jsrId = created.jsr_id as string;
      } else {
        failed = errorText(r);
      }
    }

    const stage = created?.pipeline?.stage as string | undefined;
    const cls = created?.classification;
    const reply = paragraphs(
      learned.length > 0 && `Understood:\n${bullets(learned)}`,
      declined.length > 0 && `${learned.length ? 'Some things work differently on Fixerity' : 'About that'}:\n${bullets(declined)}`,
      learned.length === 0 && declined.length === 0 && !created && 'I did not catch that.',
      failed && `I could not start the search: ${failed}.`,
      !created && !failed && questions[0] && questions[0].question,
      created &&
        (stage === 'QUEUED_FOR_MATCHING'
          ? `That is all I need. I filed this as ${cls?.sub_type_label ?? cls?.category ?? 'your job'} and I am now asking the agents of every suitable pro near ${created.location?.zip ?? 'you'} — checking their trade, distance, free time, job size${draft.preferences.min_performance_score !== undefined || draft.preferences.min_jobs_completed !== undefined ? ', and the rating and experience you asked for' : ''}. I will show you the best match with a firm price before anything is booked.`
          : stage === 'CLARIFYING'
            ? 'That is nearly all I need. I have one quick question so I ask the right kind of pro — it is on the next screen.'
            : 'I have what you told me, but I am not sure which kind of pro this needs, so a person at Fixerity will check it (usually within 15 minutes) and then I start the search.'),
    );
    await store(ctx, { scope: 'customer', threadId, author: 'agent', body: reply, state: { draft: created ? null : draft, update, source }, jsrId });
    if (jsrId) {
      // The brief is done: close the thread so the next conversation starts fresh.
      await withTx(ctx, (tx) => tx.query('UPDATE agent_messages SET jsr_id = $2 WHERE customer_id = $1 AND thread_id = $3 AND jsr_id IS NULL', [ctx.customerId, jsrId, threadId]));
      const closed = await withTx(ctx, (tx) => many<MessageRow>(tx, 'SELECT message_id, author, body, state, thread_id, created_at FROM agent_messages WHERE customer_id = $1 AND thread_id = $2 ORDER BY seq', [ctx.customerId, threadId]));
      return { greeting: CUSTOMER_GREETING, messages: closed.map(publicMessage), understood: draftSummary(draft), next_question: null, suggestions: [], jsr_id: jsrId, interpreter: deps.interpreter.name };
    }
    return customerView(req);
  });

  /** The conversation that produced a request (shown on the request page). */
  app.get('/v1/intents/:jsr_id/brief', { preHandler: requireRole('customer') }, async (req) => {
    const id = z.string().uuid().parse((req.params as { jsr_id?: string }).jsr_id);
    const ctx = ctxOf(req);
    const rows = await withTx(ctx, async (tx) => {
      const own = await one(tx, 'SELECT 1 FROM job_scope_records WHERE jsr_id = $1 AND customer_id = $2', [id, ctx.customerId]);
      if (!own) return [];
      return many<MessageRow>(tx, 'SELECT message_id, author, body, state, thread_id, created_at FROM agent_messages WHERE customer_id = $1 AND jsr_id = $2 ORDER BY seq', [ctx.customerId, id]);
    });
    return { messages: rows.map(publicMessage) };
  });
}
