'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { useAction, useApi, useSession } from '@/lib/hooks';
import { Icon, Icon3D, type Icon3DName } from './icons';
import { DateTime, Empty, ErrorBox, Loading } from './ui';

/**
 * Building blocks of the customer and tradesperson dashboards. Every number and line shown comes
 * from the API; nothing here is sample content.
 */

/* ---------- motion helpers (state-driven; see the motion block in dash.css) ---------- */

/**
 * Keys that appeared after the first loaded snapshot, for `ttl` ms. Lets a list highlight only
 * what is genuinely new (a new activity line, a rule whose value changed) and never the first load
 * or a plain refresh; a key is reported once.
 */
export function useFresh(keys: string[] | null, ttl = 1200): Set<string> {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const sig = keys === null ? null : keys.join('\u0001');
  useEffect(() => {
    if (sig === null) return;
    const now = sig === '' ? [] : sig.split('\u0001');
    if (seen.current === null) {
      seen.current = new Set(now);
      return;
    }
    const added = now.filter((k) => !seen.current!.has(k));
    for (const k of now) seen.current.add(k);
    if (added.length === 0) return;
    setFresh(new Set(added));
    const t = window.setTimeout(() => setFresh(new Set()), ttl);
    return () => window.clearTimeout(t);
  }, [sig, ttl]);
  return fresh;
}

/** A whole number that glides from its previous real value to the new one (700 ms). Never counts up from zero on load. */
function Count({ value }: { value: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = from.current;
    if (start === value) return;
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number): void => {
      const k = Math.min(1, (t - t0) / 700);
      setShown(Math.round(start + (value - start) * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      from.current = value;
      setShown(value);
    };
  }, [value]);
  return <>{shown}</>;
}

/** Marks an element `data-paused` while it is off screen or the tab is hidden, so its idle loop stops. */
function usePauseWhenHidden<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    let onScreen = true;
    const apply = (): void => {
      if (onScreen && !document.hidden) el.removeAttribute('data-paused');
      else el.setAttribute('data-paused', '');
    };
    const io = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1]?.isIntersecting ?? true;
      apply();
    });
    io.observe(el);
    document.addEventListener('visibilitychange', apply);
    return () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', apply);
    };
  }, []);
  return ref;
}

/** What the agent is really doing; drives the robot's motion. */
export type AgentMood = 'idle' | 'matching' | 'found' | 'off';

/** Welcome banner: the kit's banner picture with live text over its left side. */
export function DashBanner({ role, subtitle }: { role: 'customer' | 'shop'; subtitle: string }) {
  const { me } = useSession();
  const first = me?.identity.display_name.trim().split(/\s+/)[0] ?? '';
  const shop = role === 'shop';
  return (
    <>
      <div className={`dash-banner${shop ? ' is-shop' : ''}`}>
        {/* the picture is its own clipped layer; the hero itself never clips, so the portrait can rise above it */}
        <div className="dash-banner-bg" aria-hidden="true">
          {shop ? (
            <>
              {/* wide screens: background without the person (the portrait is a separate layer on top) */}
              <Image className="is-wide" src="/dash/gold/banner-tradesperson-bg.webp" alt="" width={2022} height={318} priority sizes="85vw" />
              {/* small screens: the same background, with the whole portrait standing inside the banner */}
              <Image className="dash-portrait-in" src="/dash/portrait-tradesperson.webp" alt="" width={329} height={354} sizes="220px" />
            </>
          ) : (
            <Image src="/dash/gold/banner-customer.webp" alt="" width={2022} height={324} priority sizes="(max-width: 900px) 100vw, 85vw" />
          )}
        </div>
        <div className="dash-banner-copy">
          <h1 data-testid="page-title">Welcome back{first ? `, ${first}` : ''}!</h1>
          <p>{subtitle}</p>
        </div>
      </div>
      {shop && <Image className="dash-portrait" src="/dash/portrait-tradesperson.webp" alt="" width={329} height={354} priority sizes="16vw" aria-hidden="true" />}
    </>
  );
}

