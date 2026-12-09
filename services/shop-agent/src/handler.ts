import { isConflict, type Agent } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';
import { autoAcceptSatisfied } from '@fixerity/domain';

/** a conversation is five lines; a few spare calls cover a repeated step */
const MAX_TALK_STEPS = 8;

/**
 * Shop Agent (source 2.2 / 2.5.3). Acts for the shop strictly inside the rules the shop set:
 * when a customer has confirmed a proposal and the MAE score meets the shop's auto-accept
 * threshold, it confirms on the shop's behalf. It never bypasses customer confirmation or payment,
 * and it makes no allocation decisions. It also keeps the hot-path cache projection fresh, and it
 * runs the conversations between the customer's agent and the agents of the matched shops
 * (owner decision, 2026-12-07): it only drives the turns; the API writes each line.
 */
export const shopAgent: Agent = {
  name: 'shop-agent',
  topics: [TOPICS.PROPOSAL_CUSTOMER_CONFIRMED, TOPICS.SHOP_AGENT_UPDATED, TOPICS.MAE_RESULT_READY],
  async handle(topic, evt, { api }) {
    if (topic === TOPICS.MAE_RESULT_READY) {
      // The customer's agent talks with the agent of each matched shop (three at most), all at the same time.
      // Each call writes one line, so the lines reach the customer as they are written. The API holds each
      // side's facts and the model; a conversation that cannot finish is closed there by a timer.
      const { talk_ids } = (await api.get(`/internal/talks/by-result/${evt.payload.mae_result_id}`)) as { talk_ids: string[] };
      await Promise.all(
        talk_ids.map(async (id) => {
          for (let i = 0; i < MAX_TALK_STEPS; i++) {
            const r = (await api.post(`/internal/talks/${id}/step`)) as { done: boolean };
            if (r.done) return;
          }
        }),
      );
      return;
    }
    if (topic === TOPICS.SHOP_AGENT_UPDATED) {
      await api.post(`/internal/sas/agents/${evt.payload.shop_id}/refresh`);
      return;
    }
    const id = evt.payload.proposal_id as string;
    const p = await api.get(`/internal/sas/proposals/${id}`);
    if (p.status !== 'CUSTOMER_CONFIRMED' || !p.active || p.suspension_flags.length > 0) return;
    if (!autoAcceptSatisfied(p.auto_accept_threshold, p.composite_score)) return; // the shop will ACK manually
    try {
      await api.post(`/internal/sas/proposals/${id}/auto-accept`);
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
  },
};
