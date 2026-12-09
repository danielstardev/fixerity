'use client';

import Link from 'next/link';
import { useState } from 'react';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, StatusBadge } from './ui';
import { api } from '@/lib/api';
import { useAction, useApi, useSession } from '@/lib/hooks';

const FLAG_TEXT: Record<string, string> = {
  budget_ceiling_exceeded: 'I understand this price is above the budget ceiling I set.',
  scope_warning: 'I understand this kind of job may exceed the platform limit and the scope may need review.',
};

/**
 * A contract proposal with everything the customer needs to decide: status, terms, price and ceiling, flags
 * that must be acknowledged, and the Confirm / Decline buttons. Used by the proposal page and, over the
 * dashboard, by the live-matching panel; both show the same proposal through the same API calls.
 * `onChanged` is told when the customer has confirmed or declined, so the caller can refresh its own data.
 */
export function ProposalReview({ id, onChanged }: { id: string; onChanged?: () => void }) {
  const { me } = useSession();
  const q = useApi(() => api.getProposal(id), [id], { pollMs: 3000 });
  const act = useAction();
  const pdf = useAction();
  const [acks, setAcks] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const cards = useApi(() => api.paymentMethods(), []);
  const p = q.data;
  if (q.loading && !p) return <Loading what="Loading the proposal" />;
  if (!p) return <ErrorBox error={q.error} retry={q.reload} />;
  const missing = p.required_acknowledgements.filter((f) => !acks.includes(f));
  const policy = p.cancellation_policy;
  const noCard = !!cards.data && !cards.data.items.some((x) => x.is_default);

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <p>
          Status: <StatusBadge status={p.status} testid="proposal-status" />
          {p.status_reason && (
            <span data-testid="proposal-reason">
              {' '}
              — reason: {p.status_reason}
            </span>
          )}
        </p>
        <p data-testid="proposal-progress">
          {p.status === 'PENDING' && p.actionable && <>Waiting for your decision. This proposal expires at <DateTime value={p.expiry_at} /> (server time now <DateTime value={p.server_time} />).</>}
          {p.status === 'PENDING' && !p.actionable && 'This proposal has passed its expiry time and is being closed.'}
          {p.status === 'CUSTOMER_CONFIRMED' && <>You confirmed. Waiting for the shop to confirm by <DateTime value={p.shop_ack_deadline} />. Nothing is booked yet.</>}
          {p.status === 'SHOP_CONFIRMED' && 'Both sides confirmed. Authorizing your payment method and reserving the appointment. Nothing is booked yet.'}
          {p.status === 'ACTIVATED' && !p.job && 'Activated. Loading the job…'}
          {p.status === 'DECLINED' && 'This proposal is closed.'}
          {p.status === 'EXPIRED' && 'This proposal expired.'}
        </p>
        {p.job && (
          <div className="notice" data-testid="proposal-booked">
            Your job is booked.{' '}
            <Link href={`/customer/jobs/${p.job.job_id}`} data-testid="proposal-job-link">
              Open the job
            </Link>
          </div>
        )}
        {p.payment && (
          <p>
            Payment status: <StatusBadge status={p.payment.status} testid="payment-status" />
            {p.payment.failure_code && <> ({p.payment.failure_code})</>}
          </p>
        )}
        {p.payment?.status === 'REQUIRES_ACTION' && me?.demo_mode && (
          <div className="warn" data-testid="payment-action-box">
            Your card needs an authentication step. In demo mode there is no bank screen; use these buttons to simulate it.
            <div className="row">
              <button disabled={act.busy} onClick={() => void act.run(() => api.completePaymentAction(p.payment!.payment_id, true)).then(q.reload).then(onChanged)} data-testid="payment-complete-action">
                Complete authentication
              </button>
              <button className="secondary" disabled={act.busy} onClick={() => void act.run(() => api.completePaymentAction(p.payment!.payment_id, false)).then(q.reload).then(onChanged)} data-testid="payment-fail-action">
                Fail authentication
              </button>
            </div>
          </div>
        )}
        {(p.status === 'DECLINED' || p.status === 'EXPIRED') && (
          <p>
            <Link href={`/customer/requests/${p.jsr_id}`} data-testid="proposal-back-to-request">
              Back to your request
            </Link>{' '}
            to see what happens next.
          </p>
        )}
      </div>

      <div className="card">
        <h2>Terms</h2>
        <KV
          rows={[
            ['Shop', p.shop_business_name ?? '—'],
            ['Work', p.scope_narrative],
            ['Appointment', <span key="a"><DateTime value={p.appointment_start} /> – <DateTime value={p.appointment_end} /> ({p.estimated_hours} h estimated)</span>],
            ['Shop price', <Money key="b" cents={p.base_price_cents} />],
            ['Platform fee', <Money key="f" cents={p.platform_fee_cents} />],
            ['Your price', <strong key="t" data-testid="proposal-price"><Money cents={p.customer_price_cents} /></strong>],
            ['Price ceiling (maximum the final invoice may reach)', <span key="c" data-testid="proposal-ceiling"><Money cents={p.price_ceiling_cents} /></span>],
            ['Cancellation', `Free until ${policy.customer_free_cancel_hrs} hours before the appointment; after that a fee of $${(Number(policy.fee_cents) / 100).toFixed(2)} is stated in the contract. It is not charged automatically.`],
          ]}
        />
        <p className="muted">
          When the job is activated, a card hold (authorization) for the price ceiling is placed. It is not a charge. You are charged the final invoice amount, never above the ceiling, at settlement.
        </p>
        <p>
          <button className="secondary" disabled={pdf.busy || p.pdf_status !== 'READY'} onClick={() => void pdf.run(async () => window.open((await api.proposalPdf(id)).url, '_blank', 'noopener'))} data-testid="proposal-pdf">
            {p.pdf_status === 'READY' ? 'Open contract PDF' : `Contract PDF: ${p.pdf_status}`}
          </button>
        </p>
        <ErrorBox error={pdf.error} />
      </div>

      {(p.budget_ceiling_exceeded || p.scope_warning || p.insurance_unverified) && (
        <div className="card" data-testid="proposal-flags">
          <h2>Please note</h2>
          {p.insurance_unverified && (
            <div className="warn" data-testid="flag-insurance_unverified">
              This shop&apos;s insurance has not been verified by Fixerity.
            </div>
          )}
          {p.budget_ceiling_exceeded && (
            <div className="warn" data-testid="flag-budget_ceiling_exceeded">
              The price is above the budget ceiling you set.
            </div>
          )}
          {p.scope_warning && (
            <div className="warn" data-testid="flag-scope_warning">
              This type of job is usually above the platform limit.
            </div>
          )}
          {p.actionable &&
            p.required_acknowledgements.map((f) => (
              <label key={f} className="inline">
                <input type="checkbox" checked={acks.includes(f)} onChange={(e) => setAcks(e.target.checked ? [...acks, f] : acks.filter((x) => x !== f))} data-testid={`ack-${f}`} /> {FLAG_TEXT[f] ?? f}
              </label>
            ))}
        </div>
      )}

      {p.actionable ? (
        <div className="card">
          <h2>Your decision</h2>
          {noCard && (
            <div className="warn" data-testid="proposal-needs-card">
              You need a saved card before you can confirm. Saving a card does not charge it.{' '}
              <Link href="/customer/payments?for=proposal" data-testid="proposal-add-payment">
                Add a payment method
              </Link>
            </div>
          )}
          <div className="row">
            <button disabled={act.busy || missing.length > 0 || noCard} onClick={() => void act.run(() => api.confirmProposal(id, acks)).then(q.reload).then(onChanged)} data-testid="proposal-confirm">
              Confirm this proposal
            </button>
            {missing.length > 0 && <span className="muted">Tick the acknowledgement(s) above to confirm.</span>}
          </div>
          <label>Reason for declining (optional)</label>
          <input type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="proposal-decline-reason" />
          <p>
            <button className="danger" disabled={act.busy} onClick={() => void act.run(() => api.declineProposal(id, reason.trim() || undefined)).then(q.reload).then(onChanged)} data-testid="proposal-decline">
              Decline — show me the next option
            </button>
          </p>
          <ErrorBox error={act.error} />
        </div>
      ) : (
        <ErrorBox error={act.error} />
      )}

      <div className="card">
        <h2>Other ranked shops (for reference only)</h2>
        {p.alternatives.length === 0 ? (
          <Empty>No other shops were ranked.</Empty>
        ) : (
          <table data-testid="alternatives-table">
            <thead>
              <tr>
                <th>Rank</th>
                <th>Shop</th>
                <th>Base price</th>
                <th>Earliest slot</th>
              </tr>
            </thead>
            <tbody>
              {p.alternatives.map((a) => (
                <tr key={a.rank}>
                  <td>{a.rank}</td>
                  <td>{a.business_name}</td>
                  <td>
                    <Money cents={a.raw_price_cents} />
                  </td>
                  <td>
                    <DateTime value={a.slot_start} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted">These cannot be chosen directly. If you decline, the next eligible shop is offered to you as a new proposal.</p>
      </div>
    </>
  );
}
