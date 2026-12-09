import { ApiError, isConflict, isTransient, type Agent, type ApiClient } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';

/**
 * Activation Service (source stage 5). Orchestrates a dual-confirmed proposal into an active job:
 *   begin     recheck eligibility, reserve the slot, open the payment record
 *   authorize place the card hold (manual capture; a hold is not a charge and not escrow)
 *   finalize  create the job - only with a confirmed hold of the full amount
 * and compensates when a later step fails: the slot is released and the hold is voided.
 */
async function finalizeOrCompensate(api: ApiClient, proposalId: string): Promise<void> {
  try {
    await api.post(`/internal/activation/${proposalId}/finalize`);
  } catch (e) {
    if (isTransient(e)) throw e; // retried by the runtime; finalize is idempotent
    const code = e instanceof ApiError ? e.code : '';
    if (code === 'NOT_ACTIVATABLE') return; // already closed or activated elsewhere
    // The slot and/or the hold exist but the job could not be created: undo both.
    const reason = code === 'AUTH_SHORT' ? 'AUTH_SHORT' : code === 'PAYMENT_NOT_AUTHORIZED' || code === 'AUTHORIZATION_EXPIRED' ? 'PAYMENT_FAILED' : 'ACTIVATION_ERROR';
    await api.post(`/internal/activation/${proposalId}/fail`, { reason });
  }
}

export const activationAgent: Agent = {
  name: 'activation',
  topics: [TOPICS.PROPOSAL_SHOP_CONFIRMED, TOPICS.PAYMENT_ESCROW_CHARGED],
  async handle(topic, evt, { api }) {
    const proposalId = evt.payload.proposal_id as string;

    if (topic === TOPICS.PAYMENT_ESCROW_CHARGED) {
      // Arrives from the authoritative payment state (webhook path), e.g. after card authentication.
      if (evt.event_type === 'PAYMENT_AUTHORIZED') {
        if (typeof evt.payload.amount_authorized_cents === 'number') await finalizeOrCompensate(api, proposalId);
      } else if (evt.event_type === 'PAYMENT_AUTH_FAILED') {
        await api.post(`/internal/activation/${proposalId}/fail`, { reason: 'PAYMENT_FAILED' });
      }
      return;
    }

    const begun = await api.post(`/internal/activation/${proposalId}/begin`);
    if (begun.state !== 'BEGUN') return; // already activated, not activatable, or failed and compensated by the API
    let auth: { status: string };
    try {
      auth = await api.post(`/internal/activation/${proposalId}/authorize`);
    } catch (e) {
      if (isConflict(e)) return;
      throw e;
    }
    switch (auth.status) {
      case 'AUTHORIZED':
        return finalizeOrCompensate(api, proposalId);
      case 'REQUIRES_ACTION':
        return; // wait for the customer; the result arrives as PAYMENT_AUTHORIZED / PAYMENT_AUTH_FAILED
      case 'AUTHORIZED_SHORT':
        await api.post(`/internal/activation/${proposalId}/fail`, { reason: 'AUTH_SHORT' });
        return;
      case 'FAILED':
        await api.post(`/internal/activation/${proposalId}/fail`, { reason: 'PAYMENT_FAILED' });
        return;
      case 'UNKNOWN':
        // Ambiguous gateway timeout: do not guess. Retry later with the same idempotency key.
        throw new Error('authorization outcome unknown; will reconcile with the same idempotency key');
      default:
        return; // VOIDED / AUTH_EXPIRED etc: nothing to do
    }
  },
};
