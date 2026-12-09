import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { isConflict, type Agent, type ApiClient } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';
import { complexityToHours, computePriceBreakdown, exceedsPlatformCap } from '@fixerity/domain';

/**
 * Contract Generation Agent (source 2.5). For the highest-ranked candidate that has not been
 * attempted and is still eligible, it assembles ONE proposal (prices, flags, policy), has the API
 * persist it, and renders the PDF. It generates contracts; it never confirms them.
 */

const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const when = (iso: string, tz: string): string => new Date(iso).toLocaleString('en-US', { timeZone: tz || 'UTC', dateStyle: 'medium', timeStyle: 'short' });

export type PdfRenderer = (p: any) => Promise<Uint8Array>;

/** Server-side template. Plain layout; no contact details, only names, scope, schedule and money. */
export const renderProposalPdf: PdfRenderer = async (p) => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let y = 740;
  const line = (text: string, opts: { size?: number; b?: boolean; gap?: number } = {}): void => {
    const size = opts.size ?? 11;
    // WinAnsi-safe text only; wrap at roughly 90 characters
    const safe = text.replace(/[^\x20-\x7E]/g, ' ');
    for (const chunk of safe.match(/.{1,90}(\s|$)/g) ?? [safe]) {
      page.drawText(chunk.trimEnd(), { x: 56, y, size, font: opts.b ? bold : font, color: rgb(0.1, 0.1, 0.1) });
      y -= size + 5;
    }
    y -= opts.gap ?? 0;
  };
  const tz = p.timezone ?? 'UTC';
  line('Fixerity - Contract Proposal', { size: 18, b: true, gap: 6 });
  line(`Proposal ${p.proposal_id}`, { size: 9 });
  line(`Created ${when(p.created_at, tz)} (${tz}). Offer expires ${when(p.expiry_at, tz)}.`, { size: 9, gap: 10 });
  line('Parties', { b: true });
  line(`Customer: ${p.customer_name}`);
  line(`Shop: ${p.business_name}`, { gap: 8 });
  line('Scope of work', { b: true });
  line(`${p.category} / ${p.sub_type}  -  service ZIP ${p.location_zip}`);
  line(p.scope_narrative, { gap: 8 });
  line('Appointment', { b: true });
  line(`${when(p.appointment_start, tz)} to ${when(p.appointment_end, tz)} (${tz}), estimated ${p.estimated_hours} hours`, { gap: 8 });
  line('Price', { b: true });
  line(`Work (shop receives): ${money(p.base_price_cents)}`);
  line(`Platform fee: ${money(p.platform_fee_cents)}`);
  line(`Total to customer: ${money(p.customer_price_cents)}`, { b: true });
  line(`Price ceiling (maximum that may be charged without new approval): ${money(p.price_ceiling_cents)}`);
  line(`Pricing multiplier applied: ${p.yia_multiplier}`, { gap: 8 });
  line('Payment', { b: true });
  line('On activation the customer card is AUTHORIZED (a hold, not a charge, and not escrow) for the price ceiling.');
  line('The card is charged only after the job is completed, the invoice is within the ceiling and the', {});
  line('72-hour dispute window has passed without an open dispute.', { gap: 8 });
  line('Cancellation', { b: true });
  const cp = p.cancellation_policy ?? {};
  line(`Free cancellation until ${cp.customer_free_cancel_hrs} hours before the appointment. Stated fee after that: ${money(cp.fee_cents ?? 0)}.`);
  line('Cancellation fees are not charged automatically.', { gap: 8 });
  const flags: string[] = [];
  if (p.budget_ceiling_exceeded) flags.push('The total is above the budget the customer entered. Explicit acknowledgement is required.');
  if (p.scope_warning) flags.push('The estimated scope is above the platform limit. Explicit acknowledgement is required.');
  if (p.insurance_unverified) flags.push("The shop's insurance has not been verified by Fixerity.");
  if (flags.length) {
    line('Notices', { b: true });
    for (const f of flags) line(`- ${f}`);
    y -= 8;
  }
  line('This proposal becomes a booked job only after both parties confirm and the card authorization succeeds.', { size: 9 });
  line('DEMO / TEST DOCUMENT - not a production contract and not legal advice.', { size: 9 });
  return doc.save();
};

