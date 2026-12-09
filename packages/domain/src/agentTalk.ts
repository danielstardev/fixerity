import { parseKnowledge, type KnowledgeStatement } from './agentKnowledge.js';
import { WEEKDAYS, type AvailabilityCalendar, type Weekday } from './availability.js';
import { classifyByKeywords } from './ca.js';
import { CATEGORIES, LICENSED_CATEGORIES, URGENCY_TIERS, type Category, type UrgencyTier } from './enums.js';
import { PLATFORM_CAP_CENTS } from './pricing.js';
import type { ShopAgentEditable } from './shopAgent.js';
import { SUB_TYPES, subTypesFor } from './taxonomy.js';

/**
 * Conversational agents. An owner trains the shop's agent, and a customer briefs their agent, in
 * plain language. An interpreter (a language model, or the keyword parser below when no model is
 * available) turns one message into one of the *update* shapes here; everything after that is
 * deterministic: updates are validated, merged into the stored record with the same rules as a
 * hand-edited record, and the agent's reply is built from what was actually saved. The model never
 * writes a record and never writes the reply.
 */

/* ---------------------------------------------------------------------------------------------
 * Shop side
 * ------------------------------------------------------------------------------------------- */

export type WorkScope = 'all' | 'repairs_only' | 'installs_only';

export interface ShopTrainingUpdate {
  service_categories: Category[] | null;
  work_scope: WorkScope | null;
  zip: string | null;
  service_radius_km: number | null;
  /** "I only work in my own ZIP code" */
  own_zip_only: boolean | null;
  hourly_rate_dollars: number | null;
  min_job_dollars: number | null;
  max_job_dollars: number | null;
  working_days: Weekday[] | null;
  /** HH:MM, 24-hour */
  day_start: string | null;
  day_end: string | null;
  /** takes same-day / emergency jobs */
  accepts_urgent: boolean | null;
  auto_accept: boolean | null;
  license_numbers: Partial<Record<Category, string>> | null;
  /** a licence number given without saying which trade it is for */
  license_number_unassigned: string | null;
  /** YYYY-MM-DD */
  insurance_expiry: string | null;
  /** things the owner asked for that the agent cannot do; echoed back honestly */
  unsupported: string[];
  /** what the owner said about how they work that no fixed rule holds (see agentKnowledge.ts) */
  knowledge: KnowledgeStatement[];
  /** 1-based numbers of already-held notes the owner asks to forget or corrects (model only) */
  forget_notes: number[];
}

export const EMPTY_SHOP_UPDATE: ShopTrainingUpdate = {
  service_categories: null,
  work_scope: null,
  zip: null,
  service_radius_km: null,
  own_zip_only: null,
  hourly_rate_dollars: null,
  min_job_dollars: null,
  max_job_dollars: null,
  working_days: null,
  day_start: null,
  day_end: null,
  accepts_urgent: null,
  auto_accept: null,
  license_numbers: null,
  license_number_unassigned: null,
  insurance_expiry: null,
  unsupported: [],
  knowledge: [],
  forget_notes: [],
};

/** Sub-types that are new work (installations, replacements, builds); everything else is repair/service. */
export const INSTALL_SUB_TYPES: ReadonlySet<string> = new Set([
  'faucet_fixture_install',
  'repipe',
  'system_install',
  'lighting_install',
  'ceiling_fan',
  'ev_charger',
  'panel_upgrade',
  'appliance_install',
  'carpentry',
]);

/**
 * ZIP codes the demo metro understands, with approximate centres (fixtures, not survey data).
 * A real deployment replaces this with a geocoding provider.
 */
export const DEMO_ZIP_CENTROIDS: Record<string, { lat: number; lng: number; place: string }> = {
  '98101': { lat: 47.6097, lng: -122.3331, place: 'Seattle' },
  '98103': { lat: 47.6733, lng: -122.3426, place: 'Seattle' },
  '98115': { lat: 47.6849, lng: -122.2968, place: 'Seattle' },
  '98004': { lat: 47.6101, lng: -122.2015, place: 'Bellevue' },
  '98006': { lat: 47.5577, lng: -122.1512, place: 'Bellevue' },
  '98033': { lat: 47.6769, lng: -122.206, place: 'Kirkland' },
  '98052': { lat: 47.674, lng: -122.1215, place: 'Redmond' },
  '98402': { lat: 47.2529, lng: -122.4443, place: 'Tacoma' },
  '98407': { lat: 47.2884, lng: -122.5107, place: 'Tacoma' },
};

export const SHOP_AGENT_DEFAULTS = {
  service_radius_km: 25,
  own_zip_radius_km: 5,
  base_rate_cents_per_hr: 9500,
  minimum_job_value_cents: 0,
  maximum_job_value_cents: PLATFORM_CAP_CENTS,
  timezone: 'America/Los_Angeles',
  working_days: ['mon', 'tue', 'wed', 'thu', 'fri'] as Weekday[],
  day_start: '08:00',
  day_end: '17:00',
  auto_accept_threshold: 0.6,
} as const;

