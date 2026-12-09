'use client';

import { useState } from 'react';
import { CATEGORIES } from '@fixerity/domain';
import { DateTime, Empty, ErrorBox, Loading, Shell } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi } from '@/lib/hooks';

function Body() {
  const [zip, setZip] = useState('');
  const [category, setCategory] = useState('');
  const q = useApi(() => api.opsSupplyGaps({ zip: zip.trim() || undefined, category: category || undefined }), [zip, category], { pollMs: 10000 });
  return (
    <>
      <p className="muted">Each row is a request for which no shop passed the matching filters. “Removed by” shows how many shops each filter eliminated, in evaluation order.</p>
      <div className="row">
        <div>
          <label>ZIP</label>
          <input type="text" style={{ width: 120 }} value={zip} onChange={(e) => setZip(e.target.value)} data-testid="gaps-filter-zip" />
        </div>
        <div>
          <label>Trade</label>
          <select value={category} onChange={(e) => setCategory(e.target.value)} data-testid="gaps-filter-category">
            <option value="">All</option>
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
      </div>
      {q.loading && !q.data && <Loading />}
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && (
        <>
          <div className="card">
            <h2>By ZIP and trade</h2>
            {q.data.summary.length === 0 ? (
              <Empty>No gaps recorded.</Empty>
            ) : (
              <table data-testid="gaps-summary">
                <tbody>
                  {q.data.summary.map((s) => (
                    <tr key={`${s.zip}-${s.category}`}>
                      <td>{s.zip}</td>
                      <td>{s.category}</td>
                      <td>{s.gaps} gap(s)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="card">
            <h2>Events</h2>
            {q.data.items.length === 0 ? (
              <Empty>No no-match events for this filter.</Empty>
            ) : (
              <table data-testid="gaps-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>ZIP</th>
                    <th>Job</th>
                    <th>Urgency</th>
                    <th>Decisive filter</th>
                    <th>Removed by</th>
                    <th>Already attempted</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.items.map((g) => {
                    const ca = g.constraint_analysis ?? {};
                    return (
                      <tr key={g.gap_id} data-testid={`gap-row-${g.gap_id}`}>
                        <td>
                          <DateTime value={g.created_at} />
                        </td>
                        <td>{g.zip}</td>
                        <td>
                          {g.category} / {g.sub_type}
                        </td>
                        <td>{g.urgency_tier}</td>
                        <td>{ca.decisiveFilter ?? '—'}</td>
                        <td>
                          {Object.entries((ca.eliminatedBy ?? {}) as Record<string, number>)
                            .filter(([, n]) => n > 0)
                            .map(([f, n]) => `${f}: ${n}`)
                            .join(' · ') || '—'}
                        </td>
                        <td>{ca.alreadyAttempted ?? 0}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Supply gaps">
      <Body />
    </Shell>
  );
}
