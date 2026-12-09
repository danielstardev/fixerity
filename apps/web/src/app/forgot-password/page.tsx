'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { AuthField, AuthPassword, AuthShell } from '@/components/auth';
import { DateTime, ErrorBox } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction } from '@/lib/hooks';

function Inner() {
  const token = useSearchParams().get('token');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [show, setShow] = useState(false);
  const [mail, setMail] = useState<{ subject: string; body: string; created_at: string }[] | null>(null);
  const act = useAction();
  const mailAct = useAction();

  if (token) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () => {
            await api.resetPassword(token, password);
            setDone(true);
          });
        }}
      >
        {done ? (
          <p data-testid="reset-done">
            Your password was changed. <Link href="/login">Sign in</Link>
          </p>
        ) : (
          <>
            <AuthPassword label="New password (at least 10 characters)" show={show} onToggle={() => setShow(!show)} required minLength={10} placeholder="Create a new password" value={password} onChange={(e) => setPassword(e.target.value)} data-testid="reset-password" autoComplete="new-password" />
            <ErrorBox error={act.error} />
            <button type="submit" className="auth-submit" disabled={act.busy} data-testid="reset-submit">
              Set new password
            </button>
          </>
        )}
      </form>
    );
  }

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () => setMessage((await api.forgotPassword(email)).message));
        }}
      >
        <AuthField label="Account email" icon="email" type="email" required placeholder="Enter your email" value={email} onChange={(e) => setEmail(e.target.value)} data-testid="forgot-email" autoComplete="username" />
        <ErrorBox error={act.error} />
        <button type="submit" className="auth-submit" disabled={act.busy} data-testid="forgot-submit">
          Send reset link
        </button>
        {message && (
          <p className="notice" data-testid="forgot-message">
            {message}
          </p>
        )}
      </form>
      <div className="card">
        <h2>Local development mailbox</h2>
        <p className="muted">In this demo, mail is not sent. Reset links land in a local mailbox you can read here.</p>
        <button className="secondary" disabled={!email || mailAct.busy} onClick={() => void mailAct.run(async () => setMail((await api.devMailbox(email)).items))} data-testid="mailbox-read">
          Read local mailbox for this email
        </button>
        <ErrorBox error={mailAct.error} />
        {mail && mail.length === 0 && <p className="muted" data-testid="mailbox-empty">No messages.</p>}
        {mail?.map((m, i) => {
          const link = /https?:\/\/\S+/.exec(m.body)?.[0];
          const href = link ? `/forgot-password?token=${encodeURIComponent(new URL(link).searchParams.get('token') ?? '')}` : null;
          return (
            <div key={i} className="notice" data-testid={`mailbox-item-${i}`}>
              <strong>{m.subject}</strong> — <DateTime value={m.created_at} />
              <div>{m.body}</div>
              {href && (
                <a href={href} data-testid={`mailbox-link-${i}`}>
                  Open reset link
                </a>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

export default function ForgotPassword() {
  return (
    <AuthShell
      audience="customer"
      lead="Forgot your"
      accent="Password?"
      intro="No problem. We will send you a link to set a new one."
      points={[
        ['email', 'Enter your account email'],
        ['layers', 'Open the reset link'],
        ['lock', 'Choose a new password'],
      ]}
      title={
        <>
          Reset your <span>password</span>
        </>
      }
      subtitle="For customer, tradesperson and staff accounts."
    >
      <Suspense fallback={<p className="muted">Loading…</p>}>
        <Inner />
      </Suspense>
      <p className="auth-foot">
        Remembered it? <Link href="/login">Log In</Link>
      </p>
    </AuthShell>
  );
}