/** What the agent has understood before a complete record can be written. */
export interface ShopDraft {
  config: Partial<ShopAgentEditable>;
  work_scope?: WorkScope;
  zip?: string;
  working_days?: Weekday[];
  day_start?: string;
  day_end?: string;
  pending_license?: string;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const money = (cents: number): string => `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const DAY_LABEL: Record<Weekday, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

function subTypesForScope(categories: Category[], scope: WorkScope): ShopAgentEditable['service_sub_types'] {
  if (scope === 'all') return { accept_all: true };
  const out: Partial<Record<Category, string[]>> = {};
  for (const c of categories) {
    const list = subTypesFor(c)
      .filter((s) => INSTALL_SUB_TYPES.has(s.subType) === (scope === 'installs_only'))
      .map((s) => s.subType);
    // A trade with nothing on that side keeps all of its work rather than silently taking none.
    out[c] = list.length ? list : subTypesFor(c).map((s) => s.subType);
  }
  return out;
}

function calendarOf(days: Weekday[], start: string, end: string, timezone: string, previous?: AvailabilityCalendar): AvailabilityCalendar {
  const weekly = Object.fromEntries(WEEKDAYS.map((d) => [d, days.includes(d) ? [{ start, end }] : []])) as AvailabilityCalendar['weekly'];
  return { timezone, weekly, overrides: previous?.overrides ?? [] };
}

/** The first weekly interval and the working days of a stored calendar (for partial updates). */
function calendarShape(cal: AvailabilityCalendar | undefined): { days: Weekday[]; start: string; end: string } {
  const days = cal ? WEEKDAYS.filter((d) => (cal.weekly[d] ?? []).length > 0) : [];
  const first = cal ? days.map((d) => cal.weekly[d]![0]!)[0] : undefined;
  return {
    days: days.length ? [...days] : [...SHOP_AGENT_DEFAULTS.working_days],
    start: first?.start ?? SHOP_AGENT_DEFAULTS.day_start,
    end: first?.end ?? SHOP_AGENT_DEFAULTS.day_end,
  };
}

export interface ShopTrainingOutcome {
  draft: ShopDraft;
  /** fields of the stored record that this message changes */
  patch: Partial<ShopAgentEditable>;
  /** plain sentences: what the agent learned from this message */
  learned: string[];
  /** plain sentences: what it could not take on, and why */
  declined: string[];
}

/**
 * Merges one interpreted message into the draft / stored configuration. Pure: no I/O.
 * `current` is the stored configuration, or null before the first complete save.
 */
export function applyShopTraining(update: ShopTrainingUpdate, current: ShopAgentEditable | null, previousDraft: ShopDraft | null): ShopTrainingOutcome {
  const draft: ShopDraft = { ...(previousDraft ?? { config: {} }), config: { ...(previousDraft?.config ?? {}) } };
  const patch: Partial<ShopAgentEditable> = {};
  const learned: string[] = [];
  const declined: string[] = [...update.unsupported.map((u) => u.trim()).filter(Boolean).slice(0, 5)];
  const known = <K extends keyof ShopAgentEditable>(k: K): ShopAgentEditable[K] | undefined => (patch[k] ?? draft.config[k] ?? current?.[k]) as ShopAgentEditable[K] | undefined;

  // trades
  const cats = update.service_categories ? CATEGORIES.filter((c) => update.service_categories!.includes(c)) : null;
  const knownCats = draft.config.service_categories ?? current?.service_categories ?? [];
  // An interpreter may repeat trades the agent already knows; only a change is news.
  const catsChanged = !!cats && cats.length > 0 && (cats.length !== knownCats.length || cats.some((c) => !knownCats.includes(c)));
  if (cats && catsChanged) {
    patch.service_categories = cats;
    learned.push(`I take ${cats.join(', ')} jobs.`);
  }
  // repairs vs new work
  // For a stored record the scope is read back from its sub-types, so changing trades keeps it.
  const storedScope = ((): WorkScope | null => {
    if (!current || 'accept_all' in current.service_sub_types) return null;
    const ids = Object.values(current.service_sub_types as Partial<Record<Category, string[]>>).flat().filter((s): s is string => !!s);
    const installs = ids.filter((s) => INSTALL_SUB_TYPES.has(s)).length;
    return ids.length && installs === ids.length ? 'installs_only' : ids.length && installs === 0 ? 'repairs_only' : null;
  })();
  const scope = update.work_scope ?? draft.work_scope ?? storedScope;
  if (update.work_scope) draft.work_scope = update.work_scope;
  const categories = known('service_categories');
  if (categories && (update.work_scope || (catsChanged && scope))) {
    patch.service_sub_types = subTypesForScope(categories, scope ?? 'all');
    if (update.work_scope) {
      learned.push(update.work_scope === 'installs_only' ? 'New installations and new-build work only — I turn repair jobs away.' : update.work_scope === 'repairs_only' ? 'Repairs and service calls only — I turn installation jobs away.' : 'Both repairs and new installations.');
    }
  } else if (cats && catsChanged && !current) {
    patch.service_sub_types = { accept_all: true };
  } else if (cats && catsChanged && current && !('accept_all' in current.service_sub_types)) {
    // a hand-picked list cannot be carried over to different trades: take all work in the new ones
    patch.service_sub_types = subTypesForScope(cats, 'all');
  }

  // where
  if (update.zip) {
    const z = DEMO_ZIP_CENTROIDS[update.zip];
    if (z) {
      draft.zip = update.zip;
      patch.base_location = { lat: z.lat, lng: z.lng };
      learned.push(`I am based in ${z.place} ${update.zip}.`);
    } else {
      declined.push(`ZIP code ${update.zip} is outside the area Fixerity serves in this demo (${Object.keys(DEMO_ZIP_CENTROIDS).join(', ')}).`);
    }
  }
  if (update.own_zip_only) {
    patch.service_radius_km = SHOP_AGENT_DEFAULTS.own_zip_radius_km;
    learned.push(`I only take jobs close to your own ZIP code (within ${SHOP_AGENT_DEFAULTS.own_zip_radius_km} km).`);
  } else if (update.service_radius_km !== null) {
    const r = Math.round(update.service_radius_km * 10) / 10;
    if (r >= 1 && r <= 80) {
      patch.service_radius_km = r;
      learned.push(`I take jobs within ${r} km of your base.`);
    } else {
      declined.push('The travel distance has to be between 1 and 80 km.');
    }
  }

  // money
  if (update.hourly_rate_dollars !== null) {
    const c = Math.round(update.hourly_rate_dollars * 100);
    if (c > 0 && c <= 100_000) {
      patch.base_rate_cents_per_hr = c;
      learned.push(`Your rate is ${money(c)} an hour.`);
    } else declined.push('That hourly rate does not look right — tell me a rate in dollars per hour.');
  }
  let min = update.min_job_dollars !== null ? Math.round(update.min_job_dollars * 100) : null;
  let max = update.max_job_dollars !== null ? Math.round(update.max_job_dollars * 100) : null;
  if (min !== null && min > PLATFORM_CAP_CENTS) {
    declined.push(`A minimum job size of ${money(min)} is above the ${money(PLATFORM_CAP_CENTS)} limit for jobs booked through Fixerity today, so I could never accept a job. I left your minimum unchanged.`);
    min = null;
  }
  if (max !== null && max > PLATFORM_CAP_CENTS) {
    declined.push(`Jobs booked through Fixerity are limited to ${money(PLATFORM_CAP_CENTS)} today, so I set your largest job to that.`);
    max = PLATFORM_CAP_CENTS;
  }
  if (min !== null && min >= 0) {
    const curMax = max ?? known('maximum_job_value_cents') ?? SHOP_AGENT_DEFAULTS.maximum_job_value_cents;
    if (min > curMax) declined.push('Your smallest job cannot be larger than your largest job.');
    else {
      patch.minimum_job_value_cents = min;
      learned.push(min === 0 ? 'No minimum job size.' : `I turn away jobs worth less than ${money(min)}.`);
    }
  }
  if (max !== null && max > 0) {
    const curMin = patch.minimum_job_value_cents ?? known('minimum_job_value_cents') ?? 0;
    if (max < curMin) declined.push('Your largest job cannot be smaller than your smallest job.');
    else {
      patch.maximum_job_value_cents = max;
      learned.push(`I turn away jobs worth more than ${money(max)}.`);
    }
  }

  // hours
  // "00:00" as a start is an interpreter's way of saying "no start given" (nobody opens at midnight
  // by saying "no evenings"); a real midnight start has to be said in so many words.
  const start = update.day_start && HHMM.test(update.day_start) && update.day_start !== '00:00' ? update.day_start : null;
  const end = update.day_end && HHMM.test(update.day_end) ? update.day_end : null;
  const days = update.working_days ? WEEKDAYS.filter((d) => update.working_days!.includes(d)) : null;
  if (days?.length || start || end) {
    const base = calendarShape(known('availability_calendar'));
    const d = days?.length ? [...days] : (draft.working_days ?? base.days);
    const s = start ?? draft.day_start ?? base.start;
    const e = end ?? draft.day_end ?? base.end;
    if (s < e) {
      draft.working_days = d;
      draft.day_start = s;
      draft.day_end = e;
      patch.availability_calendar = calendarOf(d, s, e, known('availability_calendar')?.timezone ?? SHOP_AGENT_DEFAULTS.timezone, known('availability_calendar'));
      learned.push(`I only offer appointments ${d.map((x) => DAY_LABEL[x]).join(', ')}, ${s}–${e}.`);
    } else declined.push('Your working day has to start before it ends.');
  }
  if (update.accepts_urgent !== null) {
    patch.preferred_urgency_tiers = update.accepts_urgent ? [...URGENCY_TIERS] : (['T2', 'T3'] as UrgencyTier[]);
    learned.push(update.accepts_urgent ? 'I take same-day and emergency jobs.' : 'I turn away same-day and emergency jobs.');
  }
  if (update.auto_accept !== null) {
    patch.auto_accept_threshold = update.auto_accept ? SHOP_AGENT_DEFAULTS.auto_accept_threshold : null;
    learned.push(update.auto_accept ? 'I accept good matches for you without asking first.' : 'I ask you before accepting any job.');
  }

  // credentials
  const licences: Partial<Record<Category, string>> = { ...(known('license_numbers') ?? {}) };
  let licenceChanged = false;
  const valid = (n: string): boolean => n.trim().length >= 3 && n.trim().length <= 64;
  for (const c of CATEGORIES) {
    const n = update.license_numbers?.[c];
    if (n && valid(n)) {
      licences[c] = n.trim();
      licenceChanged = true;
      learned.push(`Your ${c} licence number is ${n.trim()}. Fixerity will verify it.`);
    }
  }
  const loose = update.license_number_unassigned ?? draft.pending_license ?? null;
  if (loose && valid(loose)) {
    const need = (known('service_categories') ?? []).filter((c) => LICENSED_CATEGORIES.includes(c) && !licences[c]);
    if (need.length) {
      for (const c of need) licences[c] = loose.trim();
      licenceChanged = true;
      delete draft.pending_license;
      learned.push(`Your ${need.join(' and ')} licence number is ${loose.trim()}. Fixerity will verify it.`);
    } else if (update.license_number_unassigned) {
      draft.pending_license = loose.trim();
    }
  }
  if (licenceChanged) patch.license_numbers = licences;
  if (update.insurance_expiry && /^\d{4}-\d{2}-\d{2}$/.test(update.insurance_expiry)) {
    patch.insurance_expiry = update.insurance_expiry;
    learned.push(`Your insurance runs until ${update.insurance_expiry}.`);
  }

  draft.config = { ...draft.config, ...patch };
  return { draft, patch, learned, declined };
}

/** What is still needed before the first complete record can be saved, as questions, most important first. */
export function shopFirstSaveQuestions(draft: ShopDraft): { field: string; question: string }[] {
  const out: { field: string; question: string }[] = [];
  const cats = draft.config.service_categories;
  if (!cats?.length) out.push({ field: 'service_categories', question: `What kind of work do you do? (${CATEGORIES.map((c) => (c === 'General' ? 'general handyman work' : c)).join(', ')})` });
  if (!draft.config.base_location) out.push({ field: 'base_location', question: 'What ZIP code are you based in?' });
  for (const c of cats ?? []) {
    if (LICENSED_CATEGORIES.includes(c) && !draft.config.license_numbers?.[c]) out.push({ field: `license_numbers.${c}`, question: `What is your ${c} licence number? ${c} work needs a licence, and Fixerity verifies it before I go live.` });
  }
  return out;
}

/** Fills everything the owner did not mention with the platform defaults. Call only when nothing is missing. */
export function completeShopConfig(draft: ShopDraft): ShopAgentEditable {
  const c = draft.config;
  const D = SHOP_AGENT_DEFAULTS;
  return {
    service_categories: c.service_categories!,
    service_sub_types: c.service_sub_types ?? subTypesForScope(c.service_categories!, draft.work_scope ?? 'all'),
    service_radius_km: c.service_radius_km ?? D.service_radius_km,
    base_location: c.base_location!,
    base_rate_cents_per_hr: c.base_rate_cents_per_hr ?? D.base_rate_cents_per_hr,
    minimum_job_value_cents: c.minimum_job_value_cents ?? D.minimum_job_value_cents,
    maximum_job_value_cents: c.maximum_job_value_cents ?? D.maximum_job_value_cents,
    availability_calendar: c.availability_calendar ?? calendarOf(draft.working_days ?? [...D.working_days], draft.day_start ?? D.day_start, draft.day_end ?? D.day_end, D.timezone),
    auto_accept_threshold: c.auto_accept_threshold ?? null,
    preferred_urgency_tiers: c.preferred_urgency_tiers ?? [...URGENCY_TIERS],
    license_numbers: c.license_numbers && Object.keys(c.license_numbers).length ? c.license_numbers : null,
    insurance_expiry: c.insurance_expiry ?? null,
  };
}

/** The agent's rules in plain sentences ("what your agent knows"). */
export function describeShopAgent(cfg: ShopAgentEditable): { label: string; value: string }[] {
  const subs = cfg.service_sub_types;
  let work = 'All kinds of work in those trades';
  if (!('accept_all' in subs)) {
    const ids = Object.values(subs as Partial<Record<Category, string[]>>).flat().filter((s): s is string => !!s);
    const installs = ids.filter((s) => INSTALL_SUB_TYPES.has(s)).length;
    if (ids.length && installs === ids.length) work = 'New installations and new-build work only';
    else if (ids.length && installs === 0) work = 'Repairs and service calls only';
    else work = ids.map((id) => SUB_TYPES.find((s) => s.subType === id)?.label ?? id).join(', ');
  }
  const shape = calendarShape(cfg.availability_calendar);
  const zip = Object.entries(DEMO_ZIP_CENTROIDS).find(([, z]) => Math.abs(z.lat - cfg.base_location.lat) < 1e-4 && Math.abs(z.lng - cfg.base_location.lng) < 1e-4);
  return [
    { label: 'Trades', value: cfg.service_categories.join(', ') },
    { label: 'Kind of work', value: work },
    { label: 'Area', value: `Within ${cfg.service_radius_km} km of ${zip ? `${zip[1].place} ${zip[0]}` : 'your base'}` },
    { label: 'Job size', value: `${cfg.minimum_job_value_cents === 0 ? 'No minimum' : `At least ${money(cfg.minimum_job_value_cents)}`}, up to ${money(cfg.maximum_job_value_cents)}` },
    { label: 'Rate', value: `${money(cfg.base_rate_cents_per_hr)} an hour` },
    { label: 'Working hours', value: `${shape.days.map((d) => DAY_LABEL[d]).join(', ')}, ${shape.start}–${shape.end}` },
    { label: 'Urgent jobs', value: cfg.preferred_urgency_tiers.includes('T1') ? 'Takes same-day and emergency jobs' : 'No same-day or emergency jobs' },
    { label: 'Accepting jobs', value: cfg.auto_accept_threshold === null ? 'Asks you before accepting' : 'Accepts good matches for you automatically' },
  ];
}

/**
 * The rules the owner has stated so far, before the agent has everything it needs to be saved.
 * Only what was actually said is listed: nothing is filled in with a default here.
 */
export function describeShopDraft(draft: ShopDraft): { label: string; value: string }[] {
  const c = draft.config;
  const out: { label: string; value: string }[] = [];
  if (c.service_categories?.length) out.push({ label: 'Trades', value: c.service_categories.join(', ') });
  if (draft.work_scope === 'installs_only') out.push({ label: 'Kind of work', value: 'New installations and new-build work only' });
  if (draft.work_scope === 'repairs_only') out.push({ label: 'Kind of work', value: 'Repairs and service calls only' });
  const loc = c.base_location;
  const zip = loc ? Object.entries(DEMO_ZIP_CENTROIDS).find(([, z]) => Math.abs(z.lat - loc.lat) < 1e-4 && Math.abs(z.lng - loc.lng) < 1e-4) : undefined;
  const place = zip ? `${zip[1].place} ${zip[0]}` : null;
  if (c.service_radius_km !== undefined) out.push({ label: 'Area', value: `Within ${c.service_radius_km} km of ${place ?? 'your base'}` });
  else if (place) out.push({ label: 'Area', value: `Based in ${place}` });
  const min = c.minimum_job_value_cents;
  const max = c.maximum_job_value_cents;
  if (min !== undefined || max !== undefined) {
    const low = min === undefined ? null : min === 0 ? 'No minimum' : `At least ${money(min)}`;
    const high = max === undefined ? null : low ? `up to ${money(max)}` : `Up to ${money(max)}`;
    out.push({ label: 'Job size', value: [low, high].filter((p): p is string => p !== null).join(', ') });
  }
  if (c.base_rate_cents_per_hr !== undefined) out.push({ label: 'Rate', value: `${money(c.base_rate_cents_per_hr)} an hour` });
  if (c.availability_calendar) {
    const shape = calendarShape(c.availability_calendar);
    out.push({ label: 'Working hours', value: `${shape.days.map((d) => DAY_LABEL[d]).join(', ')}, ${shape.start}–${shape.end}` });
  }
  if (c.preferred_urgency_tiers) out.push({ label: 'Urgent jobs', value: c.preferred_urgency_tiers.includes('T1') ? 'Takes same-day and emergency jobs' : 'No same-day or emergency jobs' });
  if (c.auto_accept_threshold !== undefined) out.push({ label: 'Accepting jobs', value: c.auto_accept_threshold === null ? 'Asks you before accepting' : 'Accepts good matches for you automatically' });
  for (const [trade, number] of Object.entries(c.license_numbers ?? {})) if (number) out.push({ label: `${trade} licence`, value: String(number) });
  return out;
}

/* ---------- keyword interpreter (used when no language model is available) ---------- */

const num = (s: string): number => Number(s.replace(/,/g, ''));
const to24 = (h: string, m: string | undefined, ap: string | undefined): string | null => {
  let hour = Number(h);
  if (ap) {
    const pm = ap.toLowerCase().startsWith('p');
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${m ?? '00'}`;
};

