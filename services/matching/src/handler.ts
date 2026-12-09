import { isConflict, type Agent } from '@fixerity/agent-runtime';
import { TOPICS } from '@fixerity/contracts';
import { complexityToHours, resolveAvailability, runMatching, type MaeShopInput } from '@fixerity/domain';

/**
 * Matching & Allocation Engine (source 2.3): a stateless scorer. It reads its inputs from the
 * shared API, applies the hard filters and the weighted score with the pure domain functions, and
 * posts the result back. It never writes to the database and never talks to another agent.
 */
class MatchingTimeout extends Error {}

export const matchingAgent: Agent = {
  name: 'matching',
  topics: [TOPICS.INTENT_CREATED, TOPICS.INTENT_REMATCH_REQUESTED],
  async handle(_topic, evt, { api, now }) {
    const jsrId = evt.payload.jsr_id as string;
    const started = now();
    let inputs: any;
    try {
      inputs = await api.get(`/internal/matching/${jsrId}/inputs`);
    } catch (e) {
      if (isConflict(e)) return; // cancelled, already matched, or another run owns it
      throw e;
    }
    try {
      const at = new Date(inputs.now);
      const jsr = inputs.jsr;
      const duration = complexityToHours(jsr.complexity);
      // A slot must start far enough ahead for both confirmations and activation to finish first
      // (30 min proposal expiry + 15 min shop ACK). Expressed as a floor on the allowed start time.
      const earliest = new Date(at.getTime() + inputs.min_lead_minutes * 60_000);
      const cw = jsr.availability_window ? { start: new Date(jsr.availability_window.start), end: new Date(jsr.availability_window.end) } : null;
      const customerWindow = { start: cw && cw.start > earliest ? cw.start : earliest, end: cw ? cw.end : new Date(at.getTime() + 30 * 24 * 3_600_000) };
      const pool: MaeShopInput[] = inputs.pool.map((s: any) => ({
        shopId: s.shopId,
        active: s.active,
        suspensionFlags: s.suspensionFlags,
        serviceCategories: s.serviceCategories,
        serviceSubTypes: s.serviceSubTypes,
        serviceRadiusKm: s.serviceRadiusKm,
        baseRateCentsPerHr: s.baseRateCentsPerHr,
        minimumJobValueCents: s.minimumJobValueCents,
        maximumJobValueCents: s.maximumJobValueCents,
        preferredUrgencyTiers: s.preferredUrgencyTiers,
        performanceScore: s.performanceScore,
        jobsCompleted: s.jobsCompleted,
        createdAt: new Date(s.createdAt),
        distanceM: s.distanceM,
        // Availability is resolved, never assumed: existing reservations, the customer's window,
        // the shop's timezone/DST and override dates all apply. null means "no slot".
        slot: resolveAvailability(s.calendar, jsr.urgency_tier, at, {
          durationHours: duration,
          reservations: s.reservations.map((r: any) => ({ start: new Date(r.start), end: new Date(r.end) })),
          customerWindow,
        }),
      }));
      const result = runMatching(
        { jsrId, category: jsr.category, subType: jsr.sub_type, urgencyTier: jsr.urgency_tier, complexity: jsr.complexity, estimatedValueCents: jsr.estimated_value_cents, preferences: jsr.preferences ?? undefined },
        pool,
        { weights: inputs.weights, tieThreshold: inputs.tie_threshold, excludeShopIds: inputs.excluded_shop_ids },
      );
      const elapsed = Math.round(now() - started);
      if (elapsed > inputs.timeout_ms) throw new MatchingTimeout(`matching took ${elapsed}ms`);
      const raw = new Map<string, any>(inputs.pool.map((s: any) => [s.shopId, s]));
      await api.post(`/internal/matching/${jsrId}/result`, {
        jsr_version: jsr.version,
        duration_ms: elapsed,
        data_source: inputs.data_source,
        excluded_shop_ids: inputs.excluded_shop_ids,
        result: {
          shopsInPool: result.shopsInPool,
          shopsFiltered: result.shopsFiltered,
          noMatch: result.noMatch,
          constraintAnalysis: result.constraintAnalysis,
          scoringWeights: result.scoringWeights,
          tieThreshold: result.tieThreshold,
          ties: result.ties,
          candidates: result.candidates.map((c) => {
            const s = raw.get(c.shopId);
            return {
              ...c,
              slot: { start: c.slot.start.toISOString(), end: c.slot.end.toISOString(), proximityScore: c.slot.proximityScore },
              scoringInputs: {
                baseRateCentsPerHr: s.baseRateCentsPerHr,
                performanceScore: s.performanceScore,
                jobsCompleted: s.jobsCompleted,
                serviceRadiusKm: s.serviceRadiusKm,
                currentUtilization: s.currentUtilization,
                minimumJobValueCents: s.minimumJobValueCents,
                maximumJobValueCents: s.maximumJobValueCents,
                distanceM: s.distanceM,
                createdAt: s.createdAt,
                estimatedHours: duration,
                tieGroup: c.tieGroup,
              },
            };
          }),
        },
      });
    } catch (e) {
      if (isConflict(e)) return; // the request changed while we were matching: the result is stale
      // Fail loudly and predictably: the API schedules the retry (30s, max 3) or escalates to Ops.
      await api
        .post(`/internal/matching/${jsrId}/timeout`, { reason: e instanceof MatchingTimeout ? 'TIMEOUT' : 'ERROR', duration_ms: Math.round(now() - started), detail: String((e as Error).message).slice(0, 280) })
        .catch((e2) => {
          if (!isConflict(e2)) throw e2;
        });
    }
  },
};
