import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_AGENTS, client, DEMO_PASSWORD, newCustomer, pump, seedWorld, startTestApp, uniqueEmail, type TestApp, type World } from './helpers.js';

/**
 * Conversational agents with the keyword interpreter (tests never call a language model): a shop
 * owner trains the agent by talking to it, a customer briefs theirs, and matching honours what
 * each side said.
 */
let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await startTestApp();
  w = await seedWorld(t);
});
afterAll(async () => {
  await t.stop();
});

async function newShop() {
  const reg = await client(t.app).post('/v1/auth/register/shop', { email: uniqueEmail('shop'), password: DEMO_PASSWORD, display_name: 'Pat Plumber', business_name: 'Talk Plumbing (test)' });
  return { client: client(t.app, reg.body.token), id: reg.body.identity.shop_id as string };
}
const lastAgent = (body: any): string => body.messages.filter((m: any) => m.author === 'agent').at(-1).body;

describe('shop owner trains the agent by conversation', () => {
  it('builds the whole configuration from what the owner says, asking only for what is missing', async () => {
    const s = await newShop();
    const first = await s.client.get('/v1/shop/agent/training');
    expect(first.body).toMatchObject({ configured: false, messages: [], rules: [] });
    expect(first.body.greeting).toMatch(/your Fixerity agent/);

    const a = await s.client.post('/v1/shop/agent/training', { message: 'I am a plumber. I do not do repairs, just new home construction. My minimum job is $500. I just work in my zip code. I do not work in the evenings and weekends.' });
    expect(a.status).toBe(200);
    expect(a.body.configured).toBe(false);
    expect(lastAgent(a.body)).toMatch(/Plumbing/);
    expect(lastAgent(a.body)).toMatch(/turn repair jobs away/);
    expect(a.body.next_question).toMatch(/ZIP code/);
    expect(a.body.suggestions.length).toBeGreaterThan(0);

    const b = await s.client.post('/v1/shop/agent/training', { message: '98101' });
    expect(b.body.configured).toBe(false);
    expect(b.body.next_question).toMatch(/Plumbing licence number/);

    const c = await s.client.post('/v1/shop/agent/training', { message: 'My license number is PL-778899' });
    expect(c.body.configured).toBe(true);
    expect(lastAgent(c.body)).toMatch(/everything I need to start/);
    expect(c.body.rules.find((r: any) => r.label === 'Kind of work').value).toMatch(/New installations/);

    // The record is the ordinary shop agent record, saved through the ordinary endpoint.
    const agent = (await s.client.get('/v1/shop/agent')).body.agent;
    expect(agent).toMatchObject({
      service_categories: ['Plumbing'],
      service_sub_types: { Plumbing: ['faucet_fixture_install', 'repipe'] },
      service_radius_km: 5,
      minimum_job_value_cents: 50000,
      license_numbers: { Plumbing: 'PL-778899' },
      active: false, // activation stays with Fixerity Operations
      payout_account_linked: true, // linked automatically
    });
    expect(agent.availability_calendar.weekly.sat).toEqual([]);
    expect(agent.availability_calendar.weekly.mon).toEqual([{ start: '08:00', end: '17:00' }]);
    // ...and Operations was asked to review it, without the owner doing anything.
    const queue = await t.admin.query("SELECT count(*)::int AS n FROM ops_queue_items WHERE type = 'SHOP_ACTIVATION' AND subject_id = $1", [s.id]);
    expect(queue.rows[0].n).toBe(1);
  });

  it('later messages change single rules; impossible ones are refused with the reason', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'Handyman and carpentry work, based in 98004' });
    expect((await s.client.get('/v1/shop/agent')).body.configured).toBe(true);

    const r = await s.client.post('/v1/shop/agent/training', { message: 'I charge $120 per hour and travel up to 10 miles. I work weekends too, 9am to 6pm.' });
    const agent = (await s.client.get('/v1/shop/agent')).body.agent;
    expect(agent).toMatchObject({ base_rate_cents_per_hr: 12000, service_radius_km: 16.1 });
    expect(agent.availability_calendar.weekly.sun).toEqual([{ start: '09:00', end: '18:00' }]);
    expect(lastAgent(r.body)).toMatch(/\$120 an hour/);

    const big = await s.client.post('/v1/shop/agent/training', { message: 'My min job size is $5000. Access my calendar and tell the customer when the job can start.' });
    expect(lastAgent(big.body)).toMatch(/above the \$2,500 limit/);
    expect(lastAgent(big.body)).toMatch(/cannot connect to an outside calendar/);
    expect((await s.client.get('/v1/shop/agent')).body.agent.minimum_job_value_cents).toBe(0);
  });

  it('is private to the shop and closed to other roles', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'I am an electrician' });
    const other = await newShop();
    expect((await other.client.get('/v1/shop/agent/training')).body.messages).toEqual([]);
    expect((await w.customer.get('/v1/shop/agent/training')).status).toBe(403);
    expect((await client(t.app).post('/v1/shop/agent/training', { message: 'hi' })).status).toBe(401);
    expect((await s.client.post('/v1/shop/agent/training', { message: '' })).status).toBe(400);
  });
});

