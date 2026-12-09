'use client';

import Link from 'next/link';
import { useState } from 'react';
import { AuthField, AuthPassword, AuthShell } from '@/components/auth';
import { ErrorBox } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction, useSession } from '@/lib/hooks';

export default function RegisterShop() {
  const { signIn } = useSession();
  const [f, setF] = useState({ business_name: '', display_name: '', email: '', password: '' });
  const [show, setShow] = useState(false);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      const r = await api.registerShop(f);
      await signIn(r.token);
      window.location.assign('/shop/dashboard');
    });
  };
  return (
    <AuthShell
      audience="tradesperson"
      lead="Join as a"
      accent="Tradesperson"
      intro="Register your shop, tell your AI agent how you work, and it brings you the right jobs."
      points={[
        ['calendar', 'Get and manage jobs'],
        ['robot', 'Train your AI agent'],
        ['growth', 'Grow your revenue'],
        ['payment', 'Get paid securely'],
      ]}
      title={
        <>
          Join <span>Fixerity</span>
        </>
      }
      subtitle="Register your shop."
    >
      <form onSubmit={submit}>
        <AuthField label="Business name" icon="tools" type="text" required minLength={2} maxLength={160} placeholder="Enter your business name" value={f.business_name} onChange={(e) => setF({ ...f, business_name: e.target.value })} data-testid="register-business" autoComplete="organization" />
        <AuthField label="Owner name" icon="user" type="text" required maxLength={100} placeholder="Enter your name" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} data-testid="register-name" autoComplete="name" />
        <AuthField label="Email" icon="email" type="email" required placeholder="Enter your email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} data-testid="register-email" autoComplete="username" />
        <AuthPassword label="Password (at least 10 characters)" show={show} onToggle={() => setShow(!show)} required minLength={10} placeholder="Create a password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} data-testid="register-password" autoComplete="new-password" />
        <ErrorBox error={act.error} />
        <button type="submit" className="auth-submit" disabled={act.busy} data-testid="register-submit">
          {act.busy ? 'Creating…' : 'Register shop'}
        </button>
        <p className="auth-note">Next you tell your agent how you work, in your own words. Fixerity then verifies your documents and payout account and your agent goes live.</p>
      </form>
      <p className="auth-foot">
        Already have a tradesperson account? <Link href="/login?role=shop">Log In</Link>
      </p>
      <p className="auth-foot">
        Looking for a pro instead? <Link href="/register/customer">Join as a Customer</Link>
      </p>
    </AuthShell>
  );
}
