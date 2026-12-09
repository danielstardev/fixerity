import { CATEGORIES, type Category, type Complexity, type UrgencyTier } from './enums.js';
import { PLATFORM_CAP_CENTS } from './pricing.js';
import { SUB_TYPES, TAXONOMY_VERSION, findSubType, type SubTypeDef } from './taxonomy.js';

/** Customer Agent: preprocessing, urgency, clarification and JSR assembly (source 2.1). */

export const CA_CONFIDENCE_THRESHOLD = 0.75;
export const CA_MAX_CLARIFICATIONS = 2;
export const CA_MAX_INPUT_CHARS = 500;
export const CA_MAX_NARRATIVE_CHARS = 300;
export const CA_MAX_CONCURRENT_INTENTS = 3;
export const CA_MAX_ATTACHMENTS = 3;
export const NEEDS_REVIEW_DELAY_MINUTES = 15;

/* ---------- Preprocessing ---------- */

const PII_PATTERNS: [RegExp, string][] = [
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[number]'], // card-like digit runs
  [/\b\d{3}-\d{2}-\d{4}\b/g, '[number]'], // SSN-like
  [/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone]'],
  [/\b\d{1,6}\s+(?:[A-Za-z0-9.]+\s){0,3}(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl)\b\.?/gi, '[address]'],
];

