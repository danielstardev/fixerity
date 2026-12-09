'use client';

import Link from 'next/link';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge } from '@/components/ui';
import { api, type Json } from '@/lib/api';
import { useApi } from '@/lib/hooks';

function Body() {
  const q = useApi(() => api.shopPayments(), [], { pollMs: 5000 });
  if (q.loading && !q.data) return <Loading />;
  if (!q.data) return <ErrorBox error={q.error} retry={q.reload} />;
  const d = q.data;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <h2>Earnings</h2>
        <p className="muted">Figures come from transfers actually created. A job counts as paid only after its transfer exists.</p>
        <KV
          rows={[
            ['Payout account', `${d.payout_account.linked ? 'Linked' : 'Not linked'} · ${d.payout_account.verified ? 'verified by Operations' : 'not verified yet'}`],
            ['Transferred to you', <strong key="t" data-testid="earnings-transferred"><Money cents={d.totals.transferred_cents} /></strong>],
            ['Jobs paid out', <span key="p" data-testid="earnings-paid-jobs">{d.totals.paid_jobs}</span>],
            ['Jobs with payout pending', <span key="n" data-testid="earnings-pending-jobs">{d.totals.pending_jobs}</span>],
          ]}
        />
        {!d.payout_account.linked && (
          <p>
            <Link href="/shop/onboarding">Link a payout account</Link>
          </p>
        )}
      </div>
      <div className="card">
        <h2>Per job</h2>
        {d.items.length === 0 ? (
          <Empty>No payments yet.</Empty>
        ) : (
          <table data-testid="shop-payments-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Job status</th>
                <th>Customer payment</th>
                <th>Payout</th>
                <th>Payout amount</th>
                <th>Settled</th>
                <th>Hold</th>
              </tr>
            </thead>
            <tbody>
              {(d.items as Json[]).map((p) => (
                <tr key={p.payment_id} data-testid={`shop-payment-row-${p.job_id}`}>
                  <td>
                    <Link href={`/shop/jobs/${p.job_id}`}>Open</Link>
                  </td>
                  <td>
                    <StatusBadge status={p.job_status} />
                  </td>
                  <td>
                    <StatusBadge status={p.status} testid="payment-status" />
                  </td>
                  <td>
                    <StatusBadge status={p.transfer_status} testid="transfer-status" />
                  </td>
                  <td>
                    <Money cents={p.transfer_amount_cents} />
                  </td>
                  <td>
                    <DateTime value={p.settled_at} />
                  </td>
                  <td>{p.payment_hold_reason ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Payments">
      <Body />
    </Shell>
  );
}
