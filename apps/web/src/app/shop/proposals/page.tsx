'use client';

import { useState } from 'react';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge } from '@/components/ui';
import { api, type ShopProposal } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function Card({ p, reload }: { p: ShopProposal; reload: () => void }) {
  const act = useAction();
  const pdf = useAction();
  const [reason, setReason] = useState('');
  return (
    <div className="card" data-testid={`shop-proposal-${p.proposal_id}`}>
      <KV
        rows={[
          ['Status', <StatusBadge key="s" status={p.status} testid={`shop-proposal-status-${p.proposal_id}`} />],
          ...(p.status_reason ? ([['Reason', p.status_reason]] as [string, React.ReactNode][]) : []),
          ['Work', p.scope_narrative],
          ['Service ZIP', p.service_zip ?? '—'],
          ['Appointment', <span key="a"><DateTime value={p.appointment_start} /> – <DateTime value={p.appointment_end} /> ({p.estimated_hours} h)</span>],
          ['You receive', <strong key="n"><Money cents={p.shop_net_cents} /></strong>],
          ['Customer pays', <span key="c"><Money cents={p.customer_price_cents} /> (ceiling <Money cents={p.price_ceiling_cents} />)</span>],
          ['Price multiplier applied', p.yia_multiplier],
          ['Match score', String(p.composite_score)],
          ['Customer confirmed', <DateTime key="cc" value={p.customer_confirmed_at} />],
          ['Acknowledge by', <span key="d" data-testid={`shop-proposal-deadline-${p.proposal_id}`}><DateTime value={p.shop_ack_deadline} /> (server time now <DateTime value={p.server_time} />)</span>],
        ]}
      />
      {p.shop_auto_accepted && <p className="notice">Confirmed automatically by your auto-accept rule.</p>}
      {p.awaiting_ack ? (
        <>
          <p className="muted">Acknowledging confirms the proposal. The job itself becomes active only after the customer&apos;s payment is authorized, and you acknowledge the job separately.</p>
          <div className="row">
            <button disabled={act.busy} onClick={() => void act.run(() => api.ackShopProposal(p.proposal_id)).then(reload)} data-testid={`shop-proposal-ack-${p.proposal_id}`}>
              Acknowledge
            </button>
            <input type="text" style={{ maxWidth: 320 }} placeholder="Reason for declining" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid={`shop-proposal-decline-reason-${p.proposal_id}`} />
            <button className="danger" disabled={act.busy || reason.trim() === ''} onClick={() => void act.run(() => api.declineShopProposal(p.proposal_id, reason.trim())).then(reload)} data-testid={`shop-proposal-decline-${p.proposal_id}`}>
              Decline
            </button>
          </div>
        </>
      ) : (
        p.status === 'CUSTOMER_CONFIRMED' && <p className="warn">The acknowledgement window has closed; this proposal is being moved to the next shop.</p>
      )}
      <p>
        <button className="secondary" disabled={pdf.busy || p.pdf_status !== 'READY'} onClick={() => void pdf.run(async () => window.open((await api.proposalPdf(p.proposal_id)).url, '_blank', 'noopener'))} data-testid={`shop-proposal-pdf-${p.proposal_id}`}>
          {p.pdf_status === 'READY' ? 'Open contract PDF' : `Contract PDF: ${p.pdf_status}`}
        </button>
      </p>
      <ErrorBox error={act.error ?? pdf.error} />
    </div>
  );
}

function Body() {
  const [filter, setFilter] = useState<'AWAITING' | 'ALL'>('AWAITING');
  const q = useApi(() => api.shopProposals(filter === 'ALL' ? 'ALL' : undefined), [filter], { pollMs: 3000 });
  return (
    <>
      <p className="muted">Only proposals a customer has already confirmed appear here. There is no open list of leads to pick from.</p>
      <label>Show</label>
      <select style={{ maxWidth: 320 }} value={filter} onChange={(e) => setFilter(e.target.value as 'AWAITING' | 'ALL')} data-testid="shop-proposals-filter">
        <option value="AWAITING">Awaiting my acknowledgement</option>
        <option value="ALL">All proposals sent to me</option>
      </select>
      {q.loading && !q.data && <Loading />}
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && q.data.items.length === 0 && <Empty>{filter === 'AWAITING' ? 'Nothing is awaiting your acknowledgement.' : 'No proposals yet.'}</Empty>}
      {q.data?.items.map((p) => <Card key={p.proposal_id} p={p} reload={q.reload} />)}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Proposals">
      <Body />
    </Shell>
  );
}