const ABBREVIATIONS: [RegExp, string][] = [
  [/\ba\/c\b/gi, 'air conditioning'],
  [/\bac\b/gi, 'air conditioning'],
  [/\bw\/o\b/gi, 'without'],
  [/\bw\//gi, 'with '],
  [/\bbthrm\b|\bbathrm\b/gi, 'bathroom'],
  [/\bkit\.\b/gi, 'kitchen'],
  [/\bwh\b/gi, 'water heater'],
  [/\bh2o\b/gi, 'water'],
  [/\btstat\b|\bt-stat\b/gi, 'thermostat'],
  [/\basap\b/gi, 'as soon as possible'],
  [/\bwon't\b|\bwont\b/gi, 'wont'],
  [/\bdoesn't\b|\bdoesnt\b/gi, 'does not'],
  [/\bisn't\b|\bisnt\b/gi, 'is not'],
];

export class InputTooLongError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor(readonly length: number) {
    super(`description is ${length} characters after normalization (max ${CA_MAX_INPUT_CHARS})`);
  }
}

export function stripPii(text: string): string {
  return PII_PATTERNS.reduce((t, [re, rep]) => t.replace(re, rep), text);
}

export function normalizeDescription(raw: string): string {
  let t = raw.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ');
  t = stripPii(t);
  for (const [re, rep] of ABBREVIATIONS) t = t.replace(re, rep);
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length === 0) throw Object.assign(new Error('description is empty'), { code: 'INVALID_INPUT' });
  if (t.length > CA_MAX_INPUT_CHARS) throw new InputTooLongError(t.length);
  return t;
}

export function toNarrative(normalized: string): string {
  if (normalized.length <= CA_MAX_NARRATIVE_CHARS) return normalized;
  const cut = normalized.slice(0, CA_MAX_NARRATIVE_CHARS - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 200 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/* ---------- Urgency ---------- */

// Order matters: negated / relaxed phrases are tested before the urgent ones they contain.
const URGENCY_RULES: [RegExp, UrgencyTier, string][] = [
  [/\b(not urgent|no rush|no hurry|whenever|when you can|next week|sometime|flexible)\b/i, 'T3', 'relaxed'],
  [/\b(emergency|urgent|as soon as possible|right now|immediately|today|tonight|this morning|this afternoon|flooding|flooded|burst)\b/i, 'T1', 'immediate'],
  [/\b(tomorrow)\b/i, 'T2', 'next-day'],
  [/\b(this week|in a few days|couple of days|day after tomorrow)\b/i, 'T3', 'this-week'],
];
/** DECISION: with no temporal language the default tier is T2 (documented). */
export const DEFAULT_URGENCY: UrgencyTier = 'T2';

export function inferUrgency(normalized: string, explicit?: UrgencyTier | null): { tier: UrgencyTier; source: 'explicit' | 'inferred' | 'default'; token?: string } {
  if (explicit) return { tier: explicit, source: 'explicit' };
  for (const [re, tier] of URGENCY_RULES) {
    const m = re.exec(normalized);
    if (m) return { tier, source: 'inferred', token: m[0].toLowerCase() };
  }
  return { tier: DEFAULT_URGENCY, source: 'default' };
}

/* ---------- Safety guidance ---------- */

const SAFETY_RULES: [RegExp, string][] = [
  [/\b(gas smell|smell(s)? (of )?gas|gas leak|carbon monoxide|co alarm)\b/i, 'If you smell gas or a carbon monoxide alarm is sounding, leave the building now and call 911 or your gas utility from outside.'],
  [/\b(sparks?|sparking|burning smell|smoke|on fire|electrical fire|shock(ed)?)\b/i, 'If there are sparks, smoke or a burning smell, switch off power at the breaker if it is safe to do so and call 911 for any fire.'],
  [/\b(flooding|flooded|burst pipe|pipe burst|sewage)\b/i, 'If water is flooding, shut off the main water valve if you can reach it safely and keep clear of water near electrical outlets.'],
];
export const SAFETY_DISCLAIMER = 'Fixerity does not provide emergency dispatch and cannot guarantee an emergency response time.';

export function safetyGuidance(normalized: string): string | null {
  const hits = SAFETY_RULES.filter(([re]) => re.test(normalized)).map(([, msg]) => msg);
  return hits.length ? `${hits.join(' ')} ${SAFETY_DISCLAIMER}` : null;
}

/* ---------- Classification ---------- */

export interface ClassificationResult {
  category: Category | null;
  subType: string | null;
  confidence: number; // 0..1
  /** which classifier produced this (never presented as a trained model when it is not one) */
  source: 'openai' | 'local-keyword' | 'ops-manual';
  model?: string;
}

export interface ClarificationAnswer {
  questionId: string;
  optionId: string;
}

export interface ClassifierInput {
  /** PII-stripped, normalized text — the only customer text a classifier may receive */
  text: string;
  answers: { question: string; answer: string; implies?: QuestionOption['implies'] }[];
}

export interface Classifier {
  readonly name: ClassificationResult['source'];
  classify(input: ClassifierInput): Promise<ClassificationResult>;
}

/**
 * Local deterministic keyword classifier. It is NOT a trained model: confidence values are
 * fixtures chosen so that clear descriptions pass the 0.75 threshold and vague ones do not.
 */
export const KEYWORD_CONFIDENCE = { strong: 0.92, single: 0.82, ambiguous: 0.55, answered: 0.9, none: 0.2 } as const;

function countHits(text: string, def: SubTypeDef): number {
  const hay = ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ')} `;
  return def.keywords.reduce((n, k) => (hay.includes(` ${k} `) ? n + (k.includes(' ') ? 2 : 1) : n), 0);
}

export function classifyByKeywords(input: ClassifierInput): ClassificationResult {
  const base = { source: 'local-keyword' as const };
  // A clarification answer that names a category/sub-type is the strongest signal available.
  const implied = [...input.answers].reverse().find((a) => a.implies?.category);
  const scores = SUB_TYPES.map((def) => ({ def, hits: countHits(input.text, def) })).filter((s) => s.hits > 0);

  if (implied?.implies?.category) {
    const cat = implied.implies.category;
    const sub =
      implied.implies.subType ??
      scores.filter((s) => s.def.category === cat).sort((a, b) => b.hits - a.hits)[0]?.def.subType ??
      null;
    if (sub && findSubType(cat, sub)) return { ...base, category: cat, subType: sub, confidence: KEYWORD_CONFIDENCE.answered };
    return { ...base, category: cat, subType: null, confidence: KEYWORD_CONFIDENCE.ambiguous };
  }

  if (scores.length === 0) return { ...base, category: null, subType: null, confidence: KEYWORD_CONFIDENCE.none };
  scores.sort((a, b) => b.hits - a.hits || a.def.subType.localeCompare(b.def.subType));
  const top = scores[0]!;
  const rivalCategory = scores.find((s) => s.def.category !== top.def.category && s.hits >= top.hits);
  if (rivalCategory) return { ...base, category: top.def.category, subType: top.def.subType, confidence: KEYWORD_CONFIDENCE.ambiguous };
  return {
    ...base,
    category: top.def.category,
    subType: top.def.subType,
    confidence: top.hits >= 2 ? KEYWORD_CONFIDENCE.strong : KEYWORD_CONFIDENCE.single,
  };
}

export const keywordClassifier: Classifier = {
  name: 'local-keyword',
  classify: async (input) => classifyByKeywords(input),
};

/** Reject anything a classifier returns that is outside the controlled vocabulary. */
export function sanitizeClassification(r: ClassificationResult): ClassificationResult {
  const category = r.category && (CATEGORIES as readonly string[]).includes(r.category) ? r.category : null;
  const subType = category && r.subType && findSubType(category, r.subType) ? r.subType : null;
  let confidence = Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0;
  // Without a valid category AND sub-type there is no scope to stand behind.
  if (!category || !subType) confidence = Math.min(confidence, 0.5);
  return { ...r, category, subType, confidence: Math.round(confidence * 1000) / 1000 };
}

/* ---------- Clarification question bank ---------- */

export interface QuestionOption {
  id: string;
  label: string;
  implies?: { category?: Category; subType?: string };
}
export interface ClarificationQuestion {
  id: string;
  /** category the question is keyed on; 'UNKNOWN' = no usable classification yet */
  key: Category | 'UNKNOWN';
  text: string;
  options: QuestionOption[];
}

export const QUESTION_BANK: ClarificationQuestion[] = [
  {
    id: 'q_trade',
    key: 'UNKNOWN',
    text: 'Which of these best describes the problem?',
    options: [
      { id: 'water', label: 'Water, drains or pipes', implies: { category: 'Plumbing' } },
      { id: 'air', label: 'Heating or cooling', implies: { category: 'HVAC' } },
      { id: 'power', label: 'Power, wiring or lights', implies: { category: 'Electrical' } },
      { id: 'other', label: 'General repair or installation', implies: { category: 'General' } },
      { id: 'unsure', label: "I'm not sure" },
    ],
  },
  {
    id: 'q_plumbing',
    key: 'Plumbing',
    text: 'What is happening with the plumbing?',
    options: [
      { id: 'leak', label: 'Something is leaking or dripping', implies: { category: 'Plumbing', subType: 'leak_repair' } },
      { id: 'clog', label: 'A drain is clogged or slow', implies: { category: 'Plumbing', subType: 'drain_clog' } },
      { id: 'toilet', label: 'A toilet problem', implies: { category: 'Plumbing', subType: 'toilet_repair' } },
      { id: 'hot', label: 'No hot water', implies: { category: 'Plumbing', subType: 'water_heater_repair' } },
      { id: 'install', label: 'Install a faucet or fixture', implies: { category: 'Plumbing', subType: 'faucet_fixture_install' } },
      { id: 'unsure', label: 'Something else' },
    ],
  },
  {
    id: 'q_hvac',
    key: 'HVAC',
    text: 'What is happening with heating or cooling?',
    options: [
      { id: 'cool', label: 'Not cooling', implies: { category: 'HVAC', subType: 'ac_repair' } },
      { id: 'heat', label: 'Not heating', implies: { category: 'HVAC', subType: 'furnace_repair' } },
      { id: 'tstat', label: 'Thermostat problem', implies: { category: 'HVAC', subType: 'thermostat' } },
      { id: 'tune', label: 'Routine maintenance', implies: { category: 'HVAC', subType: 'hvac_maintenance' } },
      { id: 'unsure', label: 'Something else' },
    ],
  },
  {
    id: 'q_electrical',
    key: 'Electrical',
    text: 'What is happening with the electrics?',
    options: [
      { id: 'outlet', label: 'An outlet or switch is not working', implies: { category: 'Electrical', subType: 'outlet_switch' } },
      { id: 'breaker', label: 'A breaker keeps tripping', implies: { category: 'Electrical', subType: 'breaker_panel' } },
      { id: 'light', label: 'Install or fix a light', implies: { category: 'Electrical', subType: 'lighting_install' } },
      { id: 'wiring', label: 'Wiring problem or no power', implies: { category: 'Electrical', subType: 'wiring_repair' } },
      { id: 'unsure', label: 'Something else' },
    ],
  },
  {
    id: 'q_general',
    key: 'General',
    text: 'What kind of job is it?',
    options: [
      { id: 'small', label: 'Small handyman task', implies: { category: 'General', subType: 'handyman_small' } },
      { id: 'door', label: 'Door or window repair', implies: { category: 'General', subType: 'door_window' } },
      { id: 'wall', label: 'Drywall or painting', implies: { category: 'General', subType: 'drywall_paint' } },
      { id: 'appliance', label: 'Appliance installation', implies: { category: 'General', subType: 'appliance_install' } },
      { id: 'unsure', label: 'Something else' },
    ],
  },
];

/**
 * Pick the single highest-information-gain question not yet asked. With a category but no
 * confident sub-type, the category's own question splits the remaining outcomes best; with no
 * usable category the trade question does. Returns null when the bank is exhausted.
 */
export function selectClarificationQuestion(result: ClassificationResult, askedIds: readonly string[]): ClarificationQuestion | null {
  const preferred: (Category | 'UNKNOWN')[] = result.category ? [result.category, 'UNKNOWN'] : ['UNKNOWN'];
  for (const key of preferred) {
    const q = QUESTION_BANK.find((x) => x.key === key && !askedIds.includes(x.id));
    if (q) return q;
  }
  return null;
}

export function findQuestion(id: string): ClarificationQuestion | undefined {
  return QUESTION_BANK.find((q) => q.id === id);
}

/** What happens next in the clarification protocol (source 2.1.2). */
export function nextIntakeStep(
  result: ClassificationResult,
  roundsUsed: number,
  askedIds: readonly string[],
  threshold = CA_CONFIDENCE_THRESHOLD,
  maxRounds = CA_MAX_CLARIFICATIONS,
): { kind: 'RELEASE' } | { kind: 'ASK'; question: ClarificationQuestion } | { kind: 'NEEDS_REVIEW' } {
  if (result.confidence >= threshold && result.category && result.subType) return { kind: 'RELEASE' };
  if (roundsUsed >= maxRounds) return { kind: 'NEEDS_REVIEW' };
  const question = selectClarificationQuestion(result, askedIds);
  return question ? { kind: 'ASK', question } : { kind: 'NEEDS_REVIEW' };
}

/* ---------- Scope / complexity lookup ---------- */

export interface ScopeEstimate {
  complexity: Complexity;
  estimatedValueCents: number;
  scopeExceedsCeiling: boolean;
  taxonomyVersion: string;
}

export function estimateScope(category: Category, subType: string): ScopeEstimate {
  const def = findSubType(category, subType);
  if (!def) throw Object.assign(new Error(`unknown sub-type ${category}/${subType}`), { code: 'UNKNOWN_SUB_TYPE' });
  return {
    complexity: def.complexity,
    estimatedValueCents: def.p50ValueCents,
    scopeExceedsCeiling: def.p50ValueCents > PLATFORM_CAP_CENTS,
    taxonomyVersion: TAXONOMY_VERSION,
  };
}
