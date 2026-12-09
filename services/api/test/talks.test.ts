import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTalker, localTalker, type TalkJob, type TalkShop } from '@fixerity/customer-agent';
import { advance, ALL_AGENTS, approveNeutral, newCustomer, pump, SEATTLE, seedWorld, serviceApi, startTestApp, submitIntent, tick, type TestApp, type World } from './helpers.js';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
  (t.deps.config.talks as { enabled: boolean }).enabled = true;
});
afterAll(async () => {
  (t.deps.config.talks as { enabled: boolean }).enabled = false;
  await t.stop();
});

const setAdvisory = (on: boolean) => {
  (t.deps.config.yia as { advisoryMode: boolean }).advisoryMode = on;
};
const WITHOUT_TALKS = ALL_AGENTS.filter((a) => a.name !== 'shop-agent');
const detail = async (c: { get: (p: string) => Promise<any> }, jsrId: string) => (await c.get(`/v1/intents/${jsrId}`)).body;

describe('agent-to-agent conversations', () => {
  it('the customer\'s agent talks with the agents of the top three shops, five lines each, before any proposal', async () => {
    const a = await newCustomer(t);
    const r = await submitIntent(t, a.client, 'My kitchen sink is leaking', { budget_ceiling_cents: 43700, match_preferences: { notes: ['the plumber brings the parts'] } });
    const v = await detail(a.client, r.body.jsr_id);
    expect(v.pipeline.stage).toBe('AWAITING_PRICING'); // advisory pricing: nothing has been proposed yet
    expect(v.talks).toHaveLength(3);
    expect(v.talks.map((x: any) => x.rank)).toEqual([1, 2, 3]);
    expect(v.talks.map((x: any) => x.shop_id).sort()).toEqual(v.matching.candidates.map((c: any) => c.shop_id).sort());
    for (const talk of v.talks) {
      expect(talk).toMatchObject({ status: 'DONE', status_reason: null });
      expect(['GOOD', 'OK', 'CONCERN']).toContain(talk.fit);
      expect(talk.summary).toContain(talk.business_name);
      expect(talk.messages.map((m: any) => m.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(talk.messages.map((m: any) => m.author)).toEqual(['customer_agent', 'shop_agent', 'customer_agent', 'shop_agent', 'customer_agent']);
      // the brief carries the job and what the customer asked about; never the budget or the street address
      expect(talk.messages[0].body).toContain('the plumber brings the parts');
      const said = talk.messages.map((m: any) => m.body).join(' ');
      expect(said).not.toContain('437');
      expect(said).not.toContain('100 Demo Way');
      // the shop's agent states the base price the engine computed for it
      const cand = v.matching.candidates.find((c: any) => c.shop_id === talk.shop_id);
      expect(talk.messages[1].body).toContain(`$${(cand.raw_price_cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
    }
    // only the three ranked shops were talked to
    const n = await t.admin.query('SELECT count(*)::int AS n FROM agent_talks WHERE jsr_id = $1', [r.body.jsr_id]);
    expect(n.rows[0].n).toBe(3);
    const audits = await t.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'AGENT_TALK_FINISHED' AND detail->>'jsr_id' = $1", [r.body.jsr_id]);
    expect(audits.rows[0].n).toBe(3);

    // the conversation changes nothing about the proposal: Operations decides the price and the top candidate is proposed
    await approveNeutral(t, w, r.body.jsr_id);
    const after = await detail(a.client, r.body.jsr_id);
    expect(after.pipeline.stage).toBe('PROPOSAL_PENDING');
    const p = (await a.client.get(`/v1/proposals/${after.current_proposal_id}`)).body;
    expect(p.shop_id).toBe(v.matching.candidates[0].shop_id);
    expect(after.talks).toHaveLength(3); // still shown beside the proposal
  });

  it('the proposal waits for the conversations, and is released when they finish', async () => {
    setAdvisory(false);
    try {
      const a = await newCustomer(t);
      const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: SEATTLE });
      await pump(t, { agents: WITHOUT_TALKS }); // matched and priced automatically, but nobody has run the conversations
      let v = await detail(a.client, r.body.jsr_id);
      expect(v.pipeline.stage).toBe('AWAITING_PRICING');
      expect(v.current_proposal_id).toBeNull();
      expect(v.talks.map((x: any) => x.status)).toEqual(['OPEN', 'OPEN', 'OPEN']);
      const priced = await t.admin.query("SELECT count(*)::int AS n FROM pricing_decisions d JOIN mae_results m USING (mae_result_id) WHERE m.jsr_id = $1 AND d.status = 'DECIDED'", [r.body.jsr_id]);
      expect(priced.rows[0].n).toBe(3);

      // run two of the three conversations: still waiting
      const api = serviceApi(t, 'shop-agent');
      const ids: string[] = v.talks.map((x: any) => x.talk_id);
      for (const id of ids.slice(0, 2)) for (let i = 0; i < 8 && !((await api.post(`/internal/talks/${id}/step`)) as any).done; i++);
      await pump(t, { agents: WITHOUT_TALKS });
      v = await detail(a.client, r.body.jsr_id);
      expect(v.talks.map((x: any) => x.status)).toEqual(['DONE', 'DONE', 'OPEN']);
      expect(v.current_proposal_id).toBeNull();

      // each call writes exactly one line; a finished conversation ignores further calls
      const third = ids[2]!;
      for (let seq = 1; seq <= 5; seq++) expect(await api.post(`/internal/talks/${third}/step`)).toEqual({ done: seq === 5, seq });
      expect(await api.post(`/internal/talks/${third}/step`)).toEqual({ done: true, seq: null });
      await pump(t, { agents: WITHOUT_TALKS });
      v = await detail(a.client, r.body.jsr_id);
      expect(v.pipeline.stage).toBe('PROPOSAL_PENDING');
      expect((await t.admin.query('SELECT count(*)::int AS n FROM contract_proposals WHERE jsr_id = $1', [r.body.jsr_id])).rows[0].n).toBe(1);
      expect((await t.admin.query('SELECT count(*)::int AS n FROM agent_talk_messages m JOIN agent_talks k USING (talk_id) WHERE k.jsr_id = $1', [r.body.jsr_id])).rows[0].n).toBe(15);
    } finally {
      setAdvisory(true);
    }
  });

  it('two calls for the same line at once write it once', async () => {
    const a = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: SEATTLE });
    await pump(t, { agents: WITHOUT_TALKS });
    const id = (await detail(a.client, r.body.jsr_id)).talks[0].talk_id as string;
    const api = serviceApi(t, 'shop-agent');
    await api.post(`/internal/talks/${id}/step`); // the brief
    await Promise.all([api.post(`/internal/talks/${id}/step`), api.post(`/internal/talks/${id}/step`)]);
    const rows = await t.admin.query('SELECT seq, author FROM agent_talk_messages WHERE talk_id = $1 ORDER BY seq', [id]);
    expect(rows.rows.map((x: any) => x.seq)).toEqual(rows.rows.map((_: unknown, i: number) => i + 1)); // no gap, no duplicate
    expect(rows.rows.length).toBeLessThanOrEqual(3);
    await pump(t); // let the remaining conversations run so nothing is left open for later tests
  });

  it('a conversation that never finishes is closed by the timer and the request goes on', async () => {
    setAdvisory(false);
    try {
      const a = await newCustomer(t);
      const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: SEATTLE });
      await pump(t, { agents: WITHOUT_TALKS });
      const before = await t.admin.query("SELECT count(*)::int AS n FROM agent_talks WHERE jsr_id = $1 AND status = 'OPEN'", [r.body.jsr_id]);
      expect(before.rows[0].n).toBe(3);
      await tick(t, 'talk-timeout'); // too early for this request
      expect((await detail(a.client, r.body.jsr_id)).talks.every((x: any) => x.status === 'OPEN')).toBe(true);
      advance(t, (t.deps.config.talks.timeoutSeconds + 1) / 3600);
      expect(await tick(t, 'talk-timeout')).toBeGreaterThanOrEqual(3);
      await pump(t, { agents: WITHOUT_TALKS });
      const v = await detail(a.client, r.body.jsr_id);
      expect(v.talks.map((x: any) => [x.status, x.status_reason])).toEqual([['FAILED', 'TIMEOUT'], ['FAILED', 'TIMEOUT'], ['FAILED', 'TIMEOUT']]);
      expect(v.pipeline.stage).toBe('PROPOSAL_PENDING');
      expect((await t.admin.query("SELECT count(*)::int AS n FROM audit_log a JOIN agent_talks k ON k.talk_id = a.entity_id WHERE a.action = 'AGENT_TALK_FAILED' AND k.jsr_id = $1", [r.body.jsr_id])).rows[0].n).toBe(3);
      // a late step on a closed conversation writes nothing
      expect(await serviceApi(t, 'shop-agent').post(`/internal/talks/${v.talks[0].talk_id}/step`)).toEqual({ done: true, seq: null });
    } finally {
      setAdvisory(true);
    }
  });

  it('a conversation about a result the request has left is closed, not continued', async () => {
    const a = await newCustomer(t);
    const r = await a.client.post('/v1/intents', { raw_description: 'My kitchen sink is leaking', location: SEATTLE });
    await pump(t, { agents: WITHOUT_TALKS });
    const old = (await detail(a.client, r.body.jsr_id)).talks.map((x: any) => x.talk_id) as string[];
    await a.client.patch(`/v1/intents/${r.body.jsr_id}`, { budget_ceiling_cents: 90000 }); // the customer changes a constraint: matched again
    await pump(t);
    expect(await serviceApi(t, 'shop-agent').post(`/internal/talks/${old[0]}/step`)).toEqual({ done: true, seq: null });
    await tick(t, 'talk-timeout');
    const rows = await t.admin.query('SELECT status, status_reason FROM agent_talks WHERE talk_id = ANY($1::uuid[])', [old]);
    for (const row of rows.rows) expect(row).toEqual({ status: 'FAILED', status_reason: 'SUPERSEDED' });
    const v = await detail(a.client, r.body.jsr_id);
    expect(v.talks).toHaveLength(3);
    expect(v.talks.every((x: any) => x.status === 'DONE' && !old.includes(x.talk_id))).toBe(true);
  });

  it('each party reads only its own conversations', async () => {
    const a = await newCustomer(t);
    const b = await newCustomer(t);
    const r = await submitIntent(t, a.client);
    const v = await detail(a.client, r.body.jsr_id);
    expect([403, 404]).toContain((await b.client.get(`/v1/intents/${r.body.jsr_id}`)).status);
    expect((await a.client.get('/v1/shop/agent/talks')).status).toBe(403);
    expect([401, 403]).toContain((await a.client.post(`/internal/talks/${v.talks[0].talk_id}/step`)).status);
    for (const shop of Object.values(w.shops)) {
      const mine = (await shop.client.get('/v1/shop/agent/talks')).body.items;
      const expected = v.talks.filter((x: any) => x.shop_id === shop.id).map((x: any) => x.talk_id);
      expect(mine.filter((x: any) => expected.includes(x.talk_id))).toHaveLength(expected.length);
      // nothing of another shop's conversation, and nothing that identifies the customer
      const others = v.talks.filter((x: any) => x.shop_id !== shop.id).map((x: any) => x.talk_id);
      expect(mine.some((x: any) => others.includes(x.talk_id))).toBe(false);
      for (const item of mine) {
        expect(Object.keys(item).sort()).toEqual(['finished_at', 'fit', 'job', 'messages', 'rank', 'started_at', 'status', 'talk_id', 'zip']);
        expect(JSON.stringify(item)).not.toContain('100 Demo Way');
      }
    }
  });

  it('switched off: no conversation is opened and the request flows as before', async () => {
    (t.deps.config.talks as { enabled: boolean }).enabled = false;
    try {
      const a = await newCustomer(t);
      const r = await submitIntent(t, a.client);
      expect((await detail(a.client, r.body.jsr_id)).talks).toEqual([]);
      await approveNeutral(t, w, r.body.jsr_id);
      expect((await detail(a.client, r.body.jsr_id)).pipeline.stage).toBe('PROPOSAL_PENDING');
    } finally {
      (t.deps.config.talks as { enabled: boolean }).enabled = true;
    }
  });
});

describe('the conversation writer', () => {
  const job: TalkJob = { title: 'Leak repair', description: 'kitchen sink is leaking', zip: '98101', urgency: 'T2', window: null, budgetDollars: 150, requirements: ['a warranty on the work'] };
  const shop: TalkShop = { name: 'Test Plumbing', rules: ['Trades: Plumbing'], notes: [{ topic: 'warranty', statement: 'One year warranty on labour.' }], slot: 'Tue, Jan 12, 10:00 AM', basePriceDollars: 180, distanceKm: 4.2 };
  /** a stand-in for the model: answers the calls in order (the last answer repeats) and records what it was sent */
  const answering = (reply: Record<string, unknown> | Record<string, unknown>[], seen: string[]) => {
    const replies = Array.isArray(reply) ? reply : [reply];
    let n = 0;
    return (async (_url: unknown, init?: { body?: unknown }) => {
      seen.push(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[Math.min(n++, replies.length - 1)]) } }] }), { status: 200 });
    }) as unknown as typeof fetch;
  };
  const { budgetDollars: _budget, requirements: _asked, ...jobForShop } = job;
  void _budget;
  void _asked;

  it('the shop\'s side is never given the budget or what the customer asked for', async () => {
    const seen: string[] = [];
    const draft = {
      sentences: [
        { text: 'We open on Tuesday at ten.', topic: 'first opening', fact: 'F1' },
        { text: 'We are happy to take it.', topic: 'taking the job', fact: 'NONE' },
        { text: 'It costs about $180.', topic: 'about the price', fact: 'NONE' },
        { text: 'We do plumbing.', topic: 'trades', fact: 'F4' },
      ],
    };
    const talker = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', fetchImpl: answering([draft, { results: [{ index: 0, supported: false }, { index: 1, supported: true }] }], seen) });
    const out = await talker.shopReply({ job: jobForShop, shop, history: [] });
    // The first line states the essentials exactly as the engine computed them, whatever the model or the checker did
    // with them; they are never repeated and never become a "nothing on file" topic. The model adds only the rest.
    expect(out).toEqual({
      message: 'Yes, Test Plumbing can take this job. Our first opening is Tue, Jan 12, 10:00 AM, and the base price for this job is $180; the proposal your customer receives shows the final price with its ceiling. We do plumbing.',
      source: 'openai',
    });
    expect(seen).toHaveLength(2); // the draft, then the check of its sentences
    expect(seen[0]).toContain('$180');
    for (const sent of seen) {
      expect(sent).not.toContain('$150');
      expect(sent).not.toContain('never reveal');
      expect(sent).not.toContain('a warranty on the work');
    }
  });

  it('a sentence the shop never taught its agent does not get through: uncited or unsupported becomes "not on file"', async () => {
    const draft = {
      sentences: [
        { text: 'Our base price for this job is $180.', topic: 'base price', fact: 'F2' },
        { text: 'We typically bring all replacement parts ourselves.', topic: 'who supplies parts', fact: 'F4' }, // cites a fact that does not say this
        { text: 'We have fixed hundreds of leaks like this.', topic: 'experience with leaks', fact: 'NONE' },
        { text: 'There is a one year warranty on labour.', topic: 'warranty', fact: 'F5' },
        { text: 'Staff are all certified.', topic: 'certification', fact: 'F99' }, // an id that does not exist
      ],
    };
    const seen: string[] = [];
    // the checker accepts the price and the warranty, and rejects the parts claim
    const check = { results: [{ index: 0, supported: true }, { index: 1, supported: false }, { index: 2, supported: true }] };
    const talker = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', fetchImpl: answering([draft, check], seen) });
    const later = [{ author: 'shop_agent' as const, body: 'Yes, Test Plumbing can take this job.' }];
    const out = await talker.shopReply({ job: jobForShop, shop, history: later });
    expect(out.source).toBe('openai');
    expect(out.message).toBe("Our base price for this job is $180. There is a one year warranty on labour. I have nothing on file about experience with leaks, certification or who supplies parts, so I won't guess: the owner would confirm that before the visit.");
    // only the three sentences that cite a real fact are sent for checking, each beside the text of that fact
    expect(seen[1]).toContain('One year warranty on labour.');
    expect(seen[1]).not.toContain('hundreds of leaks');
    expect(seen[1]).not.toContain('certified');

    // a checker that confirms nothing leaves no claim standing
    const strict = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', fetchImpl: answering([draft, { results: [] }], []) });
    const none = await strict.shopReply({ job: jobForShop, shop, history: later });
    expect(none.message).not.toContain('$180.');
    expect(none.message).toMatch(/^I have nothing on file about .*, so I won't guess/);
  });

  it('the brief does not repeat what the description already says, and a summary must speak to the customer', async () => {
    const said = { ...job, description: 'Kitchen sink is leaking. I would like a warranty on the work.', requirements: ['I would like a warranty on the work.', 'the plumber brings the parts'] };
    const brief = localTalker.opening(said);
    expect(brief.match(/warranty on the work/g)).toHaveLength(1);
    expect(brief).toContain('My customer also asked for: the plumber brings the parts.');
    const reasons: string[] = [];
    const talker = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', onFallback: (r) => reasons.push(r), fetchImpl: answering({ message: 'Thanks.', summary: 'Your customer can get the repair on Tuesday.', fit: 'GOOD' }, []) });
    const out = await talker.close({ job, shopName: shop.name, basePriceDollars: 120, slot: shop.slot, history: [] });
    expect(out.source).toBe('local'); // written from the facts instead
    expect(out.summary).toContain('inside your $150 budget');
    expect(reasons).toEqual(['summary not addressed to the customer']);
  });

  it('a price above the budget is never reported as a good fit, whatever the model says', async () => {
    const talker = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', fetchImpl: answering({ message: 'Thanks.', summary: 'They can do it.', fit: 'GOOD' }, []) });
    const out = await talker.close({ job, shopName: shop.name, basePriceDollars: 180, slot: shop.slot, history: [] });
    expect(out).toMatchObject({ fit: 'CONCERN', source: 'openai' });
    expect((await talker.close({ job, shopName: shop.name, basePriceDollars: 120, slot: shop.slot, history: [] })).fit).toBe('GOOD');
  });

  it('when the model fails, the line is written from the same facts without it', async () => {
    const reasons: string[] = [];
    const failing = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const talker = createTalker({ mode: 'openai', openaiApiKey: 'test-key', openaiModel: 'gpt-4o-mini', fetchImpl: failing, onFallback: (r) => reasons.push(r) });
    const first = await talker.shopReply({ job, shop, history: [] });
    expect(first.source).toBe('local');
    expect(first.message).toContain('$180');
    expect(first.message).toContain('Tue, Jan 12, 10:00 AM');
    const second = await talker.shopReply({ job, shop, history: [{ author: 'shop_agent', body: first.message }] });
    expect(second.message).toContain('One year warranty on labour.');
    const end = await talker.close({ job, shopName: shop.name, basePriceDollars: 180, slot: shop.slot, history: [] });
    expect(end).toMatchObject({ fit: 'CONCERN', source: 'local' });
    expect(end.summary).toContain('above your $150 budget');
    expect(reasons).toHaveLength(3);
    expect(createTalker({ mode: 'local', openaiApiKey: '', openaiModel: 'x' })).toBe(localTalker);
  });
});
