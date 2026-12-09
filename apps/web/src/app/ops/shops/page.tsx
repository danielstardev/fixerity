'use client';

import Link from 'next/link';
import { Empty, ErrorBox, Loading, Shell, StatusBadge } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi } from '@/lib/hooks';

function Body() {
  const q = useApi(() => api.opsShops(), [], { pollMs: 8000 });
  if (q.loading && !q.data) return <Loading />;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && q.data.items.length === 0 && <Empty>No shops registered.</Empty>}
      {q.data && q.data.items.length > 0 && (
        <table data-testid="ops-shops-table">
          <thead>
            <tr>
              <th>Shop</th>
              <th>State</th>
              <th>Trades</th>
              <th>Score</th>
              <th>Jobs</th>
              <th>Documents</th>
              <th>Payout</th>
              <th>Pause flags</th>
            </tr>
          </thead>
          <tbody>
            {q.data.items.map((s) => (
              <tr key={s.shop_id} data-testid={`ops-shop-row-${s.shop_id}`}>
                <td>
                  <Link href={`/ops/shops/${s.shop_id}`} data-testid="ops-shop-link">
                    {s.business_name}
                  </Link>
                </td>
                <td>
                  <StatusBadge status={!s.configured ? 'NOT CONFIGURED' : s.active ? 'ACTIVE' : 'INACTIVE'} />
                </td>
                <td>{(s.service_categories ?? []).join(', ') || '—'}</td>
                <td>{s.performance_score ?? '—'}</td>
                <td>{s.jobs_completed ?? '—'}</td>
                <td>{s.documents_verified ? 'Verified' : 'Not verified'}</td>
                <td>{s.payout_account_verified ? 'Verified' : 'Not verified'}</td>
                <td>{(s.suspension_flags ?? []).join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Shops">
      <Body />
    </Shell>
  );
}
