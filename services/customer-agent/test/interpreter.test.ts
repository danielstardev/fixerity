import { describe, expect, it } from 'vitest';
import { createInterpreter, isReasoningModel } from '../src/interpreter.js';

/** A fake OpenAI endpoint that records what it was sent and answers with an empty update. */
function recorder(): { sent: Record<string, unknown>[]; fetchImpl: typeof fetch } {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}
const userText = (body: Record<string, unknown>): string => (body.messages as { role: string; content: string }[]).find((m) => m.role === 'user')!.content;

describe('interpreter: conversation history and model settings', () => {
  it('sends the earlier conversation and the known rules with the newest message', async () => {
    const { sent, fetchImpl } = recorder();
    const it1 = createInterpreter({ mode: 'openai', openaiApiKey: 'k', openaiModel: 'gpt-4.1-mini', fetchImpl });
    await it1.shop({
      text: 'Actually make that 600.',
      knownTrades: ['Plumbing'],
      history: [
        { author: 'user', body: 'My minimum job is $500.' },
        { author: 'agent', body: 'I turn away jobs worth less than $500.' },
      ],
      knownRules: ['Job size: At least $500, up to $2,500'],
    });
    const text = userText(sent[0]!);
    expect(text).toContain('Owner: My minimum job is $500.');
    expect(text).toContain('Agent: I turn away jobs worth less than $500.');
    expect(text).toContain('Job size: At least $500, up to $2,500');
    expect(text.indexOf('Earlier conversation')).toBeLessThan(text.indexOf('Actually make that 600.'));

    await it1.customer({ text: 'Up to 900 then.', hasDescription: true, history: [{ author: 'user', body: 'Budget 300.' }], understood: ['Budget: $300'] });
    expect(userText(sent[1]!)).toContain('Customer: Budget 300.');
    expect(userText(sent[1]!)).toContain('Budget: $300');
  });

  it('keeps only the newest lines of a long conversation and cuts long ones', async () => {
    const { sent, fetchImpl } = recorder();
    const history = Array.from({ length: 40 }, (_, i) => ({ author: 'user' as const, body: i === 39 ? 'x'.repeat(5000) : `line ${i}` }));
    await createInterpreter({ mode: 'openai', openaiApiKey: 'k', openaiModel: 'gpt-4.1-mini', fetchImpl }).shop({ text: 'hello', knownTrades: [], history });
    const text = userText(sent[0]!);
    expect(text).not.toContain('Owner: line 5\n');
    expect(text).toContain('Owner: line 30');
    expect(text.length).toBeLessThan(3000);
  });

  it('calls a reasoning model without a temperature and an ordinary model with one', async () => {
    expect(isReasoningModel('gpt-5.5')).toBe(true);
    expect(isReasoningModel('o3')).toBe(true);
    expect(isReasoningModel('gpt-4.1-mini')).toBe(false);
    const a = recorder();
    await createInterpreter({ mode: 'openai', openaiApiKey: 'k', openaiModel: 'gpt-5.5', fetchImpl: a.fetchImpl }).shop({ text: 'hi', knownTrades: [] });
    expect(a.sent[0]).not.toHaveProperty('temperature');
    expect(a.sent[0]).toHaveProperty('max_completion_tokens');
    const b = recorder();
    await createInterpreter({ mode: 'openai', openaiApiKey: 'k', openaiModel: 'gpt-4.1-mini', fetchImpl: b.fetchImpl }).shop({ text: 'hi', knownTrades: [] });
    expect(b.sent[0]).toMatchObject({ temperature: 0 });
  });
});
