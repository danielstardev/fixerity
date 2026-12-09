'use client';

import { JobTable } from '@/components/shared';
import { ErrorBox, Loading, Shell } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi } from '@/lib/hooks';

function Body() {
  const q = useApi(() => api.listJobs(), [], { pollMs: 5000 });
  if (q.loading && !q.data) return <Loading />;
  return (
    <>
      <ErrorBox error={q.error} retry={q.reload} />
      {q.data && <JobTable jobs={q.data.items} base="/customer/jobs" amountLabel="Contract price" />}
    </>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Your jobs">
      <Body />
    </Shell>
  );
}