export type Tone = 'ok' | 'wait' | 'off';

/** Status mark on the corner of a shortcut: done (green), in progress (amber) or not started (pink). */
export interface ActionBadge {
  tone: 'done' | 'wait' | 'todo';
  /** what the mark shows: a check, a count such as "3/8", or "!" */
  text: string;
  /** the same in words, for the tooltip and screen readers */
  label: string;
}

/**
 * A dialog over the current page (native <dialog>: focus is trapped, Escape closes, the page
 * behind is inert). Its content is only rendered while it is open.
 */
export function Dialog({ open, onClose, title, icon, wide, children, testid }: { open: boolean; onClose: () => void; title: string; icon: Icon3DName; wide?: boolean; children: ReactNode; testid?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  // The content is mounted only after the dialog is on screen, so anything that measures or
  // scrolls on mount (the conversation jumping to its newest message) works.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
    setShown(open);
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`ddialog${wide ? ' is-wide' : ''}`}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // a click on the backdrop
      }}
      aria-label={title}
      data-testid={testid}
    >
      {open && shown && (
        <>
          <header className="ddialog-head">
            <Icon3D name={icon} size={30} />
            <h2>{title}</h2>
            <button type="button" className="ddialog-x" onClick={onClose} aria-label="Close" data-testid="dialog-close">
              ×
            </button>
          </header>
          <div className="ddialog-body">{children}</div>
        </>
      )}
    </dialog>
  );
}

/**
 * The agent card: panel background, the robot as its own image (the only animated part), status,
 * a line to say something to the agent, and shortcuts. Text and controls are live HTML.
 */
export function AgentHero({
  role,
  title,
  status,
  tone,
  blurb,
  placeholder,
  onSay,
  actions,
  statusTestid,
  mood = 'idle',
  thinking = false,
  children,
}: {
  role: 'customer' | 'shop';
  title: string;
  status: string;
  tone: Tone;
  blurb: string;
  placeholder?: string;
  /** one-line box: sends what was typed and returns where to continue the conversation (left out when the card holds the conversation itself) */
  onSay?: (text: string) => Promise<string>;
  /** shortcuts: a link (`href`) or something that opens on this page (`onClick`); `badge` shows whether that task is done */
  actions: { label: string; href?: string; onClick?: () => void; icon: Icon3DName; primary?: boolean; testid?: string; badge?: ActionBadge }[];
  statusTestid?: string;
  /** real agent state: searching, a match just found, or unreachable */
  mood?: AgentMood;
  /** the agent is working on a message sent from the conversation in `children` */
  thinking?: boolean;
  /** a conversation shown inside the card, under the heading, across its full width */
  children?: ReactNode;
}) {
  const [text, setText] = useState('');
  const act = useAction();
  const card = usePauseWhenHidden<HTMLElement>();
  return (
    <section ref={card} className={`dagent is-${role}${act.busy || thinking ? ' is-thinking' : ''}${children ? ' has-talk' : ''}`} data-mood={mood} data-testid="agent-hero">
      <div className="dagent-bot" aria-hidden="true">
        {role === 'shop' ? <Image src="/dash/gold/bot-tradesperson.webp" alt="" width={599} height={834} sizes="30vw" /> : <Image src="/dash/gold/bot-customer.webp" alt="" width={838} height={833} sizes="30vw" />}
      </div>
      <div>
        <h2>{title}</h2>
        <span className="dagent-status" data-tone={tone} data-testid={statusTestid}>
          {status}
        </span>
        <p>{blurb}</p>
        {onSay && (
          <form
            className="dagent-say"
            onSubmit={(e) => {
              e.preventDefault();
              const v = text.trim();
              if (!v || act.busy) return;
              void act.run(async () => {
                window.location.assign(await onSay(v));
              });
            }}
          >
            <input type="text" value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} placeholder={placeholder} aria-label="Message to your agent" data-testid="agent-hero-input" />
            <button type="submit" disabled={act.busy || !text.trim()} aria-label="Send to your agent" data-testid="agent-hero-send">
              <Icon name="arrow-right" size={20} />
            </button>
          </form>
        )}
        <ErrorBox error={act.error} />
        <div className="dagent-actions">
          {actions.map((a) => {
            const inner = (
              <>
                <Icon3D name={a.icon} size={24} />
                {a.label}
                {a.badge && (
                  <span className="dbtn-badge" data-tone={a.badge.tone} title={a.badge.label} data-testid={a.testid ? `${a.testid}-badge` : undefined}>
                    <span aria-hidden="true">{a.badge.text}</span>
                    <span className="sr-only">: {a.badge.label}</span>
                  </span>
                )}
              </>
            );
            const cls = `dbtn${a.primary ? ' is-primary' : ''}`;
            return a.onClick ? (
              <button key={a.label} type="button" className={cls} onClick={a.onClick} aria-haspopup="dialog" data-testid={a.testid}>
                {inner}
              </button>
            ) : (
              <Link key={a.label} href={a.href ?? '#'} className={cls} data-testid={a.testid}>
                {inner}
              </Link>
            );
          })}
        </div>
      </div>
      {children && <div className="dagent-talk">{children}</div>}
    </section>
  );
}

