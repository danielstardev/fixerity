'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { CATEGORIES, SUSPENSION_FLAGS } from '@fixerity/domain';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge } from '@/components/ui';
import { api, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function Body() {
  const { id } = useParams<{ id: string }>();
  const q = useApi(() => api.opsShop(id), [id], { pollMs: 8000 });
  const act = useAction();
  const [flag, setFlag] = useState<string>('OPS_MANUAL');
  const [notes, setNotes] = useState('');
  const d = q.data;
  if (q.loading && !d) return <Loading />;
  if (!d) return <ErrorBox error={q.error} retry={q.reload} />;
  const a = d.agent as Json | null;
  const shop = d.shop as Json;
  const run = (fn: () => Promise<unknown>) => void act.run(fn).then(q.reload);
  const licensed = (a?.service_categories ?? []).filter((c: string) => c === 'Electrical' || c === 'Plumbing') as string[];

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <h2>{shop.business_name}</h2>
        <KV
          rows={[
            ['State', <StatusBadge key="s" status={!a ? 'NOT CONFIGURED' : a.active ? 'ACTIVE' : 'INACTIVE'} testid="ops-shop-state" />],
            ['Pause flags', a?.suspension_flags?.length ? <span key="f" data-testid="ops-shop-flags">{a.suspension_flags.join(', ')}</span> : 'None'],
            ['Documents verified', <span key="d" data-testid="ops-documents-verified">{shop.documents_verified ? 'Yes' : 'No'}</span>],
            ['Payout account', `${a?.payout_account_linked ? 'Linked' : 'Not linked'} · ${shop.payout_account_verified ? 'verified' : 'not verified'}`],
            ['Licenses verified', CATEGORIES.filter((c) => shop.licenses_verified?.[c]).join(', ') || 'None'],
            ['Registered', <DateTime key="c" value={shop.created_at} />],
            ['Jobs by status', (d.job_counts as Json[]).map((c) => `${c.status}: ${c.n}`).join(' · ') || '—'],
          ]}
        />
      </div>

      <div className="card">
        <h2>Verification (Operations only)</h2>
        <div className="row">
          <button className="secondary" disabled={act.busy} onClick={() => run(() => api.opsVerifyShop(id, { documents_verified: !shop.documents_verified }))} data-testid="verify-documents">
            {shop.documents_verified ? 'Mark documents NOT verified' : 'Mark documents verified'}
          </button>
          <button className="secondary" disabled={act.busy} onClick={() => run(() => api.opsVerifyShop(id, { payout_account_verified: !shop.payout_account_verified }))} data-testid="verify-payout">
            {shop.payout_account_verified ? 'Mark payout account NOT verified' : 'Mark payout account verified'}
          </button>
          {licensed.map((c) => (
            <button key={c} className="secondary" disabled={act.busy} onClick={() => run(() => api.opsVerifyShop(id, { licenses_verified: { [c]: !shop.licenses_verified?.[c] } }))} data-testid={`verify-license-${c}`}>
              {shop.licenses_verified?.[c] ? `Mark ${c} license NOT verified` : `Mark ${c} license verified`}
            </button>
          ))}
        </div>
        <h3>Documents</h3>
        {(d.documents as Json[]).length === 0 ? (
          <Empty>No documents submitted.</Empty>
        ) : (
          <table data-testid="ops-documents-table">
            <tbody>
              {(d.documents as Json[]).map((doc) => (
                <tr key={doc.document_id}>
                  <td>{doc.kind}</td>
                  <td>{doc.category ?? '—'}</td>
                  <td>
                    <StatusBadge status={doc.status} />
                  </td>
                  <td>
                    <DateTime value={doc.created_at} />
                  </td>
                  <td>
                    <button className="secondary" disabled={act.busy} onClick={() => run(() => api.opsVerifyShop(id, { document: { document_id: doc.document_id, status: 'VERIFIED' } }))} data-testid={`document-verify-${doc.document_id}`}>
                      Verify
                    </button>{' '}
                    <button className="secondary" disabled={act.busy} onClick={() => run(() => api.opsVerifyShop(id, { document: { document_id: doc.document_id, status: 'REJECTED' } }))} data-testid={`document-reject-${doc.document_id}`}>
                      Reject
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Concierge activation</h2>
        {(d.activation_blockers as string[]).length > 0 ? (
          <>
            <p>The shop cannot be activated yet:</p>
            <ul data-testid="ops-activation-blockers">
              {(d.activation_blockers as string[]).map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted">No blockers.</p>
        )}
        <div className="row">
          {a && !a.active && (
            <button disabled={act.busy} onClick={() => run(() => api.opsActivateShop(id))} data-testid="shop-activate">
              Activate shop
            </button>
          )}
          {a?.active && (
            <button className="danger" disabled={act.busy || notes.trim().length < 3} onClick={() => run(() => api.opsDeactivateShop(id, notes.trim()))} data-testid="shop-deactivate">
              Deactivate (uses the notes below as the reason)
            </button>
          )}
        </div>
      </div>

      {a && (
        <div className="card">
          <h2>Pause flags</h2>
          <div className="row">
            <select style={{ maxWidth: 240 }} value={flag} onChange={(e) => setFlag(e.target.value)} data-testid="flag-code">
              {SUSPENSION_FLAGS.map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
            <input type="text" style={{ maxWidth: 380 }} placeholder="Reason / notes (required)" value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="flag-notes" />
            <button className="danger" disabled={act.busy || notes.trim().length < 3} onClick={() => run(() => api.opsSuspendShop(id, flag, notes.trim()))} data-testid="shop-suspend">
              Add flag (pause)
            </button>
            <button className="secondary" disabled={act.busy || notes.trim().length < 3} onClick={() => run(() => api.opsReinstateShop(id, flag, notes.trim()))} data-testid="shop-reinstate">
              Clear flag
            </button>
          </div>
          <p className="muted">Flags the system manages (insurance, license, payout account, open dispute) come back on their own while their cause remains.</p>
        </div>
      )}
      <ErrorBox error={act.error} />

      {a && (
        <div className="card">
          <h2>Agent rules</h2>
          <KV
            rows={[
              ['Trades', a.service_categories.join(', ')],
              ['Job types', 'accept_all' in a.service_sub_types ? 'All within trades' : JSON.stringify(a.service_sub_types)],
              ['Hourly rate', <Money key="r" cents={a.base_rate_cents_per_hr} />],
              ['Job value range', <span key="v"><Money cents={a.minimum_job_value_cents} /> – <Money cents={a.maximum_job_value_cents} /></span>],
              ['Base / radius', `${a.base_location.lat}, ${a.base_location.lng} · ${a.service_radius_km} km`],
              ['Urgency windows', a.preferred_urgency_tiers.join(', ')],
              ['Auto-accept threshold', a.auto_accept_threshold ?? 'None (manual acknowledgement)'],
              ['License numbers', a.license_numbers ? JSON.stringify(a.license_numbers) : 'None'],
              ['Insurance expiry', a.insurance_expiry ?? 'Not provided'],
              ['Score / jobs / utilization', `${a.performance_score} / ${a.jobs_completed} / ${Math.round(a.current_utilization * 100)}%`],
              ['Timezone', a.availability_calendar.timezone],
            ]}
          />
        </div>
      )}

      <div className="card">
        <h2>Performance history</h2>
        {(d.performance_history as Json[]).length === 0 ? (
          <Empty>No scored jobs.</Empty>
        ) : (
          <table data-testid="ops-performance-history">
            <thead>
              <tr>
                <th>When</th>
                <th>Type</th>
                <th>Before</th>
                <th>Job score</th>
                <th>After</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {(d.performance_history as Json[]).map((h) => (
                <tr key={h.event_id}>
                  <td>
                    <DateTime value={h.created_at} />
                  </td>
                  <td>{h.kind}</td>
                  <td>{h.old_score}</td>
                  <td>{h.job_score}</td>
                  <td>{h.new_score}</td>
                  <td>{h.reason ?? ''}</td>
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
    <Shell role="ops" title="Shop">
      <Body />
    </Shell>
  );
}
