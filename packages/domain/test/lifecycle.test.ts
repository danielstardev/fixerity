import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  activationBlockers,
  arrivalComponent,
  autoAcceptSatisfied,
  captureBlockReason,
  computeJobScore,
  evaluateSuspensionFlags,
  ewmaUpdate,
  invoiceComponent,
  isDisputeRateSpike,
  isPerformanceSpiral,
  isScopeCreep,
  jobMachine,
  paymentMachine,
  proposalMachine,
  requiredAcknowledgements,
  shopAgentEditableSchema,
  validateShopAgentConfig,
  type ShopAgentEditable,
  type SuspensionFacts,
} from '../src/index.js';

describe('proposal state machine', () => {
  it('happy path', () => {
    let s = proposalMachine.next('PENDING', 'CUSTOMER_CONFIRM');
    expect(s).toBe('CUSTOMER_CONFIRMED');
    s = proposalMachine.next(s, 'SHOP_ACK');
    expect(s).toBe('SHOP_CONFIRMED');
    expect(proposalMachine.next(s, 'ACTIVATION_SUCCEEDED')).toBe('ACTIVATED');
  });

  it('decline, expiry, timeout and payment failure paths', () => {
    expect(proposalMachine.next('PENDING', 'CUSTOMER_DECLINE')).toBe('DECLINED');
    expect(proposalMachine.next('PENDING', 'EXPIRE')).toBe('EXPIRED');
    expect(proposalMachine.next('CUSTOMER_CONFIRMED', 'SHOP_TIMEOUT')).toBe('DECLINED');
    expect(proposalMachine.next('CUSTOMER_CONFIRMED', 'SHOP_DECLINE')).toBe('DECLINED');
    expect(proposalMachine.next('CUSTOMER_CONFIRMED', 'SHOP_AUTO_ACCEPT')).toBe('SHOP_CONFIRMED');
    expect(proposalMachine.next('SHOP_CONFIRMED', 'ACTIVATION_FAILED')).toBe('DECLINED');
  });

  it('terminal states cannot transition; illegal shortcuts are rejected', () => {
    for (const t of ['ACTIVATED', 'DECLINED', 'EXPIRED'] as const) {
      expect(proposalMachine.isTerminal(t)).toBe(true);
      expect(() => proposalMachine.next(t, 'CUSTOMER_CONFIRM')).toThrow(InvalidTransitionError);
      expect(() => proposalMachine.next(t, 'EXPIRE')).toThrow(InvalidTransitionError);
    }
    // shop cannot ACK before the customer confirms; activation cannot skip shop confirmation
    expect(() => proposalMachine.next('PENDING', 'SHOP_ACK')).toThrow(InvalidTransitionError);
    expect(() => proposalMachine.next('PENDING', 'SHOP_AUTO_ACCEPT')).toThrow(InvalidTransitionError);
    expect(() => proposalMachine.next('CUSTOMER_CONFIRMED', 'ACTIVATION_SUCCEEDED')).toThrow(InvalidTransitionError);
    // a confirmed proposal no longer expires on the 30-minute timer (shop timeout applies instead)
    expect(proposalMachine.can('CUSTOMER_CONFIRMED', 'EXPIRE')).toBe(false);
    expect(() => proposalMachine.next('CUSTOMER_CONFIRMED', 'CUSTOMER_CONFIRM')).toThrow(InvalidTransitionError);
  });

  it('auto-accept threshold and acknowledgement rules', () => {
    expect(autoAcceptSatisfied(null, 0.99)).toBe(false);
    expect(autoAcceptSatisfied(0.7, 0.7)).toBe(true);
    expect(autoAcceptSatisfied(0.7, 0.6999)).toBe(false);
    expect(autoAcceptSatisfied(0, 0)).toBe(true);
    expect(requiredAcknowledgements({ budgetCeilingExceeded: true, scopeWarning: true })).toEqual(['budget_ceiling_exceeded', 'scope_warning']);
    expect(requiredAcknowledgements({ budgetCeilingExceeded: false, scopeWarning: false })).toEqual([]);
  });
});

