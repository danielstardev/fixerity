'use client';

import Link from 'next/link';
import { Icon3D, type Icon3DName } from '@/components/icons';
import { DateTime, Empty, ErrorBox, Loading, Money, Shell } from '@/components/ui';
import { api, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';
import { jobLabel, proposalLabel, queueHref, queueLabel, requestLabel, span } from '@/lib/ops-labels';
import '@/app/ops-dashboard.css';

function Tile({ icon, value, label, note, href, tone, testid }: { icon: Icon3DName; value: number | string; label: string; note?: string; href: string; tone?: 'alert' | 'calm'; testid: string }) {
  return (
    <Link href={href} className="od-tile" data-tone={tone} data-testid={testid}>
      <Icon3D name={icon} size={40} />
      <span className="od-tile-text">
        <strong>{value}</strong>
        <span>{label}</span>
        {note && <small>{note}</small>}
      </span>
    </Link>
  );
}

/** Counts by status, in plain words. The row keeps the code in its test id. */
function Counts({ title, rows, k, label, testid }: { title: string; rows: Json[]; k: string; label: (code: string) => string; testid: string }) {
  return (
    <div className="card od-card" data-testid={testid}>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <Empty>None yet.</Empty>
      ) : (
        <table className="od-rows">
          <tbody>
            {rows.map((r) => (
              <tr key={r[k]} data-testid={`${testid}-${r[k]}`}>
                <td>{label(r[k])}</td>
                <td>{r.n}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Attention({ items, now, total }: { items: Json[]; now: number; total: number }) {
  return (
    <div className="card od-card" data-testid="dash-attention">
      <div className="od-head">
        <h2>Needs your attention</h2>
        <Link href="/ops/queue" data-testid="dashboard-queue-link">
          Open the full queue{total > items.length ? ` (${total})` : ''}
        </Link>
      </div>
      <p className="muted">Overdue first, then the nearest deadline, then the oldest.</p>
      {items.length === 0 ? (
        <p className="od-ok">
          <Icon3D name="check" size={22} /> Nothing is waiting for staff.
        </p>
      ) : (
        <ul className="od-list">
          {items.map((i) => {
            const due = i.sla_due_at ? new Date(i.sla_due_at).getTime() : null;
            const waited = span(now - new Date(i.created_at).getTime());
            return (
              <li key={i.item_id} className="od-item" data-testid={`attention-${i.item_id}`} data-type={i.type}>
                <span className="od-item-what">
                  <strong>{queueLabel(i.type)}</strong>
                  <span>{i.shop_name ? `${i.shop_name} · ` : ''}waiting {waited}</span>
                </span>
                {due !== null ? (
                  <span className="od-due" data-late={i.sla_breached}>
                    {i.sla_breached ? `Overdue by ${span(now - due)}` : `Due in ${span(due - now)}`}
                  </span>
                ) : (
                  <span className="od-due">No deadline</span>
                )}
                <Link href={queueHref(i as { type: string; subject_type: string; subject_id: string })} className="od-go">
                  Open
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function FailedPayouts({ items, reload }: { items: Json[]; reload: () => void }) {
  const act = useAction();
  return (
    <div className="card od-card" id="payouts" data-testid="dash-failed-payouts">
      <h2>Failed payouts</h2>
      <p className="muted">A payout to a shop that failed is never retried on its own. Retry it here once the cause is fixed.</p>
      {items.length === 0 ? (
        <p className="od-ok">
          <Icon3D name="check" size={22} /> No failed payouts.
        </p>
      ) : (
        items.map((p) => (
          <div key={p.payment_id} className="od-payout" data-testid={`failed-payout-${p.payment_id}`}>
            <span>
              <strong>{p.shop_name}</strong>
              <br />
              <span>
                Failed <DateTime value={p.updated_at} />
                {p.failure_code ? ` · ${p.failure_code}` : ''}
              </span>
            </span>
            <strong>
              <Money cents={p.transfer_amount_cents ?? p.amount_captured_cents} />
            </strong>
            <button disabled={act.busy} onClick={() => void act.run(() => api.opsRetryTransfer(p.payment_id)).then(reload)} data-testid={`retry-payout-${p.payment_id}`}>
              Retry payout
            </button>
          </div>
        ))
      )}
      <ErrorBox error={act.error} />
    </div>
  );
}

function Body() {
  const q = useApi(() => api.opsDashboard(), [], { pollMs: 5000 });
  const d = q.data;
  if (q.loading && !d) return <Loading what="Loading the dashboard" />;
  if (!d) return <ErrorBox error={q.error} retry={q.reload} />;

  const now = new Date(d.server_time).getTime();
  const queue = d.queue as Json[];
  const open = queue.reduce((n, r) => n + r.open, 0);
  const late = queue.reduce((n, r) => n + r.sla_breached, 0);
  const ofType = (t: string): number => queue.find((r) => r.type === t)?.open ?? 0;
  const failed = d.failed_payouts as Json[];
  const m = d.money as Json;

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />

      <div className="od-tiles">
        <Tile icon="files" value={open} label="Waiting for staff" note={late > 0 ? `${late} overdue` : open > 0 ? 'None overdue' : 'All clear'} href="/ops/queue" tone={late > 0 ? 'alert' : open === 0 ? 'calm' : undefined} testid="tile-queue" />
        <Tile icon="checklist" value={ofType('SHOP_ACTIVATION')} label="Shops to activate" href="/ops/queue?type=SHOP_ACTIVATION" testid="tile-activation" />
        <Tile icon="shield" value={ofType('DISPUTE')} label="Open disputes" href="/ops/queue?type=DISPUTE" tone={ofType('DISPUTE') > 0 ? 'alert' : undefined} testid="tile-disputes" />
        <Tile icon="wallet" value={failed.length} label="Failed payouts" href="#payouts" tone={failed.length > 0 ? 'alert' : undefined} testid="tile-payouts" />
        <Tile icon="users" value={d.shops.active} label={`Active shops of ${d.shops.total}`} note={d.shops.suspended > 0 ? `${d.shops.suspended} paused` : undefined} href="/ops/shops" testid="tile-shops" />
      </div>

      <div className="od-cols">
        <Attention items={d.attention as Json[]} now={now} total={open} />
        <div>
          <div className="card od-card" data-testid="dash-queue">
            <h2>Waiting work by type</h2>
            {queue.length === 0 ? (
              <Empty>The queue is empty.</Empty>
            ) : (
              <table className="od-rows">
                <tbody>
                  {queue.map((r) => (
                    <tr key={r.type} data-testid={`dash-queue-${r.type}`}>
                      <td>
                        <Link href={`/ops/queue?type=${r.type}`}>{queueLabel(r.type)}</Link>
                        {r.sla_breached > 0 && <span className="od-late">{r.sla_breached} overdue</span>}
                      </td>
                      <td>{r.open}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <FailedPayouts items={failed} reload={q.reload} />
        </div>
      </div>

      <div className="od-four">
        <Counts title="Requests" rows={d.requests as Json[]} k="pipeline_stage" label={requestLabel} testid="dash-requests" />
        <Counts title="Proposals" rows={d.proposals as Json[]} k="status" label={proposalLabel} testid="dash-proposals" />
        <Counts title="Jobs" rows={d.jobs as Json[]} k="status" label={jobLabel} testid="dash-jobs" />
        <div className="card od-card" data-testid="dash-payments">
          <h3>Money</h3>
          <table className="od-rows">
            <tbody>
              <tr data-testid="dash-money-held">
                <td>On hold on customer cards ({m.holds})</td>
                <td>
                  <Money cents={m.held_cents} />
                </td>
              </tr>
              <tr data-testid="dash-money-captured">
                <td>Charged to customers</td>
                <td>
                  <Money cents={m.captured_cents} />
                </td>
              </tr>
              <tr data-testid="dash-money-paid-out">
                <td>Paid out to shops</td>
                <td>
                  <Money cents={m.paid_out_cents} />
                </td>
              </tr>
              <tr data-testid="dash-money-refunded">
                <td>Refunded</td>
                <td>
                  <Money cents={m.refunded_cents} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="card od-card" data-testid="dash-recent-jobs">
        <h2>Latest jobs</h2>
        <p className="muted">The eight jobs that changed most recently.</p>
        {(d.recent_jobs as Json[]).length === 0 ? (
          <Empty>No jobs have been booked yet.</Empty>
        ) : (
          <div className="od-table-wrap">
            <table className="od-jobs">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Shop</th>
                  <th>Customer</th>
                  <th>Trade</th>
                  <th>ZIP</th>
                  <th>Appointment</th>
                  <th>Price</th>
                  <th>Last change</th>
                </tr>
              </thead>
              <tbody>
                {(d.recent_jobs as Json[]).map((j) => (
                  <tr key={j.job_id} data-testid={`recent-job-${j.job_id}`} data-status={j.status}>
                    <td className="od-wrap">
                      {jobLabel(j.status)}
                      {j.payment_hold_reason ? ` · payment held` : ''}
                    </td>
                    <td className="od-wrap">{j.shop_name}</td>
                    <td>{j.customer_name}</td>
                    <td>{j.category ?? '—'}</td>
                    <td>{j.service_zip ?? '—'}</td>
                    <td>
                      <DateTime value={j.appointment_start} />
                    </td>
                    <td>
                      <Money cents={j.customer_price_cents} />
                    </td>
                    <td>
                      <DateTime value={j.updated_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Operations dashboard" wide>
      <Body />
    </Shell>
  );
}
