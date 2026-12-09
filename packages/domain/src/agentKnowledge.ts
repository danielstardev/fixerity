import { CATEGORIES, type Category } from './enums.js';

/**
 * What a shop's agent knows beyond its fixed rules.
 *
 * The fixed rules (trades, area, job size, rate, hours) are exact values the matching filter
 * compares. Everything else an owner says about how they work is kept as short statements grouped
 * by topic, so the agent can answer another agent's questions ("who buys the materials?", "do you
 * work on tankless heaters?"). The agent also asks for the topics that matter, one question at a
 * time, with questions specific to each of the platform's four trades.
 *
 * Pure: no I/O. The interpreter proposes statements; this module decides what is stored.
 */

export const KNOWLEDGE_TOPICS = ['specialty', 'exclusion', 'materials', 'property', 'experience', 'warranty', 'payment', 'flexibility', 'approval', 'other'] as const;
export type KnowledgeTopic = (typeof KNOWLEDGE_TOPICS)[number];

export const KNOWLEDGE_TOPIC_LABEL: Record<KnowledgeTopic, string> = {
  specialty: 'Specialities',
  exclusion: 'Work you turn down',
  materials: 'Materials and parts',
  property: 'Property types',
  experience: 'Experience',
  warranty: 'Warranty',
  payment: 'Payment terms',
  flexibility: 'Where I may bend a rule',
  approval: 'Always needs your OK',
  other: 'Also noted',
};

export interface KnowledgeStatement {
  topic: KnowledgeTopic;
  /** the trade this is about, when it is about one */
  trade: Category | null;
  statement: string;
}

export interface KnowledgeQuestion {
  key: string;
  topic: KnowledgeTopic;
  trade: Category | null;
  question: string;
}

export const MAX_KNOWLEDGE_ITEMS = 60;
export const MAX_KNOWLEDGE_PER_MESSAGE = 6;
export const MAX_KNOWLEDGE_STATEMENT = 300;

/** What the agent asks about each trade: the things a customer's agent most often needs to know. */
const TRADE_QUESTION: Record<Category, string> = {
  HVAC: 'About your HVAC work: which systems do you take on — furnaces, heat pumps, central air, ductless mini-splits, boilers — and are there brands you specialise in, or systems you will not touch?',
  Plumbing: 'About your plumbing work: what do you take on — drains and sewer lines, water heaters (tank or tankless), gas lines, fixtures, repiping — and what do you leave to others?',
  Electrical: 'About your electrical work: what do you take on — panel upgrades, EV chargers, rewiring, lighting, generators, fault finding — and what do you leave to others?',
  General: 'About your general work: which jobs are you best at — carpentry, drywall, painting, doors and windows, appliance installs, small repairs — and which do you turn down?',
};

const COMMON_QUESTIONS: Omit<KnowledgeQuestion, 'trade'>[] = [
  { key: 'materials', topic: 'materials', question: 'Who supplies the materials and parts on your jobs — you, the customer, or either? Tell me too if you add a markup.' },
  { key: 'property', topic: 'property', question: 'What kinds of property do you work in — houses, apartments and condos, commercial spaces? Is there anything you avoid, such as crawl spaces, roofs or buildings without a lift?' },
  { key: 'experience', topic: 'experience', question: 'How long have you been in the trade, and which certifications or training should I mention to customers?' },
  { key: 'warranty', topic: 'warranty', question: 'What warranty do you give on your work, and on parts?' },
  { key: 'flexibility', topic: 'flexibility', question: 'Where may I bend your rules to win a good job? For example: travel a little further for a larger job, go slightly under your minimum, or take a Saturday morning.' },
  { key: 'approval', topic: 'approval', question: 'Is there anything I must always check with you before I agree to it, even when it fits your rules?' },
];