describe('the agent learns how the owner works, beyond the fixed rules', () => {
  it('asks about the business once the rules exist, with a question for each of the owner’s trades', async () => {
    const s = await newShop();
    const a = await s.client.post('/v1/shop/agent/training', { message: 'Handyman and carpentry work, based in 98004' });
    expect(a.body.configured).toBe(true);
    // first question: the trade itself (General), introduced once
    expect(lastAgent(a.body)).toMatch(/a few questions about how you work/);
    expect(a.body.next_question).toMatch(/About your general work/);
    expect(a.body.suggestions).toEqual(['Skip this question']);
    expect(a.body.knowledge).toEqual([]);
    expect(a.body.knowledge_coverage).toEqual({ covered: 0, total: 7 });

    // a plain answer is kept in the owner's words, under the question's topic and trade
    const b = await s.client.post('/v1/shop/agent/training', { message: 'Decks, fences and trim. I turn down anything on a roof.' });
    expect(b.body.knowledge).toHaveLength(1);
    expect(b.body.knowledge[0]).toMatchObject({ topic: 'specialty', topic_label: 'Specialities', trade: 'General', statement: 'Decks, fences and trim. I turn down anything on a roof.' });
    expect(lastAgent(b.body)).toMatch(/Specialities \(General\): Decks, fences and trim/);
    expect(b.body.next_question).toMatch(/Who supplies the materials/);
    expect(lastAgent(b.body)).not.toMatch(/a few questions about how you work/);

    // skipping moves on without storing anything
    const c = await s.client.post('/v1/shop/agent/training', { message: 'Skip this question' });
    expect(c.body.knowledge).toHaveLength(1);
    expect(lastAgent(c.body)).toMatch(/left that one out/);
    expect(c.body.next_question).toMatch(/kinds of property/);

    // a rule change while a question is open changes the rule and leaves the question open
    const d = await s.client.post('/v1/shop/agent/training', { message: 'I charge $90 per hour.' });
    expect((await s.client.get('/v1/shop/agent')).body.agent.base_rate_cents_per_hr).toBe(9000);
    expect(d.body.knowledge).toHaveLength(1);
    expect(d.body.next_question).toMatch(/kinds of property/);

    // small talk is not taken for an answer
    const e = await s.client.post('/v1/shop/agent/training', { message: 'ok' });
    expect(e.body.knowledge).toHaveLength(1);
    expect(e.body.knowledge_coverage).toEqual({ covered: 1, total: 7 });
  });

  it('keeps what the owner volunteers, files it by topic and trade, and lets them remove it', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'I am a plumber and an electrician in 98101.' });
    await s.client.post('/v1/shop/agent/training', { message: 'My license number is PL-1122' });
    expect((await s.client.get('/v1/shop/agent')).body.configured).toBe(true);

    const r = await s.client.post('/v1/shop/agent/training', {
      message: 'Customers buy their own fixtures. I give a one year warranty on labour. I have 15 years in the trade. I work on tankless water heaters. Cash or bank transfer only.',
    });
    const by = (topic: string) => r.body.knowledge.filter((k: any) => k.topic === topic);
    expect(by('materials')[0].statement).toBe('Customers buy their own fixtures.');
    expect(by('warranty')).toHaveLength(1);
    expect(by('experience')).toHaveLength(1);
    expect(by('specialty')[0]).toMatchObject({ trade: 'Plumbing', statement: 'I work on tankless water heaters.' });
    expect(by('payment')).toHaveLength(1);
    // the platform's payment rule is stated, the preference is still kept
    expect(lastAgent(r.body)).toMatch(/paid by card through Fixerity/);
    // two trades: one question each, plus the six common ones; plumbing is answered, electrical is asked next
    expect(r.body.knowledge_coverage).toEqual({ covered: 4, total: 8 });
    expect(r.body.next_question).toMatch(/About your electrical work/);

    // saying the same thing again does not duplicate it
    const again = await s.client.post('/v1/shop/agent/training', { message: 'Customers buy their own fixtures.' });
    expect(again.body.knowledge).toHaveLength(5);

    // the fixed rules are untouched by any of this
    expect((await s.client.get('/v1/shop/agent')).body.agent.service_categories).toEqual(['Plumbing', 'Electrical']);

    const id = by('payment')[0].knowledge_id as string;
    const gone = await s.client.del(`/v1/shop/agent/knowledge/${id}`);
    expect(gone.status).toBe(200);
    expect(gone.body.knowledge.some((k: any) => k.knowledge_id === id)).toBe(false);
    expect((await s.client.del(`/v1/shop/agent/knowledge/${id}`)).status).toBe(404);
    // removal retires the row; it is not erased
    const kept = await t.admin.query('SELECT retired_at FROM shop_agent_knowledge WHERE knowledge_id = $1', [id]);
    expect(kept.rows[0].retired_at).not.toBeNull();
  });

  it('is private to the shop', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'Handyman, based in 98004' });
    const r = await s.client.post('/v1/shop/agent/training', { message: 'I give a two year warranty on my work.' });
    const id = r.body.knowledge[0].knowledge_id as string;
    const other = await newShop();
    await other.client.post('/v1/shop/agent/training', { message: 'Handyman, based in 98004' });
    expect((await other.client.get('/v1/shop/agent/training')).body.knowledge).toEqual([]);
    expect((await other.client.del(`/v1/shop/agent/knowledge/${id}`)).status).toBe(404);
    expect((await w.customer.del(`/v1/shop/agent/knowledge/${id}`)).status).toBe(403);
    expect((await s.client.get('/v1/shop/agent/training')).body.knowledge).toHaveLength(1);
  });

  it('learns nothing about a trade outside the platform’s four, whatever the topic', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'Handyman, based in 98004' });
    // volunteered, in a sentence that would otherwise be noted
    const a = await s.client.post('/v1/shop/agent/training', { message: 'For the right job I am willing to do roofing and gutters too.' });
    expect(a.body.knowledge).toEqual([]);
    expect(lastAgent(a.body)).toMatch(/HVAC, Plumbing, Electrical and General work only/);
    expect(lastAgent(a.body)).toMatch(/I left out/);
    // as the plain answer to the agent's open question (which stays open)
    const b = await s.client.post('/v1/shop/agent/training', { message: 'Mostly landscaping and lawn care' });
    expect(b.body.knowledge).toEqual([]);
    expect(lastAgent(b.body)).toMatch(/HVAC, Plumbing, Electrical and General work only/);
    expect(b.body.next_question).toMatch(/About your general work/);
    // as a trade: not added, and said so
    const c = await s.client.post('/v1/shop/agent/training', { message: 'I am also a roofer.' });
    expect(lastAgent(c.body)).toMatch(/cannot take on or learn anything about other trades/);
    expect((await s.client.get('/v1/shop/agent')).body.agent.service_categories).toEqual(['General']);
    const stored = await t.admin.query('SELECT count(*)::int AS n FROM shop_agent_knowledge WHERE shop_id = $1', [s.id]);
    expect(stored.rows[0].n).toBe(0);
    // a place is not a trade: this is about where the owner works
    const d = await s.client.post('/v1/shop/agent/training', { message: 'Decks and trim. I turn down anything on a roof.' });
    expect(d.body.knowledge).toHaveLength(1);
  });

  it('a note is corrected by telling the agent, not by editing', async () => {
    const s = await newShop();
    await s.client.post('/v1/shop/agent/training', { message: 'Handyman, based in 98004' });
    await s.client.post('/v1/shop/agent/training', { message: 'I give a two year warranty on my work. Customers buy their own fixtures.' });
    const r = await s.client.post('/v1/shop/agent/training', { message: 'Forget the warranty note' });
    expect(lastAgent(r.body)).toMatch(/no longer hold this note: “I give a two year warranty on my work.”/);
    expect(r.body.knowledge.map((k: any) => k.topic)).toEqual(['materials']);
    // nothing matching: nothing is removed, and the request is not stored as a note either
    const n = await s.client.post('/v1/shop/agent/training', { message: 'Forget the generator note' });
    expect(n.body.knowledge.map((k: any) => k.topic)).toEqual(['materials']);
  });
});

