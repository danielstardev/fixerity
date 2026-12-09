'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, type Role } from '@/lib/api';
import { Brand, Icon3D, type Icon3DName } from './icons';
import { useApi, useSession } from '@/lib/hooks';
import { FxIcon, type FxIconName } from './fx-icons';
import '@/app/dash.css';
import '@/app/fx-dashboard.css';

/* Customer and tradesperson pages use the line icons of the two final dashboard kits in their menu. */
const FX_NAV: Record<'customer' | 'shop', Record<string, FxIconName>> = {
  shop: { dashboard: 'home', agent: 'sparkles', onboarding: 'shield', proposals: 'document', jobs: 'briefcase', payments: 'card' },
  customer: { dashboard: 'home', 'new-request': 'microphone', jobs: 'calendar', payments: 'card', settings: 'settings' },
};

/* ---------- formatting ---------- */
export const dollars = (cents: number | null | undefined): string => (cents === null || cents === undefined ? '—' : `$${(cents / 100).toFixed(2)}`);
export function Money({ cents }: { cents: number | null | undefined }) {
  return <span>{dollars(cents)}</span>;
}
export const fmtDate = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export function DateTime({ value }: { value: string | null | undefined }) {
  return <time dateTime={value ?? undefined}>{fmtDate(value)}</time>;
}
export function StatusBadge({ status, testid }: { status: string | null | undefined; testid?: string }) {
  return (
    <span className="badge" data-testid={testid} data-status={status ?? ''}>
      {status ?? '—'}
    </span>
  );
}
/** Dollars typed by a person -> integer cents (never floats in requests). */
export const toCents = (s: string): number | null => {
  const t = s.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [a, b = ''] = t.split('.');
  return Number(a) * 100 + Number(b.padEnd(2, '0'));
};