export function Stats({ items }: { items: { icon: Icon3DName; value: ReactNode; label: string; testid?: string }[] }) {
  return (
    <div className="dstats">
      {items.map((s) => (
        <div key={s.label} className="dstat">
          <Icon3D name={s.icon} size={34} />
          <b data-testid={s.testid}>{typeof s.value === 'number' ? <Count value={s.value} /> : s.value}</b>
          <span>{s.label}</span>
        </div>
      ))}
    </div>
  );
}

/** `enter` is when (ms after the dashboard opens) the panel plays its entrance. */
export function Panel({ title, icon, link, children, id, testid, enter }: { title: string; icon: Icon3DName; link?: { label: string; href: string; testid?: string }; children: ReactNode; id?: string; testid?: string; enter?: number }) {
  return (
    <section className="dpanel" id={id} data-testid={testid} style={enter === undefined ? undefined : ({ '--enter': `${enter}ms` } as CSSProperties)}>
      <div className="dpanel-head">
        <Icon3D name={icon} size={30} />
        <h2>{title}</h2>
        {link && (
          <Link href={link.href} data-testid={link.testid}>
            {link.label} →
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

/** "Agent activity": the account's real notifications, newest first. */
export function AgentActivity() {
  const n = useApi(() => api.notifications(), [], { pollMs: 5000 });
  // lines that arrived while the page was open slide in with a brief highlight; nothing replays on refresh
  const fresh = useFresh(n.data ? n.data.items.map((x) => x.notification_id) : null);
  return (
    <Panel title="Agent Activity" icon="notification" id="activity" enter={450}>
      {n.data && (
        <p className="muted" data-testid="notifications-unread">
          {n.data.unread} unread
        </p>
      )}
      {n.loading && !n.data && <Loading />}
      <ErrorBox error={n.error} retry={n.reload} />
      {n.data && n.data.items.length === 0 && <Empty>Nothing yet. What your agent does for you shows up here.</Empty>}
      <ul className="dlist">
        {n.data?.items.slice(0, 6).map((x) => (
          <li key={x.notification_id} className={fresh.has(x.notification_id) ? 'is-new' : undefined} data-testid={`notification-${x.kind}`}>
            <div className="dlist-body">
              <strong className={x.read_at ? undefined : 'dunread'}>{x.title}</strong>
              <small>{x.body}</small>
            </div>
            <div className="dlist-side">
              <DateTime value={x.created_at} />
              {!x.read_at && (
                <button type="button" className="dlink" onClick={() => void api.readNotification(x.notification_id).then(n.reload)} data-testid="notification-read">
                  Mark read
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