describe('customer briefs their agent by conversation', () => {
  it('collects the job, asks for the address, files the request and applies the stated requirements in matching', async () => {
    const c = await newCustomer(t);
    const a = await c.client.post('/v1/customer/agent/brief', { message: 'My kitchen sink is leaking. My budget is $300. I want somebody rated at least 4 out of 5 who has done at least 5 jobs. I will pay for materials myself and I can pay cash for labor.' });
    expect(a.status).toBe(200);
    expect(a.body.jsr_id).toBeNull();
    expect(a.body.next_question).toMatch(/address/);
    expect(a.body.suggestions).toContain('100 Demo Way, Seattle, WA 98101');
    expect(lastAgent(a.body)).toMatch(/rated at least 4 out of 5/);
    expect(lastAgent(a.body)).toMatch(/cash is not possible/);

    const b = await c.client.post('/v1/customer/agent/brief', { message: '100 Demo Way, Seattle, WA 98101' });
    expect(b.body.jsr_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(lastAgent(b.body)).toMatch(/asking the agents of every suitable pro/);
    const jsrId = b.body.jsr_id as string;

    const intent = (await c.client.get(`/v1/intents/${jsrId}`)).body;
    expect(intent.classification).toMatchObject({ category: 'Plumbing', sub_type: 'leak_repair' });
    expect(intent.budget_ceiling_cents).toBe(30000);
    expect(intent.match_preferences).toMatchObject({ min_performance_score: 8, min_jobs_completed: 5 });
    expect(intent.classification.scope_narrative).toMatch(/supplies the materials/i);

    await pump(t, { agents: ALL_AGENTS });
    // Three shops pass the platform's filters; only shop1 (8.2, 12 jobs) meets the customer's bar.
    const view = (await c.client.get(`/v1/intents/${jsrId}`)).body;
    expect(view.matching.no_match).toBe(false);
    expect(view.matching.candidates.filter((x: any) => x.available).map((x: any) => x.shop_id)).toEqual([w.shops.shop1!.id]);
    const mae = await t.admin.query('SELECT constraint_analysis FROM mae_results WHERE jsr_id = $1', [jsrId]);
    expect(mae.rows[0].constraint_analysis.eliminatedBy.CUSTOMER_PREFERENCE).toBe(2);

    // The brief is kept with the request, and the next conversation starts empty.
    expect((await c.client.get(`/v1/intents/${jsrId}/brief`)).body.messages).toHaveLength(4);
    expect((await c.client.get('/v1/customer/agent/brief')).body.messages).toEqual([]);
  });

  it('requirements nobody meets end in no match, and the customer can drop them', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/customer/agent/brief', { message: 'My toilet keeps running at 100 Demo Way, Seattle, WA 98101. Only somebody rated 5 out of 5.' });
    const jsrId = r.body.jsr_id as string;
    expect(jsrId).toBeTruthy();
    await pump(t, { agents: ALL_AGENTS });
    const view = (await c.client.get(`/v1/intents/${jsrId}`)).body;
    expect(view.matching).toMatchObject({ no_match: true, relaxable_options: ['PREFERENCES'] });

    expect((await c.client.patch(`/v1/intents/${jsrId}`, { match_preferences: {} })).status).toBe(200);
    await pump(t, { agents: ALL_AGENTS });
    expect((await c.client.get(`/v1/intents/${jsrId}`)).body.matching.no_match).toBe(false);
  });

  it('an address outside the service area is refused and asked for again; other customers cannot read the brief', async () => {
    const c = await newCustomer(t);
    const r = await c.client.post('/v1/customer/agent/brief', { message: 'The outlet in my bedroom sparks. 5 Nowhere Rd, Portland, OR 97201' });
    expect(r.body.jsr_id).toBeNull();
    expect(lastAgent(r.body)).toMatch(/could not place/);
    expect(r.body.next_question).toMatch(/address/);
    const other = await newCustomer(t);
    expect((await other.client.get('/v1/customer/agent/brief')).body.messages).toEqual([]);
    expect((await w.shops.shop1!.client.get('/v1/customer/agent/brief')).status).toBe(403);
  });
});