/* ---------- states ---------- */
export function Loading({ what = 'Loading' }: { what?: string }) {
  return (
    <p className="muted" data-testid="loading">
      {what}…
    </p>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="muted" data-testid="empty">
      {children}
    </p>
  );
}
export function ErrorBox({ error, retry }: { error: Error | null; retry?: () => void }) {
  if (!error) return null;
  const e = error instanceof ApiError ? error : null;
  const details = e?.details;
  return (
    <div className="error" role="alert" data-testid="error-box">
      <strong>{e ? `${e.code}: ` : ''}</strong>
      {error.message}
      {details !== undefined && details !== null && <pre>{JSON.stringify(details, null, 2)}</pre>}
      {e?.requestId && <div className="muted">Request id: {e.requestId}</div>}
      {retry && (
        <div>
          <button className="secondary" onClick={retry} data-testid="retry">
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------- navigation ---------- */
const NAVS: Record<Role, [string, string, string, Icon3DName][]> = {
  customer: [
    ['dashboard', 'Dashboard', '/customer/dashboard', 'home'],
    ['new-request', 'Ask my agent', '/customer/requests/new', 'idea'],
    ['jobs', 'Jobs', '/customer/jobs', 'calendar'],
    ['payments', 'Payments', '/customer/payments', 'credit-card'],
    ['settings', 'Settings', '/customer/settings', 'settings'],
  ],
  shop: [
    ['dashboard', 'Dashboard', '/shop/dashboard', 'home'],
    ['agent', 'My agent', '/shop/agent', 'idea'],
    ['onboarding', 'Verification', '/shop/onboarding', 'checklist'],
    ['proposals', 'Proposals', '/shop/proposals', 'document'],
    ['jobs', 'Jobs', '/shop/jobs', 'calendar'],
    ['payments', 'Payments', '/shop/payments', 'wallet'],
  ],
  ops: [
    ['dashboard', 'Dashboard', '/ops/dashboard', 'home'],
    ['queue', 'Queue', '/ops/queue', 'files'],
    ['pricing', 'Pricing', '/ops/pricing', 'calculator'],
    ['shops', 'Shops', '/ops/shops', 'users'],
    ['supply-gaps', 'Supply gaps', '/ops/supply-gaps', 'target'],
    ['demo', 'Demo tools', '/ops/demo', 'clock'],
  ],
};

export function DemoBanner() {
  const { me } = useSession();
  if (!me?.demo_mode) return null;
  return (
    <div className="banner" data-testid="demo-banner">
      DEMO MODE — fake payments, no real money moves
    </div>
  );
}

export function Nav({ role }: { role: Role }) {
  const path = usePathname();
  const { me, signOut } = useSession();
  return (
    <nav className="nav">
      <Link href="/" className="brand" aria-label="Fixerity home">
        <Brand />
      </Link>
      {NAVS[role].filter(([id]) => id !== 'demo' || me?.demo_mode).map(([id, label, href, icon]) => (
        <Link key={id} href={href} className={path.startsWith(href) ? 'active' : ''} data-testid={`nav-${id}`}>
          <Icon3D name={icon} size={24} />
          {label}
        </Link>
      ))}
      <span className="spacer" />
      <span data-testid="nav-user">
        {me?.identity.display_name} ({role})
      </span>
      <button className="secondary" onClick={signOut} data-testid="signout">
        Sign out
      </button>
    </nav>
  );
}

/**
 * Page frame for signed-in areas: demo banner, role navigation and the UI-side access guard.
 * The API enforces the same rules; this only avoids showing screens the caller cannot use.
 */
const ROLE_LABEL: Record<Role, string> = { customer: 'Customer', shop: 'Tradesperson', ops: 'Operations' };

/**
 * Frame for customers and tradespeople (design/Fixerity_*_Dashboard_Updated_Assets): navy sidebar
 * with the role's own pages, and a top bar with unread activity and the account. Only pages that
 * exist are listed; the design's search box and upgrade promo have nothing behind them yet.
 */
function DashFrame({ role, hero, title, children }: { role: 'customer' | 'shop'; hero?: ReactNode; title: string; children: ReactNode }) {
  // both frames follow the final dashboard kits (design/Fixerity_Tradesperson_Dashboard_Final and
  // design/Fixerity_Customer_Dashboard_Final; styles: fx-dashboard.css)
  const fx = true;
  const path = usePathname();
  const { me, signOut } = useSession();
  const unread = useApi(() => api.notifications(), [], { pollMs: 15000 });
  const name = me?.identity.display_name ?? '';
  const count = unread.data?.unread ?? 0;
  // The bell swings once when the unread count genuinely goes up while the page is open.
  const loaded = unread.data !== null;
  const before = useRef<number | null>(null);
  const [ring, setRing] = useState(0);
  useEffect(() => {
    if (!loaded) return;
    if (before.current !== null && count > before.current) setRing((r) => r + 1);
    before.current = count;
  }, [loaded, count]);
  // Small screens: the menu is a drawer opened from the top bar. It closes on a page change,
  // on Escape and on a tap outside it.
  const [menu, setMenu] = useState(false);
  useEffect(() => setMenu(false), [path]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);
  return (
    <div className={`dash${fx ? ' is-fx' : ''}${hero ? ' is-dashboard' : ''}${menu ? ' is-menu-open' : ''}`}>
      <div className="dash-scrim" onClick={() => setMenu(false)} aria-hidden="true" />
      <aside className="dash-side" id="dash-menu">
        <button type="button" className="dash-side-x" onClick={() => setMenu(false)} aria-label="Close menu" data-testid="menu-close">
          ×
        </button>
        <Link href="/" className="dash-brand" aria-label="Fixerity home">
          <Brand />
        </Link>
        <span className="dash-role">{ROLE_LABEL[role]}</span>
        <nav className="dash-nav" aria-label="Your pages">
          {NAVS[role].map(([id, label, href, icon]) => (
            <Link key={id} href={href} className={path.startsWith(href) ? 'active' : ''} aria-current={path.startsWith(href) ? 'page' : undefined} data-testid={`nav-${id}`}>
              {fx ? <FxIcon name={FX_NAV[role][id] ?? 'layers'} /> : <Icon3D name={icon} size={24} />}
              {label}
            </Link>
          ))}
        </nav>
        <div className="dash-side-foot">
          <span data-testid="nav-user">
            {name} ({role})
          </span>
          <button onClick={signOut} data-testid="signout">
            Sign out
          </button>
        </div>
      </aside>
      <div className="dash-main">
        {/* Common wrapper for the top bar and the hero (corrected-assets README): the tradesperson
            portrait is a sibling of both, so its head can overlap the top bar without being clipped. */}
        <div className="dash-head">
        <div className="dash-top">
          <button type="button" className="dash-burger" onClick={() => setMenu(true)} aria-label="Open menu" aria-expanded={menu} aria-controls="dash-menu" data-testid="menu-open">
            <i />
            <i />
            <i />
          </button>
          <Link href="/" className="dash-top-brand" aria-label="Fixerity home">
            <Brand />
          </Link>
          {fx && <span className="fx-top-title">{title}</span>}
          {/* the demo disclosure, as a note in the bar instead of the strip above the page (never shown in live mode) */}
          {fx && me?.demo_mode && (
            <span className="fx-demo" data-testid="demo-banner">
              <FxIcon name="flask" size={19} />
              <span>
                <strong>Demo mode</strong> — fake payments, no real money moves
              </span>
            </span>
          )}
          <Link href={`/${role}/dashboard#activity`} className="dash-bell" aria-label={`${count} unread updates`} data-testid="top-bell">
            <span key={ring} className={`dash-bell-icon${ring > 0 ? ' is-ringing' : ''}`}>
              {fx ? <FxIcon name="bell" size={28} /> : <Icon3D name="notification" size={28} />}
            </span>
            {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
          </Link>
          <span className="dash-user">
            <span className="dash-avatar" aria-hidden="true">
              {name.trim()[0]?.toUpperCase() ?? '?'}
            </span>
            {name}
          </span>
        </div>
        {hero}
        </div>
        {children}
      </div>
    </div>
  );
}

/** `hero` replaces the plain page title (used by the dashboards for their welcome banner). */
export function Shell({ role, title, wide, hero, children }: { role: Role; title: string; wide?: boolean; hero?: ReactNode; children: ReactNode }) {
  const { me, loading, error, reload } = useSession();
  useEffect(() => {
    if (!loading && !me && !error) window.location.assign('/login');
  }, [loading, me, error]);

  if (loading) return <main><Loading what="Checking your sign-in" /></main>;
  if (error && !me) return <main><ErrorBox error={error} retry={reload} /></main>;
  if (!me) return <main><Loading what="Redirecting to sign in" /></main>;
  if (me.identity.role !== role) {
    return (
      <>
        <DemoBanner />
        <main>
          <div className="error" data-testid="not-allowed">
            Not allowed: this area is for {role} accounts and you are signed in as {me.identity.role}.{' '}
            <Link href={`/${me.identity.role}/dashboard`}>Go to your dashboard</Link>
          </div>
        </main>
      </>
    );
  }
  if (role === 'ops') {
    return (
      <>
        <DemoBanner />
        <Nav role={role} />
        <main style={wide ? { maxWidth: 1240 } : undefined}>
          <h1 data-testid="page-title">{title}</h1>
          {children}
        </main>
      </>
    );
  }
  return (
    <>
      <DashFrame role={role} hero={hero} title={title}>
        {hero ? (
          children
        ) : (
          <main className={`dash-content${wide ? ' is-wide' : ''}`} style={{ maxWidth: wide ? undefined : 1280 }}>
            <h1 data-testid="page-title">{title}</h1>
            {children}
          </main>
        )}
      </DashFrame>
    </>
  );
}

/**
 * Header for public pages (design/homepage). Pricing and About have no pages yet, so they are
 * shown as plain labels, not links.
 */
/**
 * Public header. With `menu` (the landing page only) a menu button stands in for the links on narrow
 * screens: its panel holds every link and the sign-in actions, closes on Escape, on a click outside and
 * when a link is chosen, and hands focus back to the button.
 */
export function SiteHeader({ loginTestid = 'nav-login', menu = false }: { loginTestid?: string; menu?: boolean }) {
  const { me } = useSession();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (refocus: boolean): void => {
      setOpen(false);
      if (refocus) button.current?.focus();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close(true);
    };
    const onPointer = (e: PointerEvent): void => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !button.current?.contains(t)) close(false);
    };
    // the panel only exists on narrow screens: a window widened past it closes it
    const wide = window.matchMedia('(min-width: 1000px)');
    const onWide = (): void => {
      if (wide.matches) close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    wide.addEventListener('change', onWide);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
      wide.removeEventListener('change', onWide);
    };
  }, [open]);
  const pick = (): void => setOpen(false);
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Link href="/" className="brand" aria-label="Fixerity home">
          <Brand />
        </Link>
        <nav className="site-links" aria-label="Main">
          <Link href="/#how-it-works">How It Works</Link>
          <Link href="/register/customer" data-testid="nav-register-customer">
            For Customers
          </Link>
          <Link href="/register/shop" data-testid="nav-register-shop">
            For Tradespeople
          </Link>
          <span title="Coming soon">Pricing</span>
          <span title="Coming soon">About</span>
        </nav>
        <div className="site-actions">
          {me ? (
            <Link href={`/${me.identity.role}/dashboard`} className="btn btn-primary" data-testid="nav-dashboard">
              Dashboard
            </Link>
          ) : (
            <>
              <Link href="/login" className="btn btn-outline" data-testid={loginTestid}>
                Log In
              </Link>
              <Link href="/register/customer" className="btn btn-primary" data-testid="nav-join">
                Join Fixerity
              </Link>
            </>
          )}
        </div>
        {menu && (
          <button ref={button} type="button" className="site-menu-btn" aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} aria-controls="site-menu" data-testid="nav-menu-button" onClick={() => setOpen((v) => !v)}>
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              {open ? <path d="M6 6l12 12M18 6L6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
            </svg>
          </button>
        )}
      </div>
      {menu && (
        <div ref={panel} id="site-menu" className="site-menu" hidden={!open} data-testid="nav-menu">
          <nav aria-label="Main menu">
            <Link href="/#how-it-works" onClick={pick}>
              How It Works
            </Link>
            <Link href="/register/customer" onClick={pick} data-testid="menu-register-customer">
              For Customers
            </Link>
            <Link href="/register/shop" onClick={pick} data-testid="menu-register-shop">
              For Tradespeople
            </Link>
            <span title="Coming soon">Pricing</span>
            <span title="Coming soon">About</span>
          </nav>
          <div className="site-menu-actions">
            {me ? (
              <Link href={`/${me.identity.role}/dashboard`} className="btn btn-primary" onClick={pick} data-testid="menu-dashboard">
                Dashboard
              </Link>
            ) : (
              <>
                <Link href="/login" className="btn btn-outline" onClick={pick} data-testid="menu-login">
                  Log In
                </Link>
                <Link href="/register/customer" className="btn btn-primary" onClick={pick} data-testid="menu-join">
                  Join Fixerity
                </Link>
              </>
            )}
          </div>
        </div>
      )}
    </header>
  );
}

/** Frame for public pages. */
export function PublicShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      <main style={{ maxWidth: 560 }}>
        <h1 data-testid="page-title">{title}</h1>
        {children}
      </main>
    </>
  );
}

export function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
