'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CATEGORIES, SUB_TYPES } from '@fixerity/domain';
import { DateTime, Empty, ErrorBox, KV, Loading, Shell, StatusBadge } from '@/components/ui';
import { api, type OpsQueueItem } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

const TYPES = ['JSR_NEEDS_REVIEW', 'PRICING_APPROVAL', 'NO_MATCH', 'MATCHING_FAILED', 'INVOICE_CEILING_BREACH', 'DISPUTE', 'NO_SHOW', 'SCOPE_CREEP', 'SHOP_ACTIVATION', 'PERFORMANCE_REVIEW', 'PAYMENT_ISSUE'];

function Classify({ item, done }: { item: OpsQueueItem; done: () => void }) {
  const q = useApi(() => api.opsIntent(item.subject_id), [item.subject_id]);
  const [category, setCategory] = useState<string>(item.payload.suggested_category ?? 'Plumbing');
  const [subType, setSubType] = useState('');
  const [notes, setNotes] = useState('');
  const act = useAction();
  const subs = SUB_TYPES.filter((s) => s.category === category);
  return (
    <div data-testid={`classify-${item.item_id}`}>
      {q.loading && !q.data && <Loading />}
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && (
        <KV
          rows={[
            ['Customer text (personal details removed)', <span key="t" data-testid="classify-text">{q.data.normalized_text ?? q.data.classification.scope_narrative}</span>],
            ['Classifier suggestion', `${q.data.classification.category ?? '—'} / ${q.data.classification.sub_type ?? '—'} at confidence ${q.data.classification.confidence} (${q.data.classification.classifier_source})`],
            ['Clarification answers', (q.data.clarification_rounds as { question_text: string; answer_label: string | null }[]).map((r) => `${r.question_text} → ${r.answer_label ?? '(unanswered)'}`).join(' | ') || 'None'],
          ]}
        />
      )}
      <div className="grid">
        <div>
          <label>Trade</label>
          <select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setSubType('');
            }}
            data-testid="classify-category"
          >
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <label>Job type</label>
          <select value={subType} onChange={(e) => setSubType(e.target.value)} data-testid="classify-subtype">
            <option value="">Choose…</option>
            {subs.map((s) => (
              <option key={s.subType} value={s.subType}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label>Notes</label>
          <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="classify-notes" />
        </div>
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <button disabled={act.busy || !subType} onClick={() => void act.run(() => api.opsClassifyIntent(item.subject_id, { category, sub_type: subType, ...(notes.trim() ? { notes: notes.trim() } : {}) })).then(done)} data-testid="classify-submit">
          Classify and release to matching
        </button>
        <button className="danger" disabled={act.busy || notes.trim().length < 3} onClick={() => void act.run(() => api.opsRejectIntent(item.subject_id, notes.trim())).then(done)} data-testid="classify-reject">
          Reject (notes required)
        </button>
      </div>
      <ErrorBox error={act.error} />
    </div>
  );
}

function ApproveInvoice({ item, done }: { item: OpsQueueItem; done: () => void }) {
  const [notes, setNotes] = useState('');
  const act = useAction();
  return (
    <div data-testid={`invoice-breach-${item.item_id}`}>
      <p>
        Invoice total ${(Number(item.payload.total_cents) / 100).toFixed(2)} is above the contract ceiling ${(Number(item.payload.ceiling_cents) / 100).toFixed(2)}. Approving caps the charge at the ceiling;
        going above it would need a new customer authorization.{' '}
        {item.payload.job_id && <span className="muted">Job {item.payload.job_id}</span>}
      </p>
      <div className="row">
        <input type="text" style={{ maxWidth: 380 }} placeholder="Notes (required)" value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="invoice-breach-notes" />
        <button disabled={act.busy || notes.trim().length < 3} onClick={() => void act.run(() => api.opsResolveInvoice(item.subject_id, notes.trim())).then(done)} data-testid="invoice-approve-at-ceiling">
          Approve at the ceiling
        </button>
      </div>
      <ErrorBox error={act.error} />
    </div>
  );
}

function Generic({ item, done }: { item: OpsQueueItem; done: () => void }) {
  const [action, setAction] = useState('REVIEWED');
  const [notes, setNotes] = useState('');
  const act = useAction();
  return (
    <div className="row" data-testid={`generic-resolve-${item.item_id}`}>
      <input type="text" style={{ maxWidth: 180 }} value={action} onChange={(e) => setAction(e.target.value)} data-testid="resolve-action" />
      <input type="text" style={{ maxWidth: 380 }} placeholder="Notes (required)" value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="resolve-notes" />
      <button disabled={act.busy || notes.trim().length < 3 || action.trim().length < 2} onClick={() => void act.run(() => api.opsResolveItem(item.item_id, action.trim(), notes.trim())).then(done)} data-testid="resolve-submit">
        Resolve
      </button>
      <ErrorBox error={act.error} />
    </div>
  );
}

function Item({ item, done }: { item: OpsQueueItem; done: () => void }) {
  let body: React.ReactNode;
  if (item.status !== 'OPEN') body = <p className="muted">Resolved: {item.resolution_action} {item.resolution_notes ? `— ${item.resolution_notes}` : ''}</p>;
  else if (item.type === 'JSR_NEEDS_REVIEW') body = <Classify item={item} done={done} />;
  else if (item.type === 'INVOICE_CEILING_BREACH') body = <ApproveInvoice item={item} done={done} />;
  else if (item.type === 'PRICING_APPROVAL')
    body = (
      <Link href="/ops/pricing" data-testid={`queue-link-${item.item_id}`}>
        Decide pricing
      </Link>
    );
  else if (item.type === 'DISPUTE')
    body = (
      <Link href={`/ops/disputes/${item.subject_id}`} data-testid={`queue-link-${item.item_id}`}>
        Open the dispute
      </Link>
    );
  else if (item.type === 'SHOP_ACTIVATION')
    body = (
      <Link href={`/ops/shops/${item.subject_id}`} data-testid={`queue-link-${item.item_id}`}>
        Review the shop
      </Link>
    );
  else
    body = (
      <>
        {item.subject_type === 'shop' && (
          <p>
            <Link href={`/ops/shops/${item.subject_id}`}>Open the shop</Link>
          </p>
        )}
        {item.type === 'NO_MATCH' && (
          <p>
            <Link href="/ops/supply-gaps">See supply gaps</Link>
          </p>
        )}
        <Generic item={item} done={done} />
      </>
    );
  return (
    <div className="card" data-testid={`queue-item-${item.item_id}`} data-type={item.type}>
      <p>
        <StatusBadge status={item.type} /> priority {item.priority} · created <DateTime value={item.created_at} />
        {item.sla_due_at && (
          <>
            {' '}
            · SLA due <DateTime value={item.sla_due_at} />{' '}
            <span className="badge" data-testid="queue-sla">
              {item.sla_breached ? 'SLA passed' : `${Math.max(0, Math.round((item.sla_seconds_remaining ?? 0) / 60))} min left (server clock)`}
            </span>
          </>
        )}
      </p>
      <p className="muted">
        {item.subject_type} {item.subject_id}
      </p>
      {Object.keys(item.payload).length > 0 && <pre>{JSON.stringify(item.payload, null, 2)}</pre>}
      {body}
    </div>
  );
}

function Body() {
  const [type, setType] = useState('');
  // the dashboard links here with ?type=…
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('type');
    if (t && TYPES.includes(t)) setType(t);
  }, []);
  const [status, setStatus] = useState<'OPEN' | 'RESOLVED'>('OPEN');
  const q = useApi(() => api.opsQueue(type || undefined, status), [type, status], { pollMs: 4000 });
  return (
    <>
      <div className="row">
        <div>
          <label>Type</label>
          <select value={type} onChange={(e) => setType(e.target.value)} data-testid="queue-filter-type">
            <option value="">All types</option>
            {TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </div>
        <div>
          <label>Status</label>
          <select value={status} onChange={(e) => setStatus(e.target.value as 'OPEN' | 'RESOLVED')} data-testid="queue-filter-status">
            <option>OPEN</option>
            <option>RESOLVED</option>
          </select>
        </div>
        {q.data && (
          <span className="muted" data-testid="queue-count">
            {q.data.total} item(s) · server time <DateTime value={q.data.server_time} />
          </span>
        )}
      </div>
      {q.loading && !q.data && <Loading />}
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && q.data.items.length === 0 && <Empty>The queue is empty for this filter.</Empty>}
      {q.data?.items.map((i) => <Item key={i.item_id} item={i} done={q.reload} />)}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Operations queue">
      <Body />
    </Shell>
  );
}