describe('job state machine', () => {
  it('full lifecycle to SETTLED', () => {
    const path = ['SHOP_ACKNOWLEDGE', 'SHOP_ARRIVED', 'SHOP_COMPLETED', 'CUSTOMER_RATE', 'SETTLE'] as const;
    let s: Parameters<typeof jobMachine.next>[0] = 'ACTIVATED';
    for (const e of path) s = jobMachine.next(s, e);
    expect(s).toBe('SETTLED');
  });

  it('proposal ACK is not job acknowledgement: arrival requires ACKNOWLEDGED', () => {
    expect(() => jobMachine.next('ACTIVATED', 'SHOP_ARRIVED')).toThrow(InvalidTransitionError);
    expect(() => jobMachine.next('ACTIVATED', 'SHOP_COMPLETED')).toThrow(InvalidTransitionError);
  });

  it('disputes: allowed after completion and after rating; block settlement', () => {
    expect(jobMachine.next('COMPLETED', 'OPEN_DISPUTE')).toBe('DISPUTED');
    expect(jobMachine.next('RATED', 'OPEN_DISPUTE')).toBe('DISPUTED');
    expect(jobMachine.next('AUTO_RATED', 'OPEN_DISPUTE')).toBe('DISPUTED');
    expect(() => jobMachine.next('DISPUTED', 'SETTLE')).toThrow(InvalidTransitionError);
    expect(() => jobMachine.next('COMPLETED', 'SETTLE')).toThrow(InvalidTransitionError);
    expect(jobMachine.next('DISPUTED', 'DISPUTE_RESOLVED_SETTLED')).toBe('SETTLED');
    expect(jobMachine.next('DISPUTED', 'DISPUTE_RESOLVED_REFUNDED')).toBe('REFUNDED');
  });

  it('no-show and terminal states', () => {
    expect(jobMachine.next('ACTIVATED', 'NO_SHOW')).toBe('NO_SHOW');
    expect(jobMachine.next('ACKNOWLEDGED', 'NO_SHOW')).toBe('NO_SHOW');
    expect(() => jobMachine.next('IN_PROGRESS', 'NO_SHOW')).toThrow(InvalidTransitionError);
    for (const t of ['SETTLED', 'REFUNDED', 'NO_SHOW'] as const) {
      expect(() => jobMachine.next(t, 'SETTLE')).toThrow(InvalidTransitionError);
      expect(() => jobMachine.next(t, 'OPEN_DISPUTE')).toThrow(InvalidTransitionError);
    }
  });
});

describe('payment state machine and capture guard', () => {
  it('authorize -> capture; never settles twice', () => {
    expect(paymentMachine.next('AUTH_PENDING', 'AUTHORIZED')).toBe('AUTHORIZED');
    expect(paymentMachine.next('AUTHORIZED', 'CAPTURE_REQUESTED')).toBe('CAPTURE_PENDING');
    expect(paymentMachine.next('CAPTURE_PENDING', 'CAPTURED')).toBe('CAPTURED');
    expect(() => paymentMachine.next('CAPTURED', 'CAPTURE_REQUESTED')).toThrow(InvalidTransitionError);
    expect(() => paymentMachine.next('CAPTURED', 'CAPTURED')).toThrow(InvalidTransitionError);
  });

  it('failure, void, expiry, refunds', () => {
    expect(paymentMachine.next('AUTH_PENDING', 'AUTH_FAILED')).toBe('FAILED');
    expect(paymentMachine.next('AUTH_PENDING', 'REQUIRES_ACTION')).toBe('REQUIRES_ACTION');
    expect(paymentMachine.next('AUTHORIZED', 'VOID')).toBe('VOIDED');
    expect(paymentMachine.next('AUTHORIZED', 'AUTH_EXPIRED')).toBe('AUTH_EXPIRED');
    expect(paymentMachine.next('CAPTURED', 'REFUND_PARTIAL')).toBe('PARTIALLY_REFUNDED');
    expect(paymentMachine.next('PARTIALLY_REFUNDED', 'REFUND_FULL')).toBe('REFUNDED');
    expect(() => paymentMachine.next('VOIDED', 'AUTHORIZED')).toThrow(InvalidTransitionError);
    expect(() => paymentMachine.next('FAILED', 'CAPTURE_REQUESTED')).toThrow(InvalidTransitionError);
  });

  it('capture guard', () => {
    const ok = {
      amountCents: 15675, authorizedCents: 15675, ceilingCents: 18026,
      captureBefore: new Date('2026-11-30T00:00:00Z'), now: new Date('2026-11-26T00:00:00Z'),
      disputeOpen: false, paymentStatus: 'AUTHORIZED' as const,
    };
    expect(captureBlockReason(ok)).toBeNull();
    expect(captureBlockReason({ ...ok, amountCents: 15676 })).toBe('EXCEEDS_AUTHORIZED_AMOUNT');
    expect(captureBlockReason({ ...ok, amountCents: 18027, authorizedCents: 20000 })).toBe('EXCEEDS_CONTRACT_CEILING');
    expect(captureBlockReason({ ...ok, disputeOpen: true })).toBe('DISPUTE_OPEN');
    expect(captureBlockReason({ ...ok, now: new Date('2026-11-30T00:00:00Z') })).toBe('AUTHORIZATION_EXPIRED');
    expect(captureBlockReason({ ...ok, paymentStatus: 'CAPTURED' })).toBe('PAYMENT_NOT_AUTHORIZED');
    expect(captureBlockReason({ ...ok, amountCents: 0 })).toBe('INVALID_AMOUNT');
  });
});

