'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AuthField, AuthPassword, AuthProviders, AuthShell, AuthTabs, type AuthIcon } from '@/components/auth';
import { ErrorBox } from '@/components/ui';
import { api, type Role } from '@/lib/api';
import { useAction, useSession } from '@/lib/hooks';

const COPY = {
  customer: {
    lead: 'Welcome back to',
    accent: 'Fixerity',
    intro: 'Manage your bookings, jobs, and AI agent.',
    points: [
      ['calendar', 'Track requests & bookings'],
      ['robot', 'AI-powered recommendations'],
      ['layers', 'Everything in one place'],
    ] as [AuthIcon, string][],
    subtitle: 'Access your account to get started.',
  },
  tradesperson: {
    lead: 'Welcome back,',
    accent: 'Tradesperson',
    intro: 'Manage your jobs, schedule, and AI agent.',
    points: [
      ['calendar', 'Get and manage jobs'],
      ['robot', 'Train your AI agent'],
      ['growth', 'Grow your revenue'],
      ['payment', 'Get paid securely'],
    ] as [AuthIcon, string][],
    subtitle: 'Access your tradesperson account.',
  },
};

export default function Login() {
  const { signIn } = useSession();
  const [role, setRole] = useState<Role>('customer');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const act = useAction();

  // /login?role=shop (or ops) opens on that account type
  useEffect(() => {
    const r = new URLSearchParams(window.location.search).get('role');
    if (r === 'shop' || r === 'ops' || r === 'customer') setRole(r);
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      const r = await api.login(email, password, role);
      const me = await signIn(r.token);
      // Everyone lands on their dashboard; a tradesperson trains the agent right there.
      window.location.assign(`/${me.identity.role}/dashboard`);
    });
  };

  const audience = role === 'shop' ? 'tradesperson' : 'customer';
  const c = COPY[audience];

  return (
    <AuthShell
      audience={audience}
      lead={c.lead}
      accent={c.accent}
      intro={c.intro}
      points={c.points}
      title={
        <>
          Log In to <span>Fixerity</span>
        </>
      }
      subtitle={role === 'ops' ? 'Access the Operations workspace.' : c.subtitle}
    >
      <form onSubmit={submit} data-role={role} data-testid="login-form">
        {role === 'ops' ? (
          <p className="auth-staff" data-testid="login-staff-notice">
            Operations staff sign-in
          </p>
        ) : (
          <AuthTabs value={audience} onChange={(v) => setRole(v === 'tradesperson' ? 'shop' : 'customer')} testidPrefix="login-role" />
        )}
        <AuthField label="Email" icon="email" type="email" required placeholder="Enter your email" value={email} onChange={(e) => setEmail(e.target.value)} data-testid="login-email" autoComplete="username" />
        <AuthPassword
          label="Password"
          show={show}
          onToggle={() => setShow(!show)}
          required
          placeholder="Enter your password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          data-testid="login-password"
          autoComplete="current-password"
        />
        <p className="auth-row-end">
          <Link href="/forgot-password" data-testid="login-forgot">
            Forgot password?
          </Link>
        </p>
        <ErrorBox error={act.error} />
        <button type="submit" className="auth-submit" disabled={act.busy} data-testid="login-submit">
          {act.busy ? 'Logging in…' : 'Log In'}
        </button>
      </form>
      <AuthProviders />
      {role === 'shop' ? (
        <p className="auth-foot">
          Don&apos;t have a tradesperson account? <Link href="/register/shop">Join as a Tradesperson</Link>
        </p>
      ) : (
        <p className="auth-foot">
          Don&apos;t have an account? <Link href="/register/customer">Join Fixerity</Link>
        </p>
      )}
      <p className="auth-foot">
        {role === 'ops' ? (
          <button type="button" className="auth-linkbtn" onClick={() => setRole('customer')} data-testid="login-role-customer">
            Back to customer and tradesperson sign-in
          </button>
        ) : (
          <button type="button" className="auth-linkbtn" onClick={() => setRole('ops')} data-testid="login-role-ops">
            Operations staff sign-in
          </button>
        )}
      </p>
    </AuthShell>
  );
}
