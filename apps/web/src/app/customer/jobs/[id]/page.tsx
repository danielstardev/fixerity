'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { JobFacts } from '@/components/shared';
import { ErrorBox, Loading, Shell } from '@/components/ui';
import { api, uploadFile } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

const REASONS = ['QUALITY', 'INCOMPLETE', 'OVERCHARGE', 'DAMAGE', 'NOT_AS_AGREED', 'OTHER'];

function Body() {
  const { id } = useParams<{ id: string }>();
  const q = useApi(() => api.getJob(id), [id], { pollMs: 3000 });
  const act = useAction();
  const [rating, setRating] = useState(0);
  const [text, setText] = useState('');
  const [reason, setReason] = useState('QUALITY');
  const [description, setDescription] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const job = q.data;
  if (q.loading && !job) return <Loading what="Loading the job" />;
  if (!job) return <ErrorBox error={q.error} retry={q.reload} />;

  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      {job.status === 'NO_SHOW' && (
        <div className="warn" data-testid="no-show-box">
          The shop did not arrive. The card hold was released and you were not charged.{' '}
          <Link href={`/customer/requests/${job.jsr_id}`}>Go to your request</Link> to ask for another shop.
        </div>
      )}
      {job.customer_rating !== null && (
        <div className="notice" data-testid="your-rating">
          Your rating: {job.customer_rating} of 5{job.customer_rating_text ? ` — “${job.customer_rating_text}”` : ''}
        </div>
      )}
      {job.auto_rated && job.customer_rating === null && <div className="notice">The 24-hour rating window passed without a rating. No review was recorded on your behalf.</div>}

      {job.can.rate && (
        <form
          className="card"
          data-testid="rate-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act.run(() => api.rateJob(id, rating, text.trim() || undefined)).then(q.reload);
          }}
        >
          <h2>Rate this job</h2>
          <p className="muted">You can rate within 24 hours of completion.</p>
          <div className="row">
            {[1, 2, 3, 4, 5].map((n) => (
              <label key={n} className="inline">
                <input type="radio" name="rating" checked={rating === n} onChange={() => setRating(n)} data-testid={`rate-${n}`} /> {n}
              </label>
            ))}
          </div>
          <label>Comment (optional, up to 500 characters)</label>
          <textarea maxLength={500} value={text} onChange={(e) => setText(e.target.value)} data-testid="rate-text" />
          <p>
            <button type="submit" disabled={act.busy || rating === 0} data-testid="rate-submit">
              Submit rating
            </button>
          </p>
        </form>
      )}

      {job.can.dispute && (
        <form
          className="card"
          data-testid="dispute-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act
              .run(async () => {
                const ids: string[] = [];
                for (const f of files.slice(0, 5)) ids.push(await uploadFile(f, 'DISPUTE_EVIDENCE'));
                await api.disputeJob(id, { reason_code: reason, description, ...(ids.length ? { evidence_object_ids: ids } : {}) });
              })
              .then(q.reload);
          }}
        >
          <h2>Something wrong? Open a dispute</h2>
          <p className="muted">Possible within 72 hours of completion. While a dispute is open, nothing is charged and the shop is not paid.</p>
          <label>Reason</label>
          <select value={reason} onChange={(e) => setReason(e.target.value)} data-testid="dispute-reason">
            {REASONS.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
          <label>What happened? (at least 10 characters)</label>
          <textarea required minLength={10} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} data-testid="dispute-description" />
          <label>Evidence (optional, up to 5 files)</label>
          <input type="file" multiple accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} data-testid="dispute-files" />
          <p>
            <button type="submit" className="danger" disabled={act.busy} data-testid="dispute-submit">
              Open dispute
            </button>
          </p>
        </form>
      )}
      <ErrorBox error={act.error} />

      <JobFacts job={job} role="customer" />
    </>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Job">
      <Body />
    </Shell>
  );
}
