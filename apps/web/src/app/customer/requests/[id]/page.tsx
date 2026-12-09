'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge, toCents } from '@/components/ui';
import { api, type IntentDetail, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

function EditForm({ jsr, onDone }: { jsr: IntentDetail; onDone: () => void }) {
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [clearWindow, setClearWindow] = useState(false);
  const [budget, setBudget] = useState('');
  const [clearBudget, setClearBudget] = useState(false);
  const [urgency, setUrgency] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const body: Json = { expected_version: jsr.version };
    if (clearWindow) body.availability_window = null;
    else if (start || end) {
      if (!start || !end) return setLocalError('Enter both ends of the time window.');
      body.availability_window = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    }
    if (clearBudget) body.budget_ceiling_cents = null;
    else if (budget) {
      const c = toCents(budget);
      if (c === null || c <= 0) return setLocalError('Budget must be a dollar amount.');
      body.budget_ceiling_cents = c;
    }
    if (urgency) body.urgency_tier = urgency;
    if (Object.keys(body).length === 1) return setLocalError('Change at least one thing.');
    void act.run(async () => {
      await api.editIntent(jsr.jsr_id, body);
      onDone();
    });
  };
  return (
    <form className="card" onSubmit={submit} data-testid="edit-form">
      <h2>Change time, budget or urgency</h2>
      <p className="muted">Saving creates a new version of your request, withdraws any open proposal and runs matching again.</p>
      <div className="grid">
        <div>
          <label>New earliest time</label>
          <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} disabled={clearWindow} data-testid="edit-window-start" />
        </div>
        <div>
          <label>New latest time</label>
          <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} disabled={clearWindow} data-testid="edit-window-end" />
        </div>
        <div>
          <label>New budget ceiling ($)</label>
          <input type="text" value={budget} onChange={(e) => setBudget(e.target.value)} disabled={clearBudget} data-testid="edit-budget" />
        </div>
        <div>
          <label>Urgency</label>
          <select value={urgency} onChange={(e) => setUrgency(e.target.value)} data-testid="edit-urgency">
            <option value="">Keep ({jsr.classification.urgency_tier})</option>
            <option value="T1">Within 24 hours</option>
            <option value="T2">In 24–48 hours</option>
            <option value="T3">In 48–72 hours</option>
          </select>
        </div>
      </div>
      <label className="inline">
        <input type="checkbox" checked={clearWindow} onChange={(e) => setClearWindow(e.target.checked)} data-testid="edit-clear-window" /> Remove my time window (any time)
      </label>
      <label className="inline">
        <input type="checkbox" checked={clearBudget} onChange={(e) => setClearBudget(e.target.checked)} data-testid="edit-clear-budget" /> Remove my budget ceiling
      </label>
      {localError && <div className="error">{localError}</div>}
      <ErrorBox error={act.error} />
      <p>
        <button type="submit" disabled={act.busy} data-testid="edit-submit">
          Save and match again
        </button>
      </p>
    </form>
  );
}

