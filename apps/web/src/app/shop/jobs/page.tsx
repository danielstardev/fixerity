'use client';

import { JobTable } from '@/components/shared';
import { ErrorBox, Loading, Shell } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi } from '@/lib/hooks';

function Body() {
  const q = useApi(() => api.shopJobs(), [], { pollMs: 5000 });
  if (q.loading && !q.data) return <Loading />;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && <JobTable jobs={q.data.items} base="/shop/jobs" amountLabel="Your net" />}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Jobs">
      <Body />
    </Shell>
  );
}