describe('performance scoring', () => {
  const win = new Date('2026-11-23T18:00:00Z');
  const at = (mins: number) => new Date(win.getTime() + mins * 60_000);

  it('arrival and invoice components', () => {
    expect(arrivalComponent(at(-20), win)).toBe(1);
    expect(arrivalComponent(at(29), win)).toBe(1);
    expect(arrivalComponent(at(30), win)).toBe(0.5);
    expect(arrivalComponent(at(59), win)).toBe(0.5);
    expect(arrivalComponent(at(60), win)).toBe(0);
    expect(invoiceComponent(15675, 15675, 18026)).toBe(1);
    expect(invoiceComponent(15676, 15675, 18026)).toBe(0.5);
    expect(invoiceComponent(18026, 15675, 18026)).toBe(0.5);
    expect(invoiceComponent(18027, 15675, 18026)).toBe(0);
  });

  it('job_score = 10 * (.40 rating/5 + .25 arrival + .20 completion + .15 invoice)', () => {
    const base = { arrivedAt: at(0), windowStart: win, hasDispute: false, invoiceCents: 100, customerPriceCents: 100, ceilingCents: 115 };
    expect(computeJobScore({ ...base, rating: 5 }).jobScore).toBe(10);
    expect(computeJobScore({ ...base, rating: 4 }).jobScore).toBe(9.2);
    expect(computeJobScore({ ...base, rating: 3.5 }).jobScore).toBe(8.8); // AUTO_RATED neutral default
    expect(computeJobScore({ ...base, rating: 1, arrivedAt: at(90), hasDispute: true, invoiceCents: 200 }).jobScore).toBe(0.8);
  });

  it('EWMA new = .85 old + .15 job', () => {
    expect(ewmaUpdate(6.5, 10)).toBe(7.03); // 7.025
    expect(ewmaUpdate(6.5, 9.2)).toBe(6.91); // 6.905
    expect(ewmaUpdate(6.5, 0.8)).toBe(5.65); // 5.645
  });

  it('anomaly rules', () => {
    const start = new Date('2026-11-23T18:00:00Z');
    expect(isScopeCreep(start, new Date(start.getTime() + 4.5 * 3_600_000), 1.5)).toBe(false); // exactly 3x
    expect(isScopeCreep(start, new Date(start.getTime() + 4.5 * 3_600_000 + 1), 1.5)).toBe(true);
    expect(isPerformanceSpiral([3.9, 2, 1])).toBe(true);
    expect(isPerformanceSpiral([3.9, 4, 1])).toBe(false);
    expect(isPerformanceSpiral([1, 1])).toBe(false);
    expect(isDisputeRateSpike(1, 10)).toBe(false); // exactly 10%
    expect(isDisputeRateSpike(2, 10)).toBe(true);
    expect(isDisputeRateSpike(0, 0)).toBe(false);
  });
});

