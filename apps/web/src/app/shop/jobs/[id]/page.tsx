'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { JobFacts } from '@/components/shared';
import { ErrorBox, Loading, Money, Shell, dollars, toCents } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function Body() {
  const { id } = useParams<{ id: string }>();
  const q = useApi(() => api.shopJob(id), [id], { pollMs: 3000 });
  const act = useAction();
  const [lines, setLines] = useState<{ description: string; amount: string }[]>([{ description: '', amount: '' }]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [result, setResult] = useState<{ status: string; exceeds_ceiling: boolean } | null>(null);
  const job = q.data;
  if (q.loading && !job) return <Loading what="Loading the job" />;
  if (!job) return <ErrorBox error={q.error} retry={q.reload} />;
  const cents = lines.map((l) => toCents(l.amount));
  const total = cents.reduce<number>((n, c) => n + (c ?? 0), 0);
  const step = (action: 'ack' | 'arrived' | 'completed') => void act.run(() => api.shopJobAction(id, action)).then(q.reload);

  const submitInvoice = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (lines.some((l) => l.description.trim() === '')) return setLocalError('Every line needs a description.');
    if (cents.some((c) => c === null)) return setLocalError('Every amount must be a dollar amount like 120 or 120.50.');
    if (total <= 0) return setLocalError('The invoice total must be greater than zero.');
    void act
      .run(async () => {
        const r = await api.shopInvoice(id, lines.map((l, i) => ({ description: l.description.trim(), amount_cents: cents[i]! })));
        setResult(r);
      })
      .then(q.reload);
  };

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <h2>Next step</h2>
        <div className="row">
          {job.can.acknowledge && (
            <button disabled={act.busy} onClick={() => step('ack')} data-testid="job-ack">
              Acknowledge job
            </button>
          )}
          {job.can.arrive && (
            <button disabled={act.busy} onClick={() => step('arrived')} data-testid="job-arrived">
              I have arrived
            </button>
          )}
          {job.can.complete && (
            <button disabled={act.busy} onClick={() => step('completed')} data-testid="job-completed">
              Mark job completed
            </button>
          )}
          {!job.can.acknowledge && !job.can.arrive && !job.can.complete && !job.can.invoice && <span className="muted" data-testid="job-no-action">Nothing for you to do on this job right now.</span>}
        </div>
        <ErrorBox error={act.error} />
      </div>

      {job.can.invoice && (
        <form className="card" onSubmit={submitInvoice} data-testid="invoice-form">
          <h2>Submit your invoice</h2>
          <p className="muted">
            Enter what the customer should pay in total (the customer-facing amount). Contract price <Money cents={job.terms.customer_price_cents} />, ceiling <Money cents={job.terms.price_ceiling_cents} />. An
            invoice above the ceiling is held for Operations review. One invoice per job.
          </p>
          {lines.map((l, i) => (
            <div key={i} className="row" style={{ marginBottom: 6 }}>
              <input type="text" style={{ flex: 2 }} placeholder="Description" maxLength={200} value={l.description} onChange={(e) => setLines(lines.map((x, k) => (k === i ? { ...x, description: e.target.value } : x)))} data-testid={`invoice-desc-${i}`} />
              <input type="text" style={{ flex: 1 }} placeholder="Amount ($)" inputMode="decimal" value={l.amount} onChange={(e) => setLines(lines.map((x, k) => (k === i ? { ...x, amount: e.target.value } : x)))} data-testid={`invoice-amount-${i}`} />
              {lines.length > 1 && (
                <button type="button" className="secondary" onClick={() => setLines(lines.filter((_, k) => k !== i))} data-testid={`invoice-remove-${i}`}>
                  Remove
                </button>
              )}
            </div>
          ))}
          <div className="row">
            <button type="button" className="secondary" onClick={() => setLines([...lines, { description: '', amount: '' }])} data-testid="invoice-add-line">
              Add line
            </button>
            <strong data-testid="invoice-form-total">Total {dollars(total)}</strong>
            {total > job.terms.price_ceiling_cents && <span className="badge">Above the ceiling — will be held</span>}
          </div>
          {localError && <div className="error">{localError}</div>}
          <p>
            <button type="submit" disabled={act.busy} data-testid="invoice-submit">
              Submit invoice
            </button>
          </p>
        </form>
      )}
      {result && (
        <div className={result.exceeds_ceiling ? 'warn' : 'notice'} data-testid="invoice-result">
          Invoice submitted: {result.status}.{result.exceeds_ceiling ? ' It is above the contract ceiling, so payment is on hold until Operations reviews it.' : ''}
        </div>
      )}

      <JobFacts job={job} role="shop" />
    </>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Job">
      <Body />
    </Shell>
  );
}