export function parseShopTraining(text: string): ShopTrainingUpdate {
  const t = text.toLowerCase();
  const u: ShopTrainingUpdate = { ...EMPTY_SHOP_UPDATE, unsupported: [], knowledge: parseKnowledge(text), forget_notes: [] };
  const cats: Category[] = [];
  if (/plumb/.test(t)) cats.push('Plumbing');
  if (/hvac|heating|air.?condition|furnace|cooling/.test(t)) cats.push('HVAC');
  if (/electric/.test(t)) cats.push('Electrical');
  if (/handyman|general (work|contract|repair)|carpent|drywall|paint/.test(t)) cats.push('General');
  if (cats.length) u.service_categories = cats;

  // The negation must sit directly in front of the thing refused ("do not do repairs"), so that
  // "I do not do repairs, just new construction" is not also read as refusing new construction.
  const noRepairs = /(?:no|not|don'?t|do not|never)\s+(?:do\s+|take\s+|offer\s+)?(?:any\s+)?repairs?/.test(t) || /(only|just)\b.{0,40}\b(new|install|construction)/.test(t);
  const noInstalls = /(?:no|not|don'?t|do not|never)\s+(?:do\s+|take\s+|offer\s+)?(?:any\s+)?(?:install|new (?:home|build|construction))/.test(t) || /(only|just)\b.{0,20}\brepairs?/.test(t);
  if (noRepairs && !noInstalls) u.work_scope = 'installs_only';
  else if (noInstalls && !noRepairs) u.work_scope = 'repairs_only';
  else if (/both repairs? and|repairs? and install/.test(t)) u.work_scope = 'all';

  const zip = /\b(\d{5})\b/.exec(text.replace(/\$\s?[\d,]+/g, ' '));
  if (zip && (/zip|based|located|area|in \d{5}/.test(t) || DEMO_ZIP_CENTROIDS[zip[1]!])) u.zip = zip[1]!;
  if (/(just|only)\b.{0,30}\b(my|own|this)\b.{0,10}zip/.test(t)) u.own_zip_only = true;
  const km = /(\d+(?:\.\d+)?)\s*(km|kilomet)/.exec(t);
  const mi = /(\d+(?:\.\d+)?)\s*mi(les?)?\b/.exec(t);
  if (km) u.service_radius_km = Number(km[1]);
  else if (mi) u.service_radius_km = Math.round(Number(mi[1]) * 1.609 * 10) / 10;

  const rate = /\$?\s*([\d,]+(?:\.\d{1,2})?)\s*(?:\/|per|an|a)\s*h(?:ou)?r/.exec(t);
  if (rate) u.hourly_rate_dollars = num(rate[1]!);
  const min = /min(?:imum)?\b[^$\d]{0,30}\$?\s*([\d,]+(?:\.\d{1,2})?)/.exec(t) ?? /(?:nothing|no jobs?|not)\b.{0,15}\b(?:under|below|less than)\s*\$?\s*([\d,]+)/.exec(t);
  if (min) u.min_job_dollars = num(min[1]!);
  const max = /max(?:imum)?\b[^$\d]{0,30}\$?\s*([\d,]+(?:\.\d{1,2})?)/.exec(t) ?? /(?:nothing|no jobs?|not)\b.{0,15}\b(?:over|above|more than)\s*\$?\s*([\d,]+)/.exec(t);
  if (max) u.max_job_dollars = num(max[1]!);

  const noWeekends = /(no|not|don'?t|do not|never)\b.{0,40}\bweekends?/.test(t);
  const weekendsToo = !noWeekends && /\bweekends?\b|7 days|every day/.test(t);
  if (noWeekends) u.working_days = ['mon', 'tue', 'wed', 'thu', 'fri'];
  else if (weekendsToo) u.working_days = [...WEEKDAYS];
  const hours = /(\d{1,2})(?::(\d\d))?\s*(am|pm)?\s*(?:to|-|–|until|till)\s*(\d{1,2})(?::(\d\d))?\s*(am|pm)/.exec(t);
  if (hours) {
    // "8 to 5pm": a start hour of 6–11 with no am/pm is a morning start
    const startAp = hours[3] ?? (Number(hours[1]) >= 6 && Number(hours[1]) <= 11 ? 'am' : hours[6]);
    u.day_start = to24(hours[1]!, hours[2], startAp);
    u.day_end = to24(hours[4]!, hours[5], hours[6]);
  } else if (/(no|not|don'?t|do not|never)\b.{0,40}\b(evenings?|nights?|after hours)/.test(t)) {
    u.day_end = '17:00';
  }

  if (/(no|not|don'?t|do not|never)\b.{0,25}\b(emergenc|same.day|urgent|rush)/.test(t)) u.accepts_urgent = false;
  else if (/emergenc|same.day|24.?7|urgent/.test(t)) u.accepts_urgent = true;
  if (/(don'?t|do not|never|not)\b.{0,15}auto.?accept|ask me (first|before)/.test(t)) u.auto_accept = false;
  else if (/auto.?accept|accept\b.{0,30}\bautomatically|book\b.{0,20}\bautomatically/.test(t)) u.auto_accept = true;

  const lic = /licen[sc]e\b(?:\s*(?:number|no\.?|#))?\s*(?:is|:|#)?\s*([A-Za-z0-9][A-Za-z0-9-]{2,63})/.exec(text);
  if (lic && /\d/.test(lic[1]!)) u.license_number_unassigned = lic[1]!;
  const ins = /insur\w*\b.{0,40}\b(\d{4}-\d{2}-\d{2})/.exec(t);
  if (ins) u.insurance_expiry = ins[1]!;

  if (/calendar/.test(t) && /(access|sync|connect|google|outlook|look at|check)/.test(t)) {
    u.unsupported.push('I cannot connect to an outside calendar yet. I work from your working hours and the jobs already booked through Fixerity, and offer the earliest free time.');
  }
  return u;
}

/* ---------------------------------------------------------------------------------------------
 * Customer side
 * ------------------------------------------------------------------------------------------- */

export interface CustomerBriefUpdate {
  /** the job itself, in the customer's words, without their conditions */
  job_description: string | null;
  address: string | null;
  zip: string | null;
  budget_dollars: number | null;
  urgency: UrgencyTier | null;
  /** minimum rating out of 5 */
  min_rating: number | null;
  min_jobs_completed: number | null;
  license_required: boolean | null;
  materials_by_customer: boolean | null;
  payment_preference: string | null;
  /** other conditions about who does the job or how, in the customer's words */
  other_requirements: string[];
  unsupported: string[];
}

export const EMPTY_CUSTOMER_UPDATE: CustomerBriefUpdate = {
  job_description: null,
  address: null,
  zip: null,
  budget_dollars: null,
  urgency: null,
  min_rating: null,
  min_jobs_completed: null,
  license_required: null,
  materials_by_customer: null,
  payment_preference: null,
  other_requirements: [],
  unsupported: [],
};

/** Hard requirements the matching engine applies for the customer. */
export interface MatchPreferences {
  /** 0–10 internal score (a 4.5/5 rating is 9.0) */
  min_performance_score?: number;
  min_jobs_completed?: number;
  /** recorded for the record and shown to the customer; not filters */
  notes?: string[];
}

export interface CustomerDraft {
  job_description?: string;
  address?: string;
  zip?: string;
  budget_cents?: number;
  urgency?: UrgencyTier;
  preferences: MatchPreferences;
}

export interface CustomerBriefOutcome {
  draft: CustomerDraft;
  learned: string[];
  declined: string[];
}

export function applyCustomerBrief(update: CustomerBriefUpdate, previous: CustomerDraft | null): CustomerBriefOutcome {
  const draft: CustomerDraft = { ...(previous ?? { preferences: {} }), preferences: { ...(previous?.preferences ?? {}), notes: [...(previous?.preferences.notes ?? [])] } };
  const learned: string[] = [];
  const declined: string[] = [...update.unsupported.map((u) => u.trim()).filter(Boolean).slice(0, 5)];
  const note = (n: string): void => {
    if (!draft.preferences.notes!.includes(n)) draft.preferences.notes!.push(n);
  };

  if (update.job_description && update.job_description.trim().length >= 3) {
    draft.job_description = draft.job_description && !draft.job_description.includes(update.job_description.trim()) ? `${draft.job_description}. ${update.job_description.trim()}` : update.job_description.trim();
    learned.push(`The job: ${update.job_description.trim()}`);
  }
  if (update.address && update.address.trim().length >= 3) {
    draft.address = update.address.trim();
    learned.push(`Where: ${draft.address}`);
  }
  if (update.zip && !update.address) {
    draft.zip = update.zip;
    if (!draft.address) learned.push(`ZIP code ${update.zip}.`);
  }
  if (update.budget_dollars !== null && update.budget_dollars > 0) {
    draft.budget_cents = Math.round(update.budget_dollars * 100);
    learned.push(`Your budget is ${money(draft.budget_cents)} — I flag any price above it before you agree to anything.`);
  }
  if (update.urgency) {
    draft.urgency = update.urgency;
    learned.push(update.urgency === 'T1' ? 'You need someone within 24 hours.' : update.urgency === 'T2' ? 'You need someone in the next day or two.' : 'It can wait two or three days.');
  }
  if (update.min_rating !== null) {
    const r = Math.min(5, Math.max(0, update.min_rating));
    draft.preferences.min_performance_score = Math.round(r * 2 * 10) / 10;
    learned.push(`I only consider pros rated at least ${r} out of 5.`);
  }
  if (update.min_jobs_completed !== null && update.min_jobs_completed >= 0) {
    draft.preferences.min_jobs_completed = Math.min(1000, Math.round(update.min_jobs_completed));
    learned.push(`I only consider pros who have completed at least ${draft.preferences.min_jobs_completed} jobs on Fixerity.`);
  }
  if (update.license_required === false) {
    declined.push('You said a licence is not essential. For plumbing and electrical work Fixerity only lists licensed pros, so that is already covered; for other work no licence is required.');
  } else if (update.license_required === true) {
    learned.push('Licensed pros only — for plumbing and electrical work Fixerity verifies the licence of every pro before they can take jobs.');
  }
  if (update.materials_by_customer === true) {
    note('Customer supplies the materials; the quote should cover labour only.');
    learned.push('You will pay for the materials yourself — I tell the pro the price is for labour only.');
  }
  if (update.payment_preference && /cash/i.test(update.payment_preference)) {
    declined.push('Payment by cash is not possible: Fixerity holds your payment on a card and only releases it to the pro after the job is done, which is what protects you if something goes wrong.');
  } else if (update.payment_preference) {
    note(`Payment preference: ${update.payment_preference.slice(0, 80)}`);
  }
  // Anything else the customer insists on is carried with the request, in their words (at most six notes).
  for (const raw of update.other_requirements) {
    const n = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (n.length < 3 || draft.preferences.notes!.includes(n)) continue;
    if (draft.preferences.notes!.length >= 6) {
      declined.push('I can carry up to six extra conditions with a request, and that limit is reached.');
      break;
    }
    draft.preferences.notes!.push(n);
    learned.push(`Noted for the pro: ${n}`);
  }
  if (!draft.preferences.notes!.length) delete draft.preferences.notes;
  return { draft, learned, declined };
}

export function customerBriefQuestions(draft: CustomerDraft): { field: string; question: string }[] {
  const out: { field: string; question: string }[] = [];
  if (!draft.job_description) out.push({ field: 'job_description', question: 'What do you need done?' });
  if (!draft.address) out.push({ field: 'address', question: 'What is the address where the work is needed?' });
  return out;
}

const ADDRESS_RE = /\d{1,6}\s+[A-Za-z0-9 .'-]{2,40},\s*[A-Za-z .'-]{2,30},\s*[A-Z]{2}\s+\d{5}/;

export function parseCustomerBrief(text: string, hasDescription: boolean): CustomerBriefUpdate {
  const t = text.toLowerCase();
  const u: CustomerBriefUpdate = { ...EMPTY_CUSTOMER_UPDATE, other_requirements: [], unsupported: [] };
  const addr = ADDRESS_RE.exec(text);
  if (addr) u.address = addr[0];
  const zip = /\b(\d{5})\b/.exec(text.replace(/\$\s?[\d,]+/g, ' '));
  if (zip && !addr) u.zip = zip[1]!;

  const budget = /budget\b[^$\d]{0,20}\$?\s*([\d,]+(?:\.\d{1,2})?)/.exec(t) ?? /(?:up to|at most|no more than|max(?:imum)?(?: of)?|spend)\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/.exec(t);
  if (budget) u.budget_dollars = num(budget[1]!);
  const rating = /(\d(?:\.\d)?)\s*(?:\/|out of)\s*5/.exec(t) ?? /rat(?:ing|ed)\b[^\d]{0,25}(\d(?:\.\d)?)/.exec(t) ?? /(\d(?:\.\d)?)\s*stars?/.exec(t);
  if (rating && Number(rating[1]) <= 5) u.min_rating = Number(rating[1]);
  const jobs = /(?:at least|min(?:imum)?(?: of)?|more than|done)\s*(\d{1,4})\s*(?:\w+\s){0,2}jobs?/.exec(t);
  if (jobs) u.min_jobs_completed = Number(jobs[1]);
  if (/(don'?t|do not|no)\b.{0,15}\bneed\b.{0,40}\blicen[sc]/.test(t) || /unlicen[sc]ed (is )?(ok|fine)/.test(t)) u.license_required = false;
  else if (/(must|has to|need(s)? to|should) be licen[sc]ed|licen[sc]ed\b.{0,20}\bonly/.test(t)) u.license_required = true;
  if (/(pay for|buy|supply|provide|bring)\b.{0,20}\bmaterials?\b.{0,15}\b(myself|my own)|my own materials/.test(t)) u.materials_by_customer = true;
  if (/\bcash\b/.test(t)) u.payment_preference = 'cash';
  if (/today|right now|emergency|asap|urgent/.test(t)) u.urgency = 'T1';
  else if (/tomorrow/.test(t)) u.urgency = 'T2';
  else if (/next week|no rush|whenever|not urgent/.test(t)) u.urgency = 'T3';

  // The job itself: the sentences that are about the work rather than the customer's conditions.
  const sentences = (addr ? text.replace(addr[0], ' ').replace(/\s+(?:at|in)\s+(?=[.!?]|\s*$)/g, ' ') : text)
    .replace(/\s+([.!?])/g, '$1')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const isCondition = (s: string): boolean => /budget|rating|\brated\b|\bstars?\b|licen[sc]|materials|cash|\bjobs\b|\bpay\b/i.test(s) || /^[\s.!?]*$/.test(s) || /^\s*\d{5}\s*$/.test(s);
  const about = sentences.filter((s) => !isCondition(s));
  const hit = about.filter((s) => classifyByKeywords({ text: s.toLowerCase(), answers: [] }).category !== null);
  const pick = hit.length ? hit : hasDescription ? [] : about;
  if (pick.length) u.job_description = pick.join(' ').slice(0, 400);
  return u;
}
