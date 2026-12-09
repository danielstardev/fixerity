'use client';

import { DateTime, KV, Shell } from '@/components/ui';
import { useSession } from '@/lib/hooks';

function Body() {
  const { me, signOut } = useSession();
  if (!me) return null;
  return (
    <div className="card">
      <KV
        rows={[
          ['Name', <span key="n" data-testid="settings-name">{me.identity.display_name}</span>],
          ['Role', me.identity.role],
          ['Customer id', me.identity.customer_id ?? '—'],
          ['Demo mode', me.demo_mode ? 'Yes — fake payments' : 'No'],
          ['Server time', <DateTime key="t" value={me.now} />],
        ]}
      />
      <p className="muted">Your email is stored encrypted and is not shown here. To change your password, sign out and use “Forgot password”.</p>
      <button onClick={signOut} data-testid="settings-signout">
        Sign out
      </button>
    </div>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Settings">
      <Body />
    </Shell>
  );
}
