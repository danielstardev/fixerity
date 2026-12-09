import { describe, expect, it } from 'vitest';
import { createClassifier, openAiClassifier } from '../src/index.js';

const reply = (content: unknown, status = 200): typeof fetch =>
  (async () => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status })) as unknown as typeof fetch;

describe('OpenAI classifier adapter', () => {
  it('sends only the normalized text and the controlled vocabulary, and maps a valid answer', async () => {
    let sent: any = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent = { url, headers: init.headers, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ category: 'Plumbing', sub_type: 'leak_repair', confidence: 0.93 }) } }] }));
    }) as unknown as typeof fetch;
    const c = openAiClassifier({ apiKey: 'sk-test-key', model: 'gpt-4o-mini', fetchImpl });
    const r = await c.classify({ text: 'My kitchen sink is leaking', answers: [{ question: 'Which best describes it?', answer: 'Water, drains or pipes' }] });
    expect(r).toEqual({ category: 'Plumbing', subType: 'leak_repair', confidence: 0.93, source: 'openai', model: 'gpt-4o-mini' });
    expect(sent.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer sk-test-key');
    expect(sent.body).toMatchObject({ model: 'gpt-4o-mini', temperature: 0, response_format: { type: 'json_schema' } });
    expect(sent.body.messages[0].content).toContain('leak_repair');
    expect(sent.body.messages[1].content).toContain('My kitchen sink is leaking');
    expect(sent.body.messages[1].content).toContain('Water, drains or pipes');
  });

  it('forces anything outside the vocabulary back to "unknown" with low confidence', async () => {
    const invented = await openAiClassifier({ apiKey: 'k', model: 'm', fetchImpl: reply({ category: 'Roofing', sub_type: 'new_roof', confidence: 0.99 }) }).classify({ text: 'x', answers: [] });
    expect(invented).toMatchObject({ category: null, subType: null, confidence: 0.5 });
    const wrongPair = await openAiClassifier({ apiKey: 'k', model: 'm', fetchImpl: reply({ category: 'HVAC', sub_type: 'leak_repair', confidence: 0.99 }) }).classify({ text: 'x', answers: [] });
    expect(wrongPair).toMatchObject({ category: 'HVAC', subType: null, confidence: 0.5 });
    const silly = await openAiClassifier({ apiKey: 'k', model: 'm', fetchImpl: reply({ category: 'Plumbing', sub_type: 'leak_repair', confidence: 7 }) }).classify({ text: 'x', answers: [] });
    expect(silly.confidence).toBe(1);
  });

  it('throws on HTTP errors and malformed answers (the caller falls back)', async () => {
    await expect(openAiClassifier({ apiKey: 'k', model: 'm', fetchImpl: reply({}, 500) }).classify({ text: 'x', answers: [] })).rejects.toThrow(/HTTP 500/);
    await expect(openAiClassifier({ apiKey: 'k', model: 'm', fetchImpl: reply('not json at all') }).classify({ text: 'x', answers: [] })).rejects.toThrow();
  });
});

describe('createClassifier', () => {
  it('uses the local keyword classifier when no key is configured, and says so', async () => {
    const c = createClassifier({ mode: 'auto', openaiApiKey: '', openaiModel: 'm' });
    expect(c.name).toBe('local-keyword');
    expect(await c.classify({ text: 'My kitchen sink is leaking', answers: [] })).toMatchObject({ category: 'Plumbing', subType: 'leak_repair', source: 'local-keyword' });
    expect(() => createClassifier({ mode: 'openai', openaiApiKey: '', openaiModel: 'm' })).toThrow(/OPENAI_API_KEY/);
    expect(createClassifier({ mode: 'local', openaiApiKey: 'sk-something', openaiModel: 'm' }).name).toBe('local-keyword');
  });

  it('falls back to the keyword classifier when OpenAI fails, labelling the result honestly', async () => {
    const reasons: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    try {
      const c = createClassifier({ mode: 'auto', openaiApiKey: 'sk-test', openaiModel: 'm', onFallback: (r) => reasons.push(r) });
      expect(c.name).toBe('openai');
      const r = await c.classify({ text: 'My kitchen sink is leaking', answers: [] });
      expect(r).toMatchObject({ category: 'Plumbing', subType: 'leak_repair', source: 'local-keyword' });
      expect(reasons).toEqual(['network down']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

/** Opt-in: calls the real OpenAI API. Run with RUN_OPENAI_LIVE=1 and OPENAI_API_KEY set. */
describe.skipIf(process.env.RUN_OPENAI_LIVE !== '1' || !process.env.OPENAI_API_KEY)('OpenAI live', () => {
  it('classifies the acceptance sentence', async () => {
    const c = openAiClassifier({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL ?? 'gpt-4o-mini', timeoutMs: 15_000 });
    const t0 = performance.now();
    const r = await c.classify({ text: 'My kitchen sink is leaking', answers: [] });
    console.log(`[openai live] ${JSON.stringify(r)} in ${Math.round(performance.now() - t0)} ms`);
    expect(r).toMatchObject({ category: 'Plumbing', subType: 'leak_repair', source: 'openai' });
    expect(r.confidence).toBeGreaterThanOrEqual(0.75);
    const vague = await c.classify({ text: 'something is wrong at my house', answers: [] });
    console.log(`[openai live] vague: ${JSON.stringify(vague)}`);
    expect(vague.confidence).toBeLessThan(0.75);
  }, 40_000);
});
