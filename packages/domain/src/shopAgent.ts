import { z } from 'zod';
import { CATEGORIES, LICENSED_CATEGORIES, URGENCY_TIERS, type Category, type SuspensionFlag } from './enums.js';
import { availabilityCalendarSchema } from './availability.js';
import { PLATFORM_CAP_CENTS } from './pricing.js';

const category = z.enum(CATEGORIES);

export const subTypesSchema = z.union([
  z.object({ accept_all: z.literal(true) }).strict(),
  z.record(category, z.array(z.string().min(1).max(100)).max(200)),
]);

/**
 * Fields a shop may edit about its own agent (SAS, source 2.2.1). Deliberately `.strict()`:
 * shop_id, active, performance_score, jobs_completed, current_utilization and suspension_flags
 * are not here, so any attempt to send them is rejected instead of silently ignored.
 */
export const shopAgentEditableSchema = z
  .object({
    service_categories: z.array(category).min(1).max(4).refine((a) => new Set(a).size === a.length, 'duplicate category'),
    service_sub_types: subTypesSchema,
    service_radius_km: z.number().min(1).max(80),
    base_location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
    base_rate_cents_per_hr: z.number().int().positive(),
    minimum_job_value_cents: z.number().int().min(0),
    maximum_job_value_cents: z.number().int().max(PLATFORM_CAP_CENTS),
    availability_calendar: availabilityCalendarSchema,
    auto_accept_threshold: z.number().min(0).max(1).nullable(),
    preferred_urgency_tiers: z
      .array(z.enum(URGENCY_TIERS))
      .min(1)
      .refine((a) => new Set(a).size === a.length, 'duplicate tier'),
    license_numbers: z.record(category, z.string().min(3).max(64)).nullable(),
    insurance_expiry: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
  })
  .strict();

export type ShopAgentEditable = z.infer<typeof shopAgentEditableSchema>;

/** Cross-field rules that apply to a complete config (after merging a PATCH into the stored row). */
export function validateShopAgentConfig(cfg: ShopAgentEditable): string[] {
  const errors: string[] = [];
  if (cfg.maximum_job_value_cents < cfg.minimum_job_value_cents) {
    errors.push('maximum_job_value_cents must be >= minimum_job_value_cents');
  }
  if (!('accept_all' in cfg.service_sub_types)) {
    const map = cfg.service_sub_types as Partial<Record<Category, string[]>>;
    for (const key of Object.keys(map) as Category[]) {
      if (!cfg.service_categories.includes(key)) errors.push(`service_sub_types lists ${key}, which is not a service category`);
    }
    for (const c of cfg.service_categories) {
      if (!map[c] || map[c]!.length === 0) errors.push(`service_sub_types has no sub-types for ${c} (or use accept_all)`);
    }
  }
  for (const c of cfg.service_categories) {
    if (LICENSED_CATEGORIES.includes(c) && !cfg.license_numbers?.[c]) errors.push(`license number is required for ${c}`);
  }
  return errors;
}

/** What Ops must see satisfied before concierge activation (active = true). */
export function activationBlockers(input: {
  config: ShopAgentEditable | null;
  bankAccountRef: string | null;
  payoutAccountVerified: boolean;
  documentsVerified: boolean;
  licensesVerified: Partial<Record<Category, boolean>>;
  insuranceExpiry: string | null;
  today: string; // YYYY-MM-DD
}): string[] {
  const out: string[] = [];
  if (!input.config) return ['agent configuration is incomplete'];
  out.push(...validateShopAgentConfig(input.config));
  if (!input.bankAccountRef) out.push('no payout account linked');
  else if (!input.payoutAccountVerified) out.push('payout account is not verified');
  if (!input.documentsVerified) out.push('documents have not been verified by Ops');
  for (const c of input.config.service_categories) {
    if (LICENSED_CATEGORIES.includes(c) && !input.licensesVerified[c]) out.push(`${c} license is not verified`);
  }
  if (input.insuranceExpiry && input.insuranceExpiry < input.today) out.push('insurance has expired');
  return out;
}

/* ---------- Suspension evaluation (source 2.2.3) ---------- */

export interface SuspensionFacts {
  today: string; // YYYY-MM-DD (UTC)
  insuranceExpiry: string | null;
  serviceCategories: Category[];
  licensesVerified: Partial<Record<Category, boolean>>;
  bankAccountRef: string | null;
  openDisputes: number;
  /** jobs in the last 30 days that the shop never acknowledged */
  unacknowledgedJobs30d: number;
  /** days since the most recent unacknowledged job (null if none) */
  daysSinceLastUnacknowledged: number | null;
  /** shop performance score after each of the most recent jobs, newest first */
  recentShopScores: number[];
}

/** Flags the evaluator sets and clears on its own. */
export const AUTO_MANAGED_FLAGS: readonly SuspensionFlag[] = [
  'INSURANCE_EXPIRING',
  'UNRESPONSIVE',
  'DISPUTE_OPEN',
  'LICENSE_INVALID',
  'NO_PAYOUT_ACCOUNT',
];
/** Flags the evaluator may set but only Ops may clear. */
export const OPS_CLEARED_FLAGS: readonly SuspensionFlag[] = ['PERFORMANCE_LOW', 'PERFORMANCE_SPIRAL', 'OPS_MANUAL'];

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function evaluateSuspensionFlags(current: readonly string[], f: SuspensionFacts): SuspensionFlag[] {
  const next = new Set<SuspensionFlag>(current.filter((x) => OPS_CLEARED_FLAGS.includes(x as SuspensionFlag)) as SuspensionFlag[]);

  // Missing insurance does not suspend (it is surfaced as insurance_unverified on the proposal).
  if (f.insuranceExpiry !== null && f.insuranceExpiry <= addDays(f.today, 7)) next.add('INSURANCE_EXPIRING');

  if (f.serviceCategories.some((c) => LICENSED_CATEGORIES.includes(c) && !f.licensesVerified[c])) next.add('LICENSE_INVALID');

  if (!f.bankAccountRef) next.add('NO_PAYOUT_ACCOUNT');

  if (f.openDisputes > 0) next.add('DISPUTE_OPEN');

  // Set at 3+ unacknowledged jobs in 30 days; auto-clears once 7 days pass with none missed.
  const cleanFor7Days = f.daysSinceLastUnacknowledged === null || f.daysSinceLastUnacknowledged >= 7;
  if (f.unacknowledgedJobs30d >= 3 && !cleanFor7Days) next.add('UNRESPONSIVE');

  if (f.recentShopScores.length >= 2 && f.recentShopScores.slice(0, 2).every((s) => s < 5)) next.add('PERFORMANCE_LOW');

  return [...next].sort();
}