/** The agent's questions for a business with these trades, in the order it asks them. */
export function knowledgeQuestions(trades: readonly Category[]): KnowledgeQuestion[] {
  const perTrade = CATEGORIES.filter((c) => trades.includes(c)).map((c): KnowledgeQuestion => ({ key: `specialty.${c}`, topic: 'specialty', trade: c, question: TRADE_QUESTION[c] }));
  return [...perTrade, ...COMMON_QUESTIONS.map((q): KnowledgeQuestion => ({ ...q, trade: null }))];
}

const answers = (q: KnowledgeQuestion, known: readonly KnowledgeStatement[]): boolean => known.some((k) => k.topic === q.topic && (q.trade === null || k.trade === q.trade));

/** Questions not yet answered and not skipped. */
export function openKnowledgeQuestions(trades: readonly Category[], known: readonly KnowledgeStatement[], skipped: readonly string[]): KnowledgeQuestion[] {
  return knowledgeQuestions(trades).filter((q) => !skipped.includes(q.key) && !answers(q, known));
}

/** How many of the agent's questions have an answer (a skipped question is not an answer). */
export function knowledgeCoverage(trades: readonly Category[], known: readonly KnowledgeStatement[]): { covered: number; total: number } {
  const all = knowledgeQuestions(trades);
  return { covered: all.filter((q) => answers(q, known)).length, total: all.length };
}

