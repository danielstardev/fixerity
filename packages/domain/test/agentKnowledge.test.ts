import { describe, expect, it } from 'vitest';
import { applyKnowledge, isGrounded, isSkipAnswer, knowledgeCoverage, knowledgeQuestions, mentionsOtherTrade, openKnowledgeQuestions, parseForget, parseKnowledge, type KnowledgeStatement } from '../src/agentKnowledge.js';

const note = (topic: KnowledgeStatement['topic'], statement: string, trade: KnowledgeStatement['trade'] = null): KnowledgeStatement => ({ topic, trade, statement });

describe('the agent’s questions', () => {
  it('asks one question per trade the business takes, then the common ones', () => {
    const q = knowledgeQuestions(['Plumbing', 'HVAC']);
    expect(q.map((x) => x.key)).toEqual(['specialty.HVAC', 'specialty.Plumbing', 'materials', 'property', 'experience', 'warranty', 'flexibility', 'approval']);
    expect(knowledgeQuestions(['Electrical', 'General']).map((x) => x.key).slice(0, 2)).toEqual(['specialty.Electrical', 'specialty.General']);
  });

  it('a question is closed by a note on its topic (and trade) or by skipping it', () => {
    const known = [note('specialty', 'Tankless heaters.', 'Plumbing'), note('warranty', 'One year on labour.')];
    expect(openKnowledgeQuestions(['Plumbing', 'HVAC'], known, ['materials']).map((x) => x.key)).toEqual(['specialty.HVAC', 'property', 'experience', 'flexibility', 'approval']);
    // skipped questions are not counted as answered
    expect(knowledgeCoverage(['Plumbing', 'HVAC'], known)).toEqual({ covered: 2, total: 8 });
  });
});

describe('what is stored from a message', () => {
  const pending = knowledgeQuestions(['HVAC'])[0]!;

  it('keeps grounded statements, files a trade answer under its trade, and never duplicates', () => {
    const message = 'Furnaces and heat pumps. I prefer Daikin.';
    const out = applyKnowledge({ stated: [note('specialty', 'Works on furnaces and heat pumps; prefers Daikin.')], existing: [], pending, message, nothingElseLearned: true });
    expect(out.add).toEqual([note('specialty', 'Works on furnaces and heat pumps; prefers Daikin.', 'HVAC')]);
    expect(out.learned[0]).toBe('Specialities (HVAC): Works on furnaces and heat pumps; prefers Daikin.');
    const again = applyKnowledge({ stated: out.add, existing: out.add, pending: null, message, nothingElseLearned: true });
    expect(again.add).toEqual([]);
  });

  it('drops statements the owner did not say, and ones that only repeat a fixed rule', () => {
    const out = applyKnowledge({
      stated: [note('flexibility', 'Can go a bit under the minimum for a regular customer.'), note('other', 'Based in 98101.'), note('exclusion', 'No same-day jobs.')],
      existing: [],
      pending: null,
      message: 'I am based in 98101. No same-day jobs. Make my minimum job $300.',
      nothingElseLearned: false,
    });
    expect(out.add).toEqual([]);
    expect(isGrounded('Works in houses and apartments.', 'skip')).toBe(false);
    expect(isGrounded('12 years in the trade; EPA 608 certified.', 'I have 12 years in the trade and I am EPA 608 certified')).toBe(true);
  });

  it('an answer the interpreter made nothing of is kept in the owner’s words; skips and small talk are not', () => {
    const plain = applyKnowledge({ stated: [], existing: [], pending, message: 'Mostly boilers', nothingElseLearned: true });
    expect(plain.add).toEqual([note('specialty', 'Mostly boilers', 'HVAC')]);
    for (const m of ['skip', 'Skip this question', 'no', 'none.', 'not now']) {
      expect(isSkipAnswer(m)).toBe(true);
      expect(applyKnowledge({ stated: [], existing: [], pending, message: m, nothingElseLearned: true })).toMatchObject({ add: [], skipped: 'specialty.HVAC' });
    }
    expect(isSkipAnswer('No weekends')).toBe(false);
    expect(applyKnowledge({ stated: [], existing: [], pending, message: 'thanks', nothingElseLearned: true })).toMatchObject({ add: [], skipped: null });
    // a message that changed a rule is not also taken as the answer
    expect(applyKnowledge({ stated: [], existing: [], pending, message: 'I charge $90 per hour', nothingElseLearned: false }).add).toEqual([]);
  });

  it('states the platform’s payment rule when a direct-payment preference is noted, and stops at the limit', () => {
    const pay = applyKnowledge({ stated: [note('payment', 'Cash or bank transfer only.')], existing: [], pending: null, message: 'Cash or bank transfer only.', nothingElseLearned: true });
    expect(pay.add).toHaveLength(1);
    expect(pay.declined[0]).toMatch(/paid by card through Fixerity/);
    const full = Array.from({ length: 60 }, (_, i) => note('other', `Note number ${i}`));
    const over = applyKnowledge({ stated: [note('warranty', 'Two year warranty.')], existing: full, pending: null, message: 'Two year warranty.', nothingElseLearned: true });
    expect(over.add).toEqual([]);
    expect(over.declined[0]).toMatch(/up to 60 notes/);
  });
});

describe('only the platform’s four trades can be learned about', () => {
  it('refuses any statement naming another trade, on any topic, and keeps the rest', () => {
    const message = 'I also do roofing and gutters. Customers buy their own fixtures. No landscaping.';
    const out = applyKnowledge({
      stated: [note('specialty', 'Also does roofing and gutters.'), note('materials', 'Customers buy their own fixtures.'), note('exclusion', 'No landscaping.')],
      existing: [],
      pending: null,
      message,
      nothingElseLearned: true,
    });
    expect(out.add).toEqual([note('materials', 'Customers buy their own fixtures.')]);
    expect(out.otherTrade).toBe(true);
    expect(out.declined[0]).toMatch(/HVAC, Plumbing, Electrical and General work only/);
  });

  it('names services, not places or the four trades’ own work', () => {
    for (const s of ['pest control', 'pool service', 'solar panels', 'house cleaning', 'lawn care', 'flooring', 'masonry']) expect(mentionsOtherTrade(`I do ${s}`)).toBe(true);
    for (const s of ['I avoid roofs and crawl spaces', 'Tankless water heaters and drains', 'Panel upgrades and EV chargers', 'Decks, fences, drywall and painting', 'Furnaces and heat pumps']) expect(mentionsOtherTrade(s)).toBe(false);
  });
});

describe('forgetting by conversation', () => {
  const held = [note('warranty', 'Two years on labour.'), note('materials', 'Customers buy their own fixtures.'), note('specialty', 'Tankless water heaters.', 'Plumbing')];
  it('picks the notes the owner names, by topic or by content, and only on an explicit request', () => {
    expect(parseForget('Forget the warranty note', held)).toEqual([0]);
    expect(parseForget('please remove what I said about fixtures', held)).toEqual([1]);
    expect(parseForget('Forget the generator note', held)).toEqual([]);
    expect(parseForget('I give a three year warranty', held)).toEqual([]);
  });
});

describe('keyword interpreter', () => {
  it('files plain sentences by topic and leaves rule sentences to the rule parser', () => {
    const k = parseKnowledge('Customers buy their own fixtures. I give a one year warranty on labour. I work on tankless water heaters. My minimum job is $500. I do not work weekends.');
    expect(k).toEqual([note('materials', 'Customers buy their own fixtures.'), note('warranty', 'I give a one year warranty on labour.'), note('specialty', 'I work on tankless water heaters.', 'Plumbing')]);
  });
});
