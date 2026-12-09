'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge, toCents } from '@/components/ui';
import { api, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function Body() {
  const { id } = useParams<{ id: string }>();
  const q = useApi(() => api.opsDispute(id), [id], { pollMs: 5000 });
  const act = useAction();
  const ev = useAction();
  const [outcome, setOutcome] = useState('RELEASE');
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [result, setResult] = useState<Json | null>(null);
  const d = q.data;
  if (q.loading && !d) return <Loading />;
  if (!d) return <ErrorBox error={q.error} retry={q.reload} />;
  const { dispute, job, contract, invoice, payment, resolution } = d as { dispute: Json; job: Json; contract: Json | null; invoice: Json | null; payment: Json | null; resolution: Json | null };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const body: { outcome: string; notes: string; amount_cents?: number } = { outcome, notes: notes.trim() };
    if (outcome === 'PARTIAL') {
      const c = toCents(amount);
      if (c === null || c <= 0) return setLocalError('PARTIAL needs the amount to charge the customer, in dollars.');
      body.amount_cents = c;
    }
    void act.run(async () => setResult(await api.opsResolveDispute(id, body))).then(q.reload);
  };

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <KV
          rows={[
            ['Dispute status', <StatusBadge key="s" status={dispute.status} testid="dispute-status" />],
            ['Reason', dispute.reason_code],
            ['Customer says', dispute.description],
            ['Opened', <DateTime key="o" value={dispute.opened_at} />],
            ['Job status before dispute', dispute.prior_job_status],
            ['Job status now', <StatusBadge key="j" status={job.status} testid="job-status" />],
            ['Shop', contract?.business_name ?? '—'],
            ['Work', contract?.scope_narrative ?? '—'],
            ['Contract price / ceiling', <span key="p"><Money cents={contract?.customer_price_cents} /> / <Money cents={contract?.price_ceiling_cents} /></span>],
            ['Invoice', invoice ? <span key="i"><Money cents={invoice.total_cents} /> ({invoice.status})</span> : 'None submitted'],
            ['Payment', payment ? <span key="pay"><StatusBadge status={payment.status} testid="payment-status" /> hold <Money cents={payment.amount_authorized_cents} />, captured <Money cents={payment.amount_captured_cents} /></span> : 'None'],
          ]}
        />
      </div>

      <div className="card">
        <h2>Evidence</h2>
        {(d.evidence as Json[]).length === 0 ? (
          <Empty>No evidence files.</Empty>
        ) : (
          (d.evidence as Json[]).map((e) => (
            <p key={e.object_id}>
              <button className="secondary" disabled={ev.busy} onClick={() => void ev.run(async () => window.open((await api.uploadUrl(e.object_id)).url, '_blank', 'noopener'))} data-testid={`evidence-${e.object_id}`}>
                Open {e.mime_type} ({Math.round(e.size_bytes / 1024)} KB)
              </button>
            </p>
          ))
        )}
        <ErrorBox error={ev.error} />
      </div>

      <div className="card">
        <h2>Resolution</h2>
        {resolution ? (
          <KV
            rows={[
              ['Outcome', <strong key="o" data-testid="resolution-outcome">{resolution.outcome}</strong>],
              ['Charged to customer', <Money key="c" cents={resolution.captured_cents} />],
              ['Paid to shop', <Money key="s" cents={resolution.shop_payout_cents} />],
              ['Notes', resolution.notes],
              ['Resolved', <DateTime key="r" value={resolution.resolved_at} />],
            ]}
          />
        ) : (
          <form onSubmit={submit} data-testid="resolve-form">
            <label>Outcome</label>
            <select style={{ maxWidth: 520 }} value={outcome} onChange={(e) => setOutcome(e.target.value)} data-testid="resolve-outcome">
              <option value="RELEASE">RELEASE — charge the eligible amount and pay the shop</option>
              <option value="PARTIAL">PARTIAL — charge a reduced amount and pay the shop its share</option>
              <option value="REFUND">REFUND — release the card hold; nothing is charged</option>
            </select>
            {outcome === 'PARTIAL' && (
              <>
                <label>Amount to charge the customer ($, less than the eligible amount)</label>
                <input type="text" inputMode="decimal" style={{ maxWidth: 200 }} value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="resolve-amount" />
              </>
            )}
            <label>Notes (required)</label>
            <textarea required minLength={3} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="resolve-notes" />
            {localError && <div className="error">{localError}</div>}
            <p>
              <button type="submit" disabled={act.busy} data-testid="resolve-submit">
                Resolve dispute
              </button>
            </p>
          </form>
        )}
        <ErrorBox error={act.error} />
        {result && <pre data-testid="resolve-result">{JSON.stringify(result, null, 2)}</pre>}
      </div>

      <div className="card">
        <h2>Job timeline</h2>
        <table data-testid="dispute-timeline">
          <tbody>
            {(d.lifecycle_events as Json[]).map((e, i) => (
              <tr key={i}>
                <td>
                  <DateTime value={e.occurred_at} />
                </td>
                <td>{e.event_type}</td>
                <td>
                  {e.from_status ?? '—'} → {e.to_status}
                </td>
                <td>{e.actor_role}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Dispute">
      <Body />
    </Shell>
  );
}
