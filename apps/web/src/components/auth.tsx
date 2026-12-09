'use client';

import Image from 'next/image';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './icons';
import { SiteHeader } from './ui';
import '@/app/auth.css';

export type AuthAudience = 'customer' | 'tradesperson';
/** The gold icon set of design/Fixerity_Gold_Auth_Design_Complete_Assets (served from /auth/icons). */
export type AuthIcon = 'calendar' | 'email' | 'growth' | 'hardhat' | 'layers' | 'lock' | 'payment' | 'robot' | 'tools' | 'user';

const A = '/auth';
/* Each audience has two independent pictures: the room, and the person as a cut-out with real transparency. */
const SCENE: Record<AuthAudience, { room: string; person: string; width: number; height: number }> = {
  customer: { room: `${A}/images/customer-house.png`, person: `${A}/images/customer-person.png`, width: 1128, height: 1394 },
  tradesperson: { room: `${A}/images/tradesperson-house.png`, person: `${A}/images/tradesperson-person.png`, width: 1155, height: 1362 },
};

const AuthSvg = ({ name }: { name: AuthIcon }) => <img src={`${A}/icons/${name}.svg`} alt="" />;

/**
 * Frame for sign-in, sign-up and password pages (design/Fixerity_Gold_Auth_Design_Complete_Assets):
 * room photo, portrait, welcome panel and benefit strip on the left, the form card on the right, under
 * the same header as the landing page. All text and controls are live HTML; the pictures are decoration.
 * Only the look lives here: forms, handlers, routes and test ids belong to the pages and are unchanged.
 */
export function AuthShell({
  audience,
  lead,
  accent,
  intro,
  points,
  title,
  subtitle,
  below,
  children,
}: {
  audience: AuthAudience;
  /** Dark first line of the welcome heading. */
  lead: string;
  /** Gold second line of the welcome heading. */
  accent: string;
  intro: string;
  /** The benefit strip: icon and short label. */
  points: [AuthIcon, string][];
  /** Card heading; shown to tests as page-title. */
  title: ReactNode;
  subtitle?: string;
  /** Optional strip under the two columns, still inside the page. */
  below?: ReactNode;
  children: ReactNode;
}) {
  const s = SCENE[audience];
  // Motion only (see auth.css). The page plays its entrance once; after that, changing the role
  // crossfades just the pictures and the role's own text. `settled` turns true once the entrance
  // is over, so a role taken from the address (/login?role=shop) still gets the full entrance.
  const [settled, setSettled] = useState(false);
  const [shown, setShown] = useState(audience);
  const [phase, setPhase] = useState<'enter' | 'swap'>('enter');
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(true), 900);
    return () => window.clearTimeout(t);
  }, []);
  if (shown !== audience) {
    setShown(audience);
    if (settled) setPhase('swap');
  }
  return (
    <div className="auth-page">
      <SiteHeader menu />
      <div className="auth" data-phase={phase}>
        {/* the form comes first in the document (and on small screens); on wide screens it sits on the right */}
        <section className="auth-card">
          <h1 data-testid="page-title">{title}</h1>
          {subtitle && <p className="auth-sub">{subtitle}</p>}
          {children}
        </section>
        <section className="auth-visual" aria-label="Why Fixerity">
          {/* keyed by role: a switch re-creates these blocks, which restarts their short crossfade */}
          <div className="auth-photo" key={`room-${audience}`} aria-hidden="true">
            <Image src={s.room} alt="" fill sizes="(max-width: 1000px) 100vw, 64vw" priority />
          </div>
          <Image className="auth-portrait" key={`person-${audience}`} src={s.person} alt="" width={s.width} height={s.height} sizes="(max-width: 580px) 310px, (max-width: 1000px) 62vw, 42vw" priority />
          <div className="auth-copy" key={`copy-${audience}`}>
            <p className="auth-welcome-title">
              {lead} <span>{accent}</span>
            </p>
            <p className="auth-intro">{intro}</p>
          </div>
          <ul className="auth-benefits" key={`benefits-${audience}`} style={{ '--benefit-count': points.length } as CSSProperties}>
            {points.map(([icon, text]) => (
              <li key={text} className="auth-benefit">
                <AuthSvg name={icon} />
                <span>{text}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
      {below && <div className="auth-below">{below}</div>}
      <img className="auth-wave" src={`${A}/decor/golden-waves.svg`} alt="" aria-hidden="true" />
    </div>
  );
}

/** Label + input with a gold icon inside the field. Extra props go to the input. */
export function AuthField({
  label,
  icon,
  trailing,
  ...input
}: { label: string; icon: AuthIcon; trailing?: ReactNode } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="auth-field">
      <span className="auth-label">{label}</span>
      <span className="auth-input">
        <AuthSvg name={icon} />
        <input {...input} />
        {trailing}
      </span>
    </label>
  );
}

/** Password field with a show/hide control. */
export function AuthPassword({ label, show, onToggle, ...input }: { label: string; show: boolean; onToggle: () => void } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <AuthField
      label={label}
      icon="lock"
      type={show ? 'text' : 'password'}
      trailing={
        <button type="button" className="auth-eye" onClick={onToggle} aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show}>
          <Icon key={show ? 'eye-off' : 'eye'} name={show ? 'eye-off' : 'eye'} size={22} />
        </button>
      }
      {...input}
    />
  );
}

/** The Customer / Tradesperson switch at the top of the card. */
export function AuthTabs({ value, onChange, testidPrefix }: { value: AuthAudience; onChange: (v: AuthAudience) => void; testidPrefix: string }) {
  const tabs: [AuthAudience, AuthIcon, string, string][] = [
    ['customer', 'user', 'Customer', 'customer'],
    ['tradesperson', 'hardhat', 'Tradesperson', 'shop'],
  ];
  return (
    <div className="auth-tabs" role="tablist" aria-label="Account type">
      {tabs.map(([key, icon, label, id]) => (
        <button key={key} type="button" role="tab" aria-selected={value === key} className={`auth-tab${value === key ? ' is-active' : ''}`} onClick={() => onChange(key)} data-testid={`${testidPrefix}-${id}`}>
          <AuthSvg name={icon} />
          {label}
        </button>
      ))}
    </div>
  );
}

/**
 * "or continue with" row from the design. Fixerity accounts use email and password only, so
 * these are shown switched off until provider sign-in exists.
 */
export function AuthProviders() {
  return (
    <>
      <p className="auth-or">
        <span>or continue with</span>
      </p>
      <div className="auth-providers">
        {(['Google', 'Apple', 'Microsoft'] as const).map((p) => (
          <button key={p} type="button" disabled title={`${p} sign-in is not available yet`}>
            <img src={`${A}/icons/${p.toLowerCase()}.svg`} alt="" />
            {p}
          </button>
        ))}
      </div>
      <p className="auth-soon">Coming soon. Use your email and password for now.</p>
    </>
  );
}
