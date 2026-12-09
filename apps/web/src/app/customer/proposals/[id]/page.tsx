'use client';

import { useParams } from 'next/navigation';
import { ProposalReview } from '@/components/proposal-review';
import { Shell } from '@/components/ui';

function Body() {
  const { id } = useParams<{ id: string }>();
  return <ProposalReview id={id} />;
}

export default function Page() {
  return (
    <Shell role="customer" title="Contract proposal">
      <Body />
    </Shell>
  );
}