const SKIP_RE = /^\s*(skip( this( question)?| it)?|pass|next( question)?|no|nope|none|nothing|not now|later|n\/a|no idea|i (do not|don'?t) know)[\s.!]*$/i;
const SMALL_TALK_RE = /^\s*(hi|hello|hey|thanks|thank you|ok|okay|great|cool|yes|yep|sure|good)[\s.!]*$/i;
export const isSkipAnswer = (text: string): boolean => SKIP_RE.test(text);

const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, MAX_KNOWLEDGE_STATEMENT);
const same = (a: string, b: string): boolean => a.toLowerCase().replace(/[\s.!]+$/g, '') === b.toLowerCase().replace(/[\s.!]+$/g, '');

/**
 * A note must come from what the owner said. An interpreter can invent a statement (from the
 * agent's question, or from an example it was shown), so at least half of the statement's
 * meaningful words and numbers have to appear in the owner's message.
 */
export function isGrounded(statement: string, message: string): boolean {
  const said = message.toLowerCase();
  const words = (statement.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => /^\d+$/.test(w) || (w.length >= 4 && !FILLER.has(w)));
  if (words.length === 0) return true;
  const found = words.filter((w) => said.includes(/^\d+$/.test(w) ? w : w.slice(0, 5))).length;
  return found / words.length >= 0.5;
}
const FILLER = new Set(['does', 'with', 'from', 'that', 'this', 'will', 'have', 'only', 'work', 'works', 'jobs', 'also', 'their', 'they', 'when', 'business', 'owner']);

/** A statement that only repeats one of the fixed rules (base, rate, urgency, credentials) is not a note. */
const RESTATES_RULE = /\bbased in\b|\bzip\b|\b\d{5}\b|(per|an|a)\s+hour\b|\/\s*h(ou)?r\b|same.day|emergenc|licen[sc]e (number|no\b|#)|insurance (expires|runs|is valid)/i;

/**
 * The platform covers four trades. Nothing about any other trade is learned: a statement that
 * names one is refused, whatever topic it was filed under. Sites are not trades ("I avoid roofs"
 * is about where the owner works), so the list names services, not places.
 */
const OTHER_TRADE =
  /\b(roofing|roofers?|re-?roof\w*|shingles?|gutters?|landscap\w*|lawn|gardening|gardeners?|tree (removal|trimming|service|work)|pest control|exterminat\w*|(house|home|carpet|window|office) cleaning|cleaning (service|services|company|business)|maids?|janitorial|pressure wash\w*|pools?|hot tubs?|solar|movers?|moving (service|services|company)|locksmith\w*|paving|asphalt|masonry|bricklay\w*|concrete|siding|flooring|floor (install\w*|refinish\w*)|til(e|ing) (work|install\w*)|snow removal|auto repair|car repair|mechanics?|chimneys?|junk removal|upholster\w*)\b/i;
export const mentionsOtherTrade = (text: string): boolean => OTHER_TRADE.test(text);
export const ONLY_FOUR_TRADES = `Fixerity covers ${CATEGORIES.join(', ').replace(/, ([^,]*)$/, ' and $1')} work only for now, so I cannot take on or learn anything about other trades.`;

/**
 * Notes the owner asks the agent to forget, by conversation ("forget the warranty note").
 * Returns indexes into `existing`. Used when no language model picked them.
 */
export const isForgetRequest = (message: string): boolean => /^\s*(please\s+)?(forget|remove|delete|drop|scrap)\b/i.test(message);
export function parseForget(message: string, existing: readonly KnowledgeStatement[]): number[] {
  if (!isForgetRequest(message)) return [];
  const words = (message.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => (/^\d+$/.test(w) || w.length >= 4) && !FILLER.has(w) && !FORGET_WORDS.has(w));
  if (words.length === 0) return [];
  const out: number[] = [];
  existing.forEach((k, i) => {
    const text = `${KNOWLEDGE_TOPIC_LABEL[k.topic]} ${k.trade ?? ''} ${k.statement}`.toLowerCase();
    const hit = words.filter((w) => text.includes(/^\d+$/.test(w) ? w : w.slice(0, 5))).length;
    if (hit > 0 && hit / words.length >= 0.5) out.push(i);
  });
  return out;
}
const FORGET_WORDS = new Set(['forget', 'remove', 'delete', 'drop', 'scrap', 'please', 'note', 'notes', 'about', 'what', 'said', 'thing', 'part']);

export interface KnowledgeOutcome {
  /** statements to store */
  add: KnowledgeStatement[];
  /** something about a trade the platform does not cover was said and refused */
  otherTrade: boolean;
  /** the question the owner chose not to answer */
  skipped: string | null;
  learned: string[];
  declined: string[];
}

/**
 * Decides what to store from one message.
 * `pending` is the question the agent asked last, if the owner is now answering it;
 * `nothingElseLearned` is true when the message changed no fixed rule.
 */
export function applyKnowledge(input: { stated: readonly KnowledgeStatement[]; existing: readonly KnowledgeStatement[]; pending: KnowledgeQuestion | null; message: string; nothingElseLearned: boolean }): KnowledgeOutcome {
  const { pending, message } = input;
  const out: KnowledgeOutcome = { add: [], otherTrade: false, skipped: null, learned: [], declined: [] };

  let stated: KnowledgeStatement[] = input.stated
    .filter((k) => KNOWLEDGE_TOPICS.includes(k.topic) && typeof k.statement === 'string')
    .map((k) => ({ topic: k.topic, trade: k.trade && CATEGORIES.includes(k.trade) ? k.trade : null, statement: tidy(k.statement) }))
    .filter((k) => k.statement.length >= 2)
    .filter((k) => isGrounded(k.statement, message) && (k.topic === 'flexibility' || !RESTATES_RULE.test(k.statement)));
  // an answer to a trade question belongs to that trade
  if (pending?.trade) stated = stated.map((k) => (k.topic === pending.topic && !k.trade ? { ...k, trade: pending.trade } : k));

  if (pending && stated.length === 0 && input.nothingElseLearned) {
    if (isSkipAnswer(message)) out.skipped = pending.key;
    // a plain answer the interpreter made nothing of is kept in the owner's own words
    else if (!SMALL_TALK_RE.test(message) && tidy(message).length >= 2) stated = [{ topic: pending.topic, trade: pending.trade, statement: tidy(message) }];
  }

  // only the platform's four trades can be learned about
  const foreign = stated.filter((k) => mentionsOtherTrade(k.statement));
  if (foreign.length) {
    out.otherTrade = true;
    out.declined.push(`${ONLY_FOUR_TRADES} I left out: ${foreign.map((k) => `“${k.statement}”`).join(', ')}`);
    stated = stated.filter((k) => !foreign.includes(k));
  }

  const room = Math.max(0, MAX_KNOWLEDGE_ITEMS - input.existing.length);
  for (const k of stated.slice(0, MAX_KNOWLEDGE_PER_MESSAGE)) {
    const known = [...input.existing, ...out.add].some((e) => e.topic === k.topic && e.trade === k.trade && same(e.statement, k.statement));
    if (known) continue;
    if (out.add.length >= room) {
      out.declined.push(`I can keep up to ${MAX_KNOWLEDGE_ITEMS} notes about your business and that limit is reached. Remove one you no longer need and tell me again.`);
      break;
    }
    out.add.push(k);
    out.learned.push(`${KNOWLEDGE_TOPIC_LABEL[k.topic]}${k.trade ? ` (${k.trade})` : ''}: ${k.statement}`);
  }
  if (out.add.some((k) => k.topic === 'payment' && /\b(cash|che(ck|que)s?|zelle|venmo|bank transfer)\b/i.test(k.statement))) {
    out.declined.push('Jobs booked through Fixerity are paid by card through Fixerity and released to you after the job, so I cannot arrange direct payment for those. I kept your preference on record.');
  }
  return out;
}

/* ---------- keyword interpreter (used when no language model is available) ---------- */

/** Sentences that state one of the fixed rules; those are handled by the rule parser, not kept as notes. */
const RULE_SENTENCE = /\brepairs?\b|install|new (home|build|construction)|\bzip\b|\b\d{5}\b|\bkm\b|\bmiles?\b|(per|an|a)\s*h(ou)?r\b|\bmin(imum)?\b|\bmax(imum)?\b|weekends?|evenings?|emergenc|same.day|urgent|auto.?accept|ask me (first|before)|licen[sc]e|insur|calendar/i;

const TOPIC_PATTERNS: [KnowledgeTopic, RegExp][] = [
  ['exclusion', /(don'?t|do not|never|won'?t|will not)\s+(work on|work in|touch|service|handle)/i],
  ['materials', /\b(materials?|parts|fixtures?|supplies)\b/i],
  ['warranty', /warrant|guarantee/i],
  ['payment', /\b(cash|cards?|che(ck|que)s?|deposit|invoice|bank transfer|zelle|venmo|up ?front)\b/i],
  ['experience', /\b\d+\s*\+?\s*years?\b|certif|\bepa\b|journeyman|master (plumber|electrician)/i],
  ['property', /commercial|residential|apartments?|condos?|crawl ?spaces?|\blifts?\b|elevators?|storeys?|stories|high.?rise|mobile homes?/i],
  ['flexibility', /flexib|for the right job|make an exception|can stretch|willing to/i],
  ['approval', /(check|clear) (it )?with me|run it by me|need my (ok|approval)|my approval/i],
  ['specialty', /speciali[sz]|\bbrands?\b|tankless|heat pumps?|mini.?splits?|ev chargers?|boilers?|water heaters?|panel upgrades?|generators?/i],
];

const TRADE_WORDS: [Category, RegExp][] = [
  ['HVAC', /hvac|furnace|heat pumps?|mini.?splits?|boilers?|air.?condition/i],
  ['Plumbing', /plumb|tankless|water heaters?|drains?|sewer|repip/i],
  ['Electrical', /electric|ev chargers?|panel upgrades?|rewir|generators?/i],
];

export function parseKnowledge(text: string): KnowledgeStatement[] {
  const out: KnowledgeStatement[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim())) {
    if (sentence.length < 6 || RULE_SENTENCE.test(sentence)) continue;
    const topic = TOPIC_PATTERNS.find(([, re]) => re.test(sentence))?.[0];
    if (!topic) continue;
    const trades = TRADE_WORDS.filter(([, re]) => re.test(sentence)).map(([c]) => c);
    out.push({ topic, trade: trades.length === 1 ? trades[0]! : null, statement: tidy(sentence) });
  }
  return out.slice(0, MAX_KNOWLEDGE_PER_MESSAGE);
}
