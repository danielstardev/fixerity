import { isConflict, type Agent } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';
import { computeJobScore } from '@fixerity/domain';

/**
 * Trust & Monitoring Agent (source 2.6.2). Consumes lifecycle events in order (partitioned by job
 * id) and turns a finished job into exactly one performance score. A dispute that arrives after a
 * job was scored is reconciled with a single audited adjustment, never a second count.
 */
export const trustAgent: Agent = {
  name: 'trust',
  topics: [TOPICS.JOB_LIFECYCLE_EVENT, TOPICS.JOB_DISPUTED],
  async handle(_topic, evt, { api }) {
    const jobId = evt.payload.job_id as string;
    const f = await api.get(`/internal/tma/jobs/${jobId}`);
    if (!f.arrived_at) return; // nothing to score (for example a no-show)
    // An unrated job uses the neutral internal default; it is never shown as a customer review.
    const rating: number = f.customer_rating ?? f.internal_rating ?? f.auto_rating_default;
    const score = (hasDispute: boolean) =>
      computeJobScore({
        rating,
        arrivedAt: new Date(f.arrived_at),
        windowStart: new Date(f.window_start),
        hasDispute,
        invoiceCents: f.invoice_cents ?? 0,
        customerPriceCents: f.customer_price_cents,
        ceilingCents: f.ceiling_cents,
      });
    try {
      if (!f.score_applied) {
        const finished = f.status === 'SETTLED' || f.status === 'REFUNDED';
        const ratedWithInvoice = (f.status === 'RATED' || f.status === 'AUTO_RATED') && f.invoice_cents !== null;
        if (!finished && !ratedWithInvoice) return; // not yet eligible (still open, or disputed and unresolved)
        const s = score(f.has_dispute);
        await api.post(`/internal/tma/jobs/${jobId}/score`, {
          job_score: s.jobScore,
          components: { rating: s.rating, arrival: s.arrival, completion: s.completion, invoice: s.invoice, rating_used: rating, customer_rated: f.customer_rating !== null },
        });
      } else if (f.has_dispute && !f.adjusted && f.original?.components?.completion === 1) {
        const s = score(true);
        await api.post(`/internal/tma/jobs/${jobId}/adjustment`, {
          job_score: s.jobScore,
          reason: 'DISPUTE_AFTER_SCORING',
          components: { rating: s.rating, arrival: s.arrival, completion: s.completion, invoice: s.invoice, rating_used: rating },
        });
      }
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
  },
};
