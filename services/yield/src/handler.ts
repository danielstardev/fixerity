import { isConflict, type Agent } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';
import { HOUR_MS, computeYiaRecommendation } from '@fixerity/domain';

/**
 * Yield Intelligence Agent (source 2.4). It computes a recommended multiplier per candidate from
 * three signals and posts it for an Operations decision. It does not set prices and nothing it
 * computes is applied automatically (Year 1 advisory mode).
 */
export const yieldAgent: Agent = {
  name: 'yield',
  topics: [TOPICS.MAE_RESULT_READY],
  async handle(_topic, evt, { api }) {
    const id = evt.payload.mae_result_id as string;
    let inputs: any;
    try {
      inputs = await api.get(`/internal/pricing/${id}/inputs`);
    } catch (e) {
      if (isConflict(e)) return; // the result is no longer current
      throw e;
    }
    const at = new Date(inputs.now).getTime();
    const items = inputs.candidates.map((c: any) => {
      const rec = computeYiaRecommendation(
        { utilization: c.utilization, hoursUntilStart: (new Date(c.slot_start).getTime() - at) / HOUR_MS, demandCount: inputs.demand_count },
        inputs.config,
      );
      return { candidate_id: c.candidate_id, multiplier: rec.multiplier, signals: { ...rec.signals, inputs: rec.inputs, weights: rec.weights, unclamped: rec.unclamped, clamped: rec.clamped } };
    });
    try {
      await api.post(`/internal/pricing/${id}/recommendations`, { items });
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
  },
};
