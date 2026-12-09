'use client';

import Link from 'next/link';
import { api, type JobDetail, type JobListItem } from '@/lib/api';
import { useApi } from '@/lib/hooks';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, StatusBadge } from './ui';

export function Notifications() {
  const n = useApi(() => api.notifications(), [], { pollMs: 5000 });
  return (
    <div className="card">
      <h2>
        Notifications{' '}
        {n.data && (
          <span className="badge" data-testid="notifications-unread">
            {n.data.unread} unread
          </span>
        )}
      </h2>
      {n.loading && !n.data && <Loading />}
      <ErrorBox error={n.error} retry={n.reload} />
      {n.data && n.data.items.length === 0 && <Empty>No notifications yet.</Empty>}
      {n.data?.items.map((x) => (
        <div key={x.notification_id} data-testid={`notification-${x.kind}`} style={{ borderBottom: '1px solid #f1e6cc', padding: '4px 0' }}>
          <strong style={{ fontWeight: x.read_at ? 400 : 700 }}>{x.title}</strong> <span className="muted"><DateTime value={x.created_at} /></span>
          <div>{x.body}</div>
          {!x.read_at && (
            <button className="secondary" onClick={() => void api.readNotification(x.notification_id).then(n.reload)} data-testid="notification-read">
              Mark read
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function JobTable({ jobs, base, amountLabel }: { jobs: JobListItem[]; base: string; amountLabel: string }) {
  if (jobs.length === 0) return <Empty>No jobs.</Empty>;
  return (
    <table data-testid="jobs-table">
      <thead>
        <tr>
          <th>Job</th>
          <th>Status</th>
          <th>Appointment</th>
          <th>Shop</th>
          <th>ZIP</th>
          <th>{amountLabel}</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((j) => (
          <tr key={j.job_id} data-testid={`job-row-${j.job_id}`}>
            <td>
              <Link href={`${base}/${j.job_id}`} data-testid="job-link">
                {j.scope_narrative.slice(0, 60)}
              </Link>
            </td>
            <td>
              <StatusBadge status={j.status} />
            </td>
            <td>
              <DateTime value={j.appointment_start} />
            </td>
            <td>{j.shop_business_name}</td>
            <td>{j.service_zip}</td>
            <td>
              <Money cents={j.amount_cents} />
            </td>
            <td>
              {j.payment_hold_reason && <span className="badge">Payment on hold: {j.payment_hold_reason}</span>} {j.scope_creep_flag && <span className="badge">Scope creep flagged</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Read-only job facts shared by the customer and shop job screens. */
export function JobFacts({ job, role }: { job: JobDetail; role: 'customer' | 'shop' }) {
  const p = job.payment;
  return (
    <>
      <div className="card">
        <KV
          rows={[
            ['Status', <StatusBadge key="s" status={job.status} testid="job-status" />],
            ['Scope', job.scope_narrative],
            ['Category', `${job.category ?? '—'} / ${job.sub_type ?? '—'}`],
            [role === 'customer' ? 'Shop' : 'Customer', role === 'customer' ? job.shop_business_name : job.customer_display_name],
            ['Appointment', <span key="a"><DateTime value={job.appointment_start} /> – <DateTime value={job.appointment_end} /></span>],
            ['Estimated hours', String(job.estimated_hours)],
            ['Service address', job.service_address ?? `ZIP ${job.service_zip} (street address no longer stored)`],
            ...(role === 'shop'
              ? ([['Your net (contract)', <Money key="n" cents={job.terms.shop_net_cents} />]] as [string, React.ReactNode][])
              : ([['Contract price', <Money key="c" cents={job.terms.customer_price_cents} />]] as [string, React.ReactNode][])),
            ['Price ceiling', <Money key="pc" cents={job.terms.price_ceiling_cents} />],
            ['Server time', <DateTime key="t" value={job.server_time} />],
          ]}
        />
        {job.payment_hold_reason && (
          <div className="warn" data-testid="payment-hold">
            Payment is on hold: {job.payment_hold_reason}
          </div>
        )}
        {job.scope_creep_flag && <div className="warn">This job took more than 3× the estimated time and was flagged for Operations.</div>}
      </div>

      <div className="card">
        <h2>Payment</h2>
        {!p ? (
          <Empty>No payment record.</Empty>
        ) : (
          <KV
            rows={[
              ['Payment status', <StatusBadge key="ps" status={p.status} testid="payment-status" />],
              ...(role === 'customer'
                ? ([
                    ['Card hold (authorization)', <Money key="a" cents={p.amount_authorized_cents} />],
                    ['Charged (captured)', <Money key="c" cents={p.amount_captured_cents} />],
                    ['Hold valid until', <DateTime key="cb" value={p.capture_before} />],
                  ] as [string, React.ReactNode][])
                : ([
                    ['Payout status', <StatusBadge key="ts" status={p.transfer_status} testid="transfer-status" />],
                    ['Payout amount', <Money key="ta" cents={p.transfer_amount_cents} />],
                  ] as [string, React.ReactNode][])),
            ]}
          />
        )}
        {role === 'customer' && p?.status === 'AUTHORIZED' && <p className="muted">An authorization is a card hold, not a charge. You are charged only at settlement.</p>}
      </div>

      <div className="card">
        <h2>Invoice</h2>
        {!job.invoice ? (
          <Empty>No invoice submitted yet.</Empty>
        ) : (
          <>
            <table data-testid="invoice-table">
              <tbody>
                {job.invoice.line_items.map((l, i) => (
                  <tr key={i}>
                    <td>{l.description}</td>
                    <td>
                      <Money cents={l.amount_cents} />
                    </td>
                  </tr>
                ))}
                <tr>
                  <th>Total</th>
                  <th data-testid="invoice-total">
                    <Money cents={job.invoice.total_cents} />
                  </th>
                </tr>
              </tbody>
            </table>
            <p>
              Invoice status: <StatusBadge status={job.invoice.status} testid="invoice-status" /> · Ceiling <Money cents={job.invoice.ceiling_cents} />
              {job.invoice.approved_total_cents !== null && (
                <>
                  {' '}
                  · Approved amount <Money cents={job.invoice.approved_total_cents} />
                </>
              )}
            </p>
            {job.invoice.exceeds_ceiling && <div className="warn">The invoice is above the agreed ceiling. Payment is held for Operations review.</div>}
          </>
        )}
      </div>

      {job.dispute && (
        <div className="card" data-testid="dispute-box">
          <h2>Dispute</h2>
          <KV
            rows={[
              ['Status', <StatusBadge key="d" status={job.dispute.status} testid="dispute-status" />],
              ['Reason', job.dispute.reason_code],
              ['Description', job.dispute.description],
              ['Opened', <DateTime key="o" value={job.dispute.opened_at} />],
              ['Outcome', job.dispute.outcome ?? 'Not resolved yet'],
            ]}
          />
        </div>
      )}

      <div className="card">
        <h2>Timeline</h2>
        <table data-testid="job-timeline">
          <thead>
            <tr>
              <th>When</th>
              <th>Event</th>
              <th>From</th>
              <th>To</th>
              <th>By</th>
            </tr>
          </thead>
          <tbody>
            {job.lifecycle_events.map((e, i) => (
              <tr key={i}>
                <td>
                  <DateTime value={e.occurred_at} />
                </td>
                <td>{e.event_type}</td>
                <td>{e.from_status ?? '—'}</td>
                <td>{e.to_status}</td>
                <td>{e.actor_role}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