function Body() {
  const { id } = useParams<{ id: string }>();
  const q = useApi(() => api.getIntent(id), [id], { pollMs: 3000 });
  const act = useAction();
  const [showEdit, setShowEdit] = useState(false);
  const j = q.data;
  if (q.loading && !j) return <Loading what="Loading your request" />;
  if (!j) return <ErrorBox error={q.error} retry={q.reload} />;
  const c = j.classification;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="card">
        <p>
          Stage: <StatusBadge status={j.pipeline.stage} testid="jsr-stage" /> <span data-testid="jsr-status" className="muted">request status {j.status}</span>
        </p>
        <p data-testid="jsr-message">{j.pipeline.message}</p>
        {(j.match_preferences.min_performance_score !== undefined || j.match_preferences.min_jobs_completed !== undefined) && (
          <p data-testid="jsr-preferences">
            Your agent only considers pros
            {j.match_preferences.min_performance_score !== undefined && <> rated at least {j.match_preferences.min_performance_score / 2} out of 5</>}
            {j.match_preferences.min_performance_score !== undefined && j.match_preferences.min_jobs_completed !== undefined && ' and'}
            {j.match_preferences.min_jobs_completed !== undefined && <> with at least {j.match_preferences.min_jobs_completed} completed jobs</>}.
          </p>
        )}
        <p className="muted">
          Server time <DateTime value={j.server_time} /> · version {j.version}
        </p>
        {j.safety_notice && (
          <div className="warn" data-testid="safety-notice">
            {j.safety_notice}
          </div>
        )}
        <div className="row">
          {j.current_proposal_id && (
            <Link href={`/customer/proposals/${j.current_proposal_id}`} data-testid="proposal-link">
              Open the current proposal
            </Link>
          )}
          {j.job && (
            <Link href={`/customer/jobs/${j.job.job_id}`} data-testid="job-link">
              Open the job ({j.job.status})
            </Link>
          )}
          {j.can_retry && (
            <button disabled={act.busy} onClick={() => void act.run(() => api.retryIntent(id)).then(q.reload)} data-testid="request-retry">
              Try matching again
            </button>
          )}
          {j.can_edit && (
            <button className="secondary" onClick={() => setShowEdit((s) => !s)} data-testid="request-edit-toggle">
              {showEdit ? 'Close edit form' : 'Change time / budget / urgency'}
            </button>
          )}
          {j.can_edit && (j.match_preferences.min_performance_score !== undefined || j.match_preferences.min_jobs_completed !== undefined) && (
            <button className="secondary" disabled={act.busy} onClick={() => void act.run(() => api.editIntent(id, { match_preferences: {}, expected_version: j.version })).then(q.reload)} data-testid="request-drop-preferences">
              Drop my rating and experience requirements
            </button>
          )}
          {j.can_cancel && (
            <button
              className="danger"
              disabled={act.busy}
              onClick={() => {
                if (window.confirm('Cancel this request?')) void act.run(() => api.cancelIntent(id)).then(q.reload);
              }}
              data-testid="request-cancel"
            >
              Cancel request
            </button>
          )}
        </div>
        <ErrorBox error={act.error} />
      </div>

      {j.clarification && (
        <div className="card" data-testid="clarification">
          <h2>
            One quick question ({j.clarification.round} of at most {j.clarification.max_rounds})
          </h2>
          <p data-testid="clarify-question">{j.clarification.text}</p>
          <div className="row">
            {j.clarification.options.map((o) => (
              <button key={o.id} disabled={act.busy} onClick={() => void act.run(() => api.answerClarification(id, j.clarification!.question_id, o.id)).then(q.reload)} data-testid={`clarify-option-${o.id}`}>
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {j.matching?.no_match && (
        <div className="warn" data-testid="no-match">
          No eligible shop was found (matching run {j.matching.attempt_no}).{' '}
          {j.matching.relaxable_options.length > 0 ? (
            <>
              You can relax:{' '}
              {j.matching.relaxable_options.map((o) => (
                <span key={o} className="badge" data-testid={`relax-${o}`}>
                  {o === 'BUDGET' ? 'budget' : o === 'PREFERENCES' ? 'rating and experience requirements' : 'time window / urgency'}
                </span>
              ))}{' '}
              using the change form, then matching runs again.
            </>
          ) : (
            'There is nothing you can relax on your side for this request right now.'
          )}
        </div>
      )}

      {showEdit && j.can_edit && (
        <EditForm
          jsr={j}
          onDone={() => {
            setShowEdit(false);
            q.reload();
          }}
        />
      )}

      <div className="card">
        <h2>How we understood your request</h2>
        <KV
          rows={[
            ['Description', c.scope_narrative],
            ['Category', c.category ?? 'Not determined yet'],
            ['Job type', c.sub_type_label ?? c.sub_type ?? 'Not determined yet'],
            ['Urgency', `${c.urgency_tier} (${c.urgency_source})`],
            ['Complexity', c.complexity ?? '—'],
            ['Typical job value (estimate)', <Money key="v" cents={c.estimated_value_cents} />],
            ['Classifier confidence', `${c.confidence} (${c.classifier_source})`],
            ['Address', `${j.location.address ?? '(removed)'} — ZIP ${j.location.zip}`],
            ['Your time window', j.availability_window ? <span key="w"><DateTime value={j.availability_window.start} /> – <DateTime value={j.availability_window.end} /></span> : 'Any time'],
            ['Budget ceiling', j.budget_ceiling_cents === null ? 'None' : <Money key="b" cents={j.budget_ceiling_cents} />],
            ['Attachments', String(j.media_count)],
          ]}
        />
        {j.scope_exceeds_ceiling && <div className="warn">This kind of job is usually above the $2,500 platform limit for this MVP.</div>}
      </div>

      <div className="card">
        <h2>Top three shops</h2>
        {!j.matching ? (
          <Empty>Matching has not produced a result yet.</Empty>
        ) : (
          <>
            <p className="muted">
              Matching run {j.matching.attempt_no} at <DateTime value={j.matching.ran_at} /> · {j.matching.eligible_shops} eligible shop(s). Prices here are before any reviewed pricing adjustment and
              before the platform fee; the proposal shows the final terms.
            </p>
            <table data-testid="candidates-table">
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Shop</th>
                  <th>Score</th>
                  <th>Base price</th>
                  <th>Distance</th>
                  <th>Earliest slot</th>
                  <th>Proposal</th>
                </tr>
              </thead>
              <tbody>
                {j.matching.candidates.map((x) =>
                  x.available ? (
                    <tr key={x.rank} data-testid={`candidate-row-${x.rank}`} data-available="true">
                      <td>{x.rank}</td>
                      <td>{x.business_name}</td>
                      <td title={`price ${x.price_score} · performance ${x.performance_score} · availability ${x.availability_score} · distance ${x.distance_score}`}>{x.composite_score}</td>
                      <td>
                        <Money cents={x.raw_price_cents} />
                      </td>
                      <td>{((x.distance_m ?? 0) / 1000).toFixed(1)} km</td>
                      <td>
                        <DateTime value={x.slot_start} />
                      </td>
                      <td>{x.proposal_status ?? 'Not offered yet'}</td>
                    </tr>
                  ) : (
                    <tr key={x.rank} data-testid={`candidate-row-${x.rank}`} data-available="false">
                      <td>{x.rank}</td>
                      <td colSpan={6} className="muted">
                        Unavailable — fewer than three shops were eligible
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="card">
        <h2>Proposal history</h2>
        {j.proposals.length === 0 ? (
          <Empty>No proposals yet.</Empty>
        ) : (
          <table data-testid="proposal-history">
            <thead>
              <tr>
                <th>Created</th>
                <th>Status</th>
                <th>Reason</th>
                <th>Price</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {j.proposals.map((p) => (
                <tr key={p.proposal_id}>
                  <td>
                    <DateTime value={p.created_at} />
                  </td>
                  <td>
                    <StatusBadge status={p.status} />
                  </td>
                  <td>{p.status_reason ?? '—'}</td>
                  <td>
                    <Money cents={p.customer_price_cents} />
                  </td>
                  <td>
                    <Link href={`/customer/proposals/${p.proposal_id}`}>View</Link>
                  </td>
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
    <Shell role="customer" title="Your request">
      <Body />
    </Shell>
  );
}
