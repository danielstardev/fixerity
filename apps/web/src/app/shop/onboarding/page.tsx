'use client';

import { Shell } from '@/components/ui';
import { VerificationSteps } from '@/components/verification';

export default function Page() {
  return (
    <Shell role="shop" title="Onboarding">
      <VerificationSteps />
    </Shell>
  );
}
