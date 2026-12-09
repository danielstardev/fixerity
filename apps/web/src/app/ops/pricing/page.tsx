'use client';

import { useState } from 'react';
import { DateTime, Empty, ErrorBox, Loading, Money, Shell } from '@/components/ui';
import { api, type PricingGroup } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function Group({ g, bounds, done }: { g: PricingGroup; bounds: { min: number; max: number }; done: () => void }) {
  const act = useAction();
  const [override, setOverride] = useState('1.000');
  const m = Number(override);
  const valid = Number.isFinite(m) && m >= bounds.min && m <= bounds.max && /^\d(\.\d{1,3})?$/.test(override.trim());
  const run = (b: Parameters<typeof api.opsApprovePricing>[1]) => void act.run(() => api.opsApprovePricing(g.mae_result_id, b)).then(done);
  return (
    <div className="card" data-testid={`pricing-group-${g.mae_result_id}`}>
      <h2>
        {g.category} / {g.sub_type} · ZIP {g.zip} · {g.urgency_tier}
      </h2>
      <p className="muted">
        Request {g.jsr_id} · matching result {g.mae_result_id} · recommended <DateTime value={g.created_at} />
      </p>
      <table>
        <thead>
          <tr>
            <th>Rank</th>
            <th>Shop</th>
            <th>Base price</th>
            <th>Recommended ×</th>
            <th>Utilization signal</th>
            <th>Proximity signal</th>
            <th>Demand signal</th>
            <th>Inputs</th>
            <th>Slot</th>
            <th>Decision</th>
          </tr>
        </thead>
        <tbody>
          {g.candidates.map((c) => (
            <tr key={c.candidate_id} data-testid={`pricing-candidate-${c.candidate_id}`}>
              <td>{c.rank}</td>
              <td>{c.business_name}</td>
              <td>
                <Money cents={c.raw_price_cents} />
              </td>
              <td data-testid="pricing-recommended">{c.recommended_multiplier}</td>
              <td>{c.signals?.signals?.utilization ?? c.signals?.utilization ?? '—'}</td>
              <td>{c.signals?.signals?.proximity ?? c.signals?.proximity ?? '—'}</td>
              <td>{c.signals?.signals?.demand ?? c.signals?.demand ?? '—'}</td>
              <td className="muted">{c.signals?.inputs ? `util ${c.signals.inputs.utilization}, ${Number(c.signals.inputs.hoursUntilStart).toFixed(1)} h to start, demand ${c.signals.inputs.demandCount}` : '—'}</td>
              <td>
                <DateTime value={c.slot_start} />
              </td>
              <td>{c.status === 'DECIDED' ? `${c.decision} × ${c.approved_multiplier}` : 'Pending'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">Your decision applies to every pending candidate of this result and is recorded with your staff id and the signals above.</p>
      <div className="row">
        <button disabled={act.busy} onClick={() => run({})} data-testid={`pricing-approve-${g.mae_result_id}`}>
          Approve as computed
        </button>
        <button disabled={act.busy} onClick={() => run({ action: 'NO_ADJUSTMENT' })} data-testid={`pricing-no-adjustment-${g.mae_result_id}`}>
          No adjustment (1.000)
        </button>
        <input type="text" inputMode="decimal" style={{ width: 100 }} value={override} onChange={(e) => setOverride(e.target.value)} data-testid={`pricing-override-value-${g.mae_result_id}`} />
        <button className="secondary" disabled={act.busy || !valid} onClick={() => run({ multiplier: m })} data-testid={`pricing-override-${g.mae_result_id}`}>
          Override ({bounds.min}–{bounds.max})
        </button>
      </div>
      <ErrorBox error={act.error} />
    </div>
  );
}

function Body() {
  const q = useApi(() => api.opsPricing(), [], { pollMs: 3000 });
  if (q.loading && !q.data) return <Loading />;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && (
        <>
          <p className="muted" data-testid="pricing-mode">
            {q.data.advisory_mode ? 'Advisory mode: the pricing agent only recommends. Nothing is applied until you decide.' : 'Automatic mode: the pricing agent’s recommendation, always inside the allowed band, is applied as soon as it arrives and recorded in the audit log. Nothing waits here unless it was already waiting.'}
          </p>
          {q.data.items.length === 0 && <Empty>No pricing decisions are waiting.</Empty>}
          {q.data.items.map((g) => (
            <Group key={g.mae_result_id} g={g} bounds={q.data!.bounds} done={q.reload} />
          ))}
        </>
      )}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Pricing decisions">
      <Body />
    </Shell>
  );
}