async function renderAndStore(api: ApiClient, proposalId: string, render: PdfRenderer): Promise<void> {
  const data = await api.get(`/internal/contracts/proposals/${proposalId}`);
  let pdf: Uint8Array;
  try {
    pdf = await render(data);
  } catch (e) {
    // A failed render never loses the proposal: record it; the API schedules up to 5 attempts.
    await api.post(`/internal/contracts/proposals/${proposalId}/pdf-failed`, { error: String((e as Error).message).slice(0, 280) });
    return;
  }
  await api.put(`/internal/contracts/proposals/${proposalId}/pdf`, { content_base64: Buffer.from(pdf).toString('base64') });
}

export function createContractAgent(render: PdfRenderer = renderProposalPdf): Agent {
  return {
    name: 'contract',
    topics: [TOPICS.YIA_PRICING_READY, TOPICS.PROPOSAL_DECLINED, TOPICS.PROPOSAL_EXPIRED, TOPICS.PROPOSAL_CREATED],
    async handle(topic, evt, { api }) {
      if (topic === TOPICS.PROPOSAL_CREATED) {
        if (evt.event_type === 'PROPOSAL_PDF_RETRY') await renderAndStore(api, evt.payload.proposal_id, render);
        return;
      }
      // A closed proposal only leads to a new one when the pipeline asked to advance.
      if (topic !== TOPICS.YIA_PRICING_READY && evt.payload.advance !== true) return;
      const jsrId = evt.payload.jsr_id as string;
      let next: any;
      try {
        next = await api.get(`/internal/contracts/${jsrId}/next`);
      } catch (e) {
        if (isConflict(e)) return; // pricing still pending, a proposal is already live, or the request moved on
        throw e;
      }
      const cfg = next.config;
      const skipped: { candidate_id: string; reason: string }[] = [];
      for (const c of next.candidates) {
        if (!c.eligible) {
          skipped.push({ candidate_id: c.candidate_id, reason: c.ineligible_reason });
          continue;
        }
        const price = computePriceBreakdown({ baseRateCentsPerHr: c.base_rate_cents_per_hr, complexity: next.jsr.complexity, multiplier: c.approved_multiplier, feeRate: cfg.fee_rate, ceilingMultiplier: cfg.ceiling_multiplier });
        if (exceedsPlatformCap(price, cfg.platform_cap_cents)) {
          skipped.push({ candidate_id: c.candidate_id, reason: 'EXCEEDS_PLATFORM_CAP' });
          continue;
        }
        let created: { proposal_id: string };
        try {
          created = await api.post(`/internal/contracts/${jsrId}/proposals`, {
            candidate_id: c.candidate_id,
            terms: {
              base_price_cents: price.basePriceCents,
              platform_fee_cents: price.platformFeeCents,
              customer_price_cents: price.customerPriceCents,
              shop_net_cents: price.shopNetCents,
              price_ceiling_cents: price.priceCeilingCents,
              yia_multiplier: price.yiaMultiplier,
              estimated_hours: complexityToHours(next.jsr.complexity),
            },
            // Business rule checks (source 2.5.2)
            flags: {
              budget_ceiling_exceeded: next.jsr.budget_ceiling_cents !== null && price.customerPriceCents > next.jsr.budget_ceiling_cents,
              scope_warning: next.jsr.scope_exceeds_ceiling,
              insurance_unverified: !c.insurance_verified,
            },
            cancellation_policy: cfg.cancellation_policy,
          });
        } catch (e) {
          if (isConflict(e) && e.code === 'CANDIDATE_INELIGIBLE') {
            skipped.push({ candidate_id: c.candidate_id, reason: 'SHOP_INELIGIBLE' });
            continue;
          }
          if (isConflict(e)) return; // someone else created the proposal
          throw e;
        }
        await renderAndStore(api, created.proposal_id, render);
        return;
      }
      try {
        await api.post(`/internal/contracts/${jsrId}/exhausted`, { skipped });
      } catch (e) {
        if (!isConflict(e)) throw e;
      }
    },
  };
}

export const contractAgent = createContractAgent();
