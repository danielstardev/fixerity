'use client';

import Link from 'next/link';
import { useState } from 'react';
import { AuthField, AuthPassword, AuthShell } from '@/components/auth';
import { ErrorBox } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction, useSession } from '@/lib/hooks';

export default function RegisterCustomer() {
  const { signIn } = useSession();
  const [f, setF] = useState({ display_name: '', email: '', password: '' });
  const [show, setShow] = useState(false);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      const r = await api.registerCustomer(f);
      await signIn(r.token);
      window.location.assign('/customer/requests/new');
    });
  };
  return (
    <AuthShell
      audience="customer"
      lead="Join"
      accent="Fixerity"
      intro="Create your account to find, book, and manage trusted home pros."
      points={[
        ['robot', 'Tell your AI agent what you need'],
        ['user', 'It finds the best-matched pros'],
        ['payment', 'Pay securely when the work is done'],
      ]}
      title={
        <>
          Join <span>Fixerity</span>
        </>
      }
      subtitle="Create a customer account."
    >
      <form onSubmit={submit}>
        <AuthField label="Your name" icon="user" type="text" required maxLength={100} placeholder="Enter your name" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} data-testid="register-name" autoComplete="name" />
        <AuthField label="Email" icon="email" type="email" required placeholder="Enter your email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} data-testid="register-email" autoComplete="username" />
        <AuthPassword label="Password (at least 10 characters)" show={show} onToggle={() => setShow(!show)} required minLength={10} placeholder="Create a password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} data-testid="register-password" autoComplete="new-password" />
        <ErrorBox error={act.error} />
        <button type="submit" className="auth-submit" disabled={act.busy} data-testid="register-submit">
          {act.busy ? 'Creating…' : 'Create account'}
        </button>
        <p className="auth-note">Use fictional details only. This is a demo environment.</p>
      </form>
      <p className="auth-foot">
        Already have an account? <Link href="/login">Log In</Link>
      </p>
      <p className="auth-foot">
        Are you a tradesperson? <Link href="/register/shop">Join as a Tradesperson</Link>
      </p>
    </AuthShell>
  );
}