describe('shop agent validation and suspension', () => {
  const valid: ShopAgentEditable = {
    service_categories: ['Plumbing'],
    service_sub_types: { accept_all: true },
    service_radius_km: 25,
    base_location: { lat: 47.61, lng: -122.33 },
    base_rate_cents_per_hr: 9500,
    minimum_job_value_cents: 5000,
    maximum_job_value_cents: 250000,
    availability_calendar: { timezone: 'America/Los_Angeles', weekly: { mon: [{ start: '09:00', end: '17:00' }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }, overrides: [] },
    auto_accept_threshold: null,
    preferred_urgency_tiers: ['T1', 'T2'],
    license_numbers: { Plumbing: 'PL-12345' },
    insurance_expiry: '2027-06-30',
  };

  it('accepts a valid config', () => {
    expect(shopAgentEditableSchema.safeParse(valid).success).toBe(true);
    expect(validateShopAgentConfig(valid)).toEqual([]);
  });

  it.each([
    ['no category', { service_categories: [] }],
    ['radius below 1', { service_radius_km: 0.5 }],
    ['radius above 80', { service_radius_km: 80.1 }],
    ['zero rate', { base_rate_cents_per_hr: 0 }],
    ['fractional rate', { base_rate_cents_per_hr: 95.5 }],
    ['negative minimum', { minimum_job_value_cents: -1 }],
    ['max above platform cap', { maximum_job_value_cents: 250001 }],
    ['threshold above 1', { auto_accept_threshold: 1.1 }],
    ['unknown tier', { preferred_urgency_tiers: ['T4'] }],
    ['no tiers', { preferred_urgency_tiers: [] }],
  ])('rejects %s', (_name, patch) => {
    expect(shopAgentEditableSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });

  it('rejects privileged fields outright', () => {
    for (const field of ['active', 'performance_score', 'jobs_completed', 'current_utilization', 'suspension_flags', 'shop_id']) {
      expect(shopAgentEditableSchema.safeParse({ ...valid, [field]: true }).success).toBe(false);
    }
  });

  it('cross-field rules: max >= min, license for Electrical/Plumbing, sub-type coverage', () => {
    expect(validateShopAgentConfig({ ...valid, minimum_job_value_cents: 9000, maximum_job_value_cents: 8000 })).toHaveLength(1);
    expect(validateShopAgentConfig({ ...valid, license_numbers: null })).toEqual(['license number is required for Plumbing']);
    expect(validateShopAgentConfig({ ...valid, service_categories: ['General'], license_numbers: null })).toEqual([]);
    expect(validateShopAgentConfig({ ...valid, service_sub_types: { HVAC: ['thermostat'] } })).toHaveLength(2);
  });

  it('activation blockers', () => {
    const ok = { config: valid, bankAccountRef: 'acct_1', payoutAccountVerified: true, documentsVerified: true, licensesVerified: { Plumbing: true }, insuranceExpiry: '2027-06-30', today: '2026-11-23' };
    expect(activationBlockers(ok)).toEqual([]);
    expect(activationBlockers({ ...ok, bankAccountRef: null })).toEqual(['no payout account linked']);
    expect(activationBlockers({ ...ok, payoutAccountVerified: false })).toEqual(['payout account is not verified']);
    expect(activationBlockers({ ...ok, documentsVerified: false, licensesVerified: {} })).toHaveLength(2);
    expect(activationBlockers({ ...ok, config: null })).toEqual(['agent configuration is incomplete']);
  });

  const facts: SuspensionFacts = {
    today: '2026-11-23', insuranceExpiry: '2027-06-30', serviceCategories: ['Plumbing'], licensesVerified: { Plumbing: true },
    bankAccountRef: 'acct_1', openDisputes: 0, unacknowledgedJobs30d: 0, daysSinceLastUnacknowledged: null, recentShopScores: [6.5],
  };

  it('no flags for a healthy shop', () => {
    expect(evaluateSuspensionFlags([], facts)).toEqual([]);
  });

  it('sets each flag on its condition', () => {
    expect(evaluateSuspensionFlags([], { ...facts, insuranceExpiry: '2026-11-30' })).toEqual(['INSURANCE_EXPIRING']); // exactly 7 days
    expect(evaluateSuspensionFlags([], { ...facts, insuranceExpiry: '2026-12-01' })).toEqual([]);
    expect(evaluateSuspensionFlags([], { ...facts, insuranceExpiry: '2026-01-01' })).toEqual(['INSURANCE_EXPIRING']); // past
    expect(evaluateSuspensionFlags([], { ...facts, insuranceExpiry: null })).toEqual([]); // unverified is a proposal flag, not a suspension
    expect(evaluateSuspensionFlags([], { ...facts, licensesVerified: {} })).toEqual(['LICENSE_INVALID']);
    expect(evaluateSuspensionFlags([], { ...facts, bankAccountRef: null })).toEqual(['NO_PAYOUT_ACCOUNT']);
    expect(evaluateSuspensionFlags([], { ...facts, openDisputes: 1 })).toEqual(['DISPUTE_OPEN']);
    expect(evaluateSuspensionFlags([], { ...facts, unacknowledgedJobs30d: 3, daysSinceLastUnacknowledged: 0 })).toEqual(['UNRESPONSIVE']);
    expect(evaluateSuspensionFlags([], { ...facts, unacknowledgedJobs30d: 2, daysSinceLastUnacknowledged: 0 })).toEqual([]);
    expect(evaluateSuspensionFlags([], { ...facts, recentShopScores: [4.9, 4.8] })).toEqual(['PERFORMANCE_LOW']);
    expect(evaluateSuspensionFlags([], { ...facts, recentShopScores: [4.9, 5.0] })).toEqual([]);
  });

  it('auto-clears resolvable flags but keeps Ops-only flags', () => {
    expect(evaluateSuspensionFlags(['INSURANCE_EXPIRING', 'DISPUTE_OPEN', 'NO_PAYOUT_ACCOUNT', 'LICENSE_INVALID'], facts)).toEqual([]);
    expect(evaluateSuspensionFlags(['UNRESPONSIVE'], { ...facts, unacknowledgedJobs30d: 3, daysSinceLastUnacknowledged: 7 })).toEqual([]);
    expect(evaluateSuspensionFlags(['UNRESPONSIVE'], { ...facts, unacknowledgedJobs30d: 3, daysSinceLastUnacknowledged: 6 })).toEqual(['UNRESPONSIVE']);
    // PERFORMANCE_LOW needs manual Ops clearance even after scores recover
    expect(evaluateSuspensionFlags(['PERFORMANCE_LOW', 'OPS_MANUAL'], facts)).toEqual(['OPS_MANUAL', 'PERFORMANCE_LOW']);
  });
});
