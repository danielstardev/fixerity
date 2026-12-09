'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AgentChat } from '@/components/agent-chat';
import { Dialog, useFresh } from '@/components/dashboard';
import { FxIcon, type FxIconName } from '@/components/fx-icons';
import { ProposalReview } from '@/components/proposal-review';
import { DateTime, Empty, ErrorBox, Loading, Money, Shell, StatusBadge } from '@/components/ui';
import { api, type AgentTalk, type Candidate, type IntentDetail } from '@/lib/api';
import { useAction, useApi, useSession } from '@/lib/hooks';
import { matchingView, type MatchingView } from '@/lib/matching-view';
import '@/app/fx-customer.css';

/**
 * Customer dashboard (design/Fixerity_Customer_Dashboard_Final, corrected by
 * design/Fixerity_Customer_Dashboard_Inline_Chat_Update; styles in fx-customer.css, frame in fx-dashboard.css).
 *
 * The customer stays on this page for the whole journey: the conversation with their agent is here (the same
 * conversation and API as the "Ask my agent" page, never a second agent), the live-matching panel under it
 * follows the request the conversation files, and a proposal is reviewed, confirmed or declined in a dialog
 * over the dashboard through the same component as the proposal page. Sending a message never changes the
 * route.
 *
 * Live matching shows what the server has reported for the request in focus (see lib/matching-view.ts): its
 * stage, the shops the matching run returned (name, real distance, base price, slot) and the counts. The API
 * has no per-shop "contacting" events, so a running search shows one honest waiting row instead of invented
 * shop cards, distances or "n of m contacted" counters. No stage is advanced by a timer. Nothing is approved,
 * booked or charged without the customer pressing Confirm in the proposal.
 */

const ROBOT = '/fixerity-workflow/images/fixerity-robot.png';
const SHOWN_PEERS = 4;

/* ---------- the conversation ---------- */

/**
 * "Your Personal AI Agent": intro and the whole conversation. `onFiled` is told when the agent files a request.
 * The log shows the conversation that led to the request in focus (kept by the server with that request),
 * followed by the conversation still open, so nothing said disappears when a request is filed or the page is
 * reloaded.
 */
function PersonalAgent({ focusId, onFiled }: { focusId: string | null; onFiled: (jsrId: string) => void }) {
  const { me } = useSession();
  const view = useApi(() => api.customerBrief(), []);
  const past = useApi(() => api.intentBrief(focusId!), [focusId], { enabled: focusId !== null });
  const act = useAction();
  const v = view.data;
  const earlier = focusId && past.data ? past.data.messages : [];
  const seen = new Set(earlier.map((m) => m.message_id));
  const messages = v ? [...earlier, ...v.messages.filter((m) => !seen.has(m.message_id))] : earlier;
  const send = (text: string): void =>
    void act
      .run(async () => {
        const r = await api.briefCustomerAgent(text);
        // The agent has everything: it filed the request and started the search. The panel below follows it.
        if (r.jsr_id) onFiled(r.jsr_id);
      })
      .then(view.reload);
  const started = v?.messages.some((m) => m.author === 'user') ?? false;

  return (
    <section className="fx-card fc-intro" aria-labelledby="fc-intro-heading" data-testid="agent-hero">
      <div className="fc-intro-head">
        <Image className="fc-intro-robot" src={ROBOT} alt="Fixerity gold and white AI agent" width={1437} height={1095} sizes="140px" priority />
        <div>
          <h2 id="fc-intro-heading">Your Personal AI Agent</h2>
          <span className="fx-status" data-tone={view.error ? 'off' : undefined}>
            {view.error ? 'Not reachable right now' : 'Online and ready'}
          </span>
          <p>Tell me what you need. I’ll find the right professionals for you.</p>
        </div>
      </div>

      <div className="fc-chat">
        <h3>
          <FxIcon name="message" size={22} />
          Conversation with your agent
        </h3>
        {view.loading && !v && <Loading what="Waking your agent" />}
        {!v && <ErrorBox error={view.error} retry={view.reload} />}
        {v && (
          <AgentChat
            embedded
            bot="fx"
            userInitial={me?.identity.display_name.trim()[0]?.toUpperCase()}
            greeting={v.greeting}
            messages={messages}
            suggestions={v.suggestions}
            busy={act.busy}
            error={act.error}
            onSend={send}
            placeholder="Describe your project or tell me your requirements..."
            sendLabel={started ? 'Send' : 'Find a pro'}
            sendIcon="plane"
          />
        )}
        {v && v.understood.length > 0 && (
          <dl className="fc-understood" aria-label="What your agent understood" data-testid="agent-understood">
            {v.understood.map((u, i) => (
              <div key={`${u.label}-${i}`}>
                <dt>{u.label}</dt>
                <dd>{u.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </section>
  );
}

/* ---------- live matching ---------- */

/** Dashed lines from the agent's port to each row on the right, measured from the rendered boxes. */
function useConnections(box: RefObject<HTMLDivElement | null>, key: string): string[] {
  const [paths, setPaths] = useState<string[]>([]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    let raf = 0;
    const measure = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const port = el.querySelector<HTMLElement>('.fc-node-port');
        const targets = [...el.querySelectorAll<HTMLElement>('[data-peer]')];
        const o = el.getBoundingClientRect();
        // stacked (narrow) layout: the rows sit under the node, so there is nothing to draw across
        if (!port || targets.length === 0 || targets[0]!.getBoundingClientRect().left < port.getBoundingClientRect().right) return setPaths([]);
        const p = port.getBoundingClientRect();
        const x1 = p.left + p.width / 2 - o.left;
        const y1 = p.top + p.height / 2 - o.top;
        setPaths(
          targets.map((t) => {
            const r = t.getBoundingClientRect();
            const x2 = r.left - o.left;
            const y2 = r.top + r.height / 2 - o.top;
            const mid = x1 + (x2 - x1) * 0.55;
            return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${mid.toFixed(1)} ${y1.toFixed(1)} ${mid.toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          }),
        );
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [box, key]);
  return paths;
}

const FIT_LABEL: Record<NonNullable<AgentTalk['fit']>, string> = { GOOD: 'Good fit', OK: 'Could fit', CONCERN: 'Check before deciding' };

function Peer({ c, fresh, pricing, talk }: { c: Candidate; fresh: boolean; pricing: boolean; talk?: AgentTalk }) {
  return (
    <li className={`fc-peer${c.available ? '' : ' is-out'}${fresh ? ' is-new' : ''}${pricing && c.available && !talk ? ' is-scanning' : ''}${talk?.status === 'OPEN' ? ' is-talking' : ''}`} data-peer data-testid={c.available ? `match-${c.rank}` : undefined}>
      <span className="fc-peer-icon" aria-hidden="true">
        <FxIcon name="wrench" size={20} />
      </span>
      <div>
        <strong>
          {c.business_name ?? 'Shop agent'}
          {c.distance_m !== undefined && <span> · {(c.distance_m / 1000).toFixed(1)} km</span>}
        </strong>
        <small>
          {c.available ? (
            <>
              Qualified{c.raw_price_cents !== undefined && <> · base price <Money cents={c.raw_price_cents} /></>}
              {c.slot_start && <> · free <DateTime value={c.slot_start} /></>}
            </>
          ) : (
            'Not available for this job'
          )}
        </small>
        {talk && (
          <small className="fc-peer-talk" data-fit={talk.fit ?? undefined} data-testid={`match-talk-${c.rank}`}>
            {talk.status === 'OPEN' ? (
              <>
                Talking with your agent
                <span className="fc-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </>
            ) : talk.status === 'DONE' && talk.fit ? (
              `Your agent: ${FIT_LABEL[talk.fit].toLowerCase()}`
            ) : (
              'Conversation not completed'
            )}
          </small>
        )}
      </div>
      {c.available ? <FxIcon name="check-circle" size={22} className="fc-peer-ok" /> : <span className="fc-peer-no">—</span>}
    </li>
  );
}

/**
 * The conversations between the customer's agent and the agents of the matched shops (the top three at most),
 * as the server has stored them: one tab per shop, the lines in order, and the agent's one-sentence summary
 * when a conversation is over. Lines appear as they are written (the request is polled faster while one is
 * open). When several arrive in the same poll they are shown one after another, which is presentation only:
 * no line, state or outcome is produced here. The agents cannot book or change a price; the note says so.
 */
function AgentTalks({ talks, proposedShopId }: { talks: AgentTalk[]; proposedShopId: string | null }) {
  const anyOpen = talks.some((t) => t.status === 'OPEN');
  const [picked, setPicked] = useState<string | null>(null);
  // follows the conversation in progress until the customer picks one; afterwards, the shop that was proposed
  const auto = talks.find((t) => t.status === 'OPEN') ?? talks.find((t) => t.shop_id === proposedShopId) ?? talks[0]!;
  const shown = talks.find((t) => t.talk_id === picked) ?? auto;
  const fresh = useFresh(talks.flatMap((t) => t.messages.map((m) => `${t.talk_id}:${m.seq}`)), 2600);
  const log = useRef<HTMLDivElement>(null);
  const lines = shown.messages.length;
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [shown.talk_id, lines, shown.status]);
  const next = shown.status === 'OPEN' ? (lines % 2 === 0 ? 'customer_agent' : 'shop_agent') : null;
  let order = 0;
  return (
    <div className="fc-talks" data-live={anyOpen ? '' : undefined} data-testid="agent-talks">
      <header>
        <h3>
          <FxIcon name="message" size={20} />
          {anyOpen ? 'Your agent is talking with the shop agents' : `Your agent talked with ${talks.length === 1 ? 'the shop agent' : `${talks.length} shop agents`}`}
        </h3>
        <span>Top {talks.length === 1 ? 'match' : `${talks.length} matches`} only. The agents inform; they cannot book or change a price.</span>
      </header>
      <div className="fc-talk-tabs" role="tablist" aria-label="Conversations by shop">
        {talks.map((t) => (
          <button key={t.talk_id} type="button" role="tab" aria-selected={t.talk_id === shown.talk_id} className={t.talk_id === shown.talk_id ? 'is-on' : ''} onClick={() => setPicked(t.talk_id)} data-status={t.status} data-fit={t.fit ?? undefined} data-testid={`talk-tab-${t.rank}`}>
            <b>{t.business_name}</b>
            <small>
              {t.status === 'OPEN' ? (
                <>
                  Talking
                  <span className="fc-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                </>
              ) : t.status === 'DONE' && t.fit ? (
                FIT_LABEL[t.fit]
              ) : (
                'Not completed'
              )}
            </small>
          </button>
        ))}
      </div>
      <div className="fc-talk-log" role="tabpanel" aria-live="polite" aria-label={`Conversation with ${shown.business_name}`} ref={log} data-testid="talk-log">
        {shown.messages.map((m) => {
          const isNew = fresh.has(`${shown.talk_id}:${m.seq}`);
          const delay = isNew ? order++ * 520 : 0;
          return (
            <div key={m.seq} className={`fc-talk-row is-${m.author === 'customer_agent' ? 'mine' : 'shop'}${isNew ? ' is-new' : ''}`} style={isNew ? { animationDelay: `${delay}ms` } : undefined} data-testid={`talk-line-${m.author}`}>
              <span className="fc-talk-avatar" aria-hidden="true">
                {m.author === 'customer_agent' ? <Image src="/gold/ai-robot.png" alt="" width={36} height={40} /> : <FxIcon name="wrench" size={18} />}
              </span>
              <div>
                <span className="fc-talk-who">{m.author === 'customer_agent' ? 'Your agent' : `${shown.business_name}’s agent`}</span>
                <p>{m.body}</p>
              </div>
            </div>
          );
        })}
        {next && (
          <div className={`fc-talk-row is-${next === 'customer_agent' ? 'mine' : 'shop'} is-typing`} aria-label={next === 'customer_agent' ? 'Your agent is writing' : 'The shop’s agent is writing'}>
            <span className="fc-talk-avatar" aria-hidden="true">
              {next === 'customer_agent' ? <Image src="/gold/ai-robot.png" alt="" width={36} height={40} /> : <FxIcon name="wrench" size={18} />}
            </span>
            <div>
              <p>
                <span className="fc-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </p>
            </div>
          </div>
        )}
        {shown.status === 'DONE' && shown.summary && (
          <p className="fc-talk-summary" data-fit={shown.fit ?? undefined} data-testid="talk-summary">
            <FxIcon name={shown.fit === 'CONCERN' ? 'shield' : 'check-circle'} size={20} />
            <span>
              <b>What your agent learned{shown.fit ? ` · ${FIT_LABEL[shown.fit]}` : ''}</b>
              {shown.summary}
            </span>
          </p>
        )}
        {shown.status === 'FAILED' && <p className="fc-talk-summary is-failed" data-testid="talk-failed">This conversation was not completed{shown.status_reason === 'TIMEOUT' ? ' in time' : ''}. It does not change the ranking, the price or your proposal.</p>}
      </div>
    </div>
  );
}

/** The one row shown while the server has no per-shop news: what is really going on, never invented shops. */
function waitingRow(j: IntentDetail, v: MatchingView): { icon: FxIconName; title: string; text: ReactNode; dots: boolean } {
  switch (v.phase) {
    case 'queued':
      return {
        icon: 'layers',
        title: v.stale ? 'Still waiting for matching to start' : 'Waiting for matching to start',
        text: v.stale ? <>Your request is queued for matching. Last update <DateTime value={j.updated_at} />.</> : 'Your request is queued for matching.',
        dots: false,
      };
    case 'contacting':
      return { icon: 'users', title: 'Searching eligible shops', text: 'Each pro’s agent checks your request against its own rules. Replies appear here.', dots: true };
    case 'preparing':
      return { icon: 'clipboard', title: 'Preparing your request', text: j.pipeline.message, dots: false };
    case 'needs-details':
      return { icon: 'message', title: 'Your agent needs a few details', text: j.clarification ? j.clarification.text : 'Answer in the conversation above and the search starts.', dots: false };
    case 'stuck':
      return { icon: 'search', title: 'No shop agent matched this time', text: j.pipeline.message, dots: false };
    default:
      return { icon: 'message', title: v.chip, text: j.pipeline.message, dots: false };
  }
}

const ACK_FLAGS: Record<string, string> = { budget_ceiling_exceeded: 'above your budget', scope_warning: 'scope may need review' };

/**
 * The proposal for the request in focus, shown in the panel itself: the pro, the appointment, the price and
 * its ceiling, when it expires and where it stands. Every value is the proposal as the API returns it. The
 * customer can approve here when nothing needs acknowledging; otherwise (and for declining, the contract and
 * the other ranked pros) the full review opens over the dashboard. Nothing is booked by this card on its own:
 * approving calls the same confirm endpoint as the full review, and the job appears only when the server
 * reports it.
 */
function ProposalCard({ id, onReview, onChanged }: { id: string; onReview: (proposalId: string) => void; onChanged: () => void }) {
  const { me } = useSession();
  const q = useApi(() => api.getProposal(id), [id], { pollMs: 3000 });
  const act = useAction();
  // approving needs a default card: without one the customer is sent to the payments page instead of into an error
  const cards = useApi(() => api.paymentMethods(), []);
  const p = q.data;
  if (!p) return q.loading ? <Loading what="Loading your proposal" /> : <ErrorBox error={q.error} retry={q.reload} />;
  const shop = p.shop_business_name ?? 'The pro';
  const needsAck = p.required_acknowledgements.length > 0;
  const waiting = p.status === 'PENDING' && p.actionable;
  const noCard = waiting && !!cards.data && !cards.data.items.some((x) => x.is_default);
  const state =
    p.status === 'PENDING'
      ? p.actionable
        ? noCard
          ? { tone: 'calm', title: 'Add a payment method to approve', text: <>You need a saved card before you can approve. Saving it does not charge it. This offer is held until <DateTime value={p.expiry_at} />.</> }
          : { tone: 'calm', title: 'Ready for your approval', text: <>Nothing is booked until you approve. This offer is held until <DateTime value={p.expiry_at} />.</> }
        : { tone: 'stuck', title: 'This proposal has passed its expiry time', text: 'It is being closed. Your agent will tell you what happens next.' }
      : p.status === 'CUSTOMER_CONFIRMED'
        ? { tone: 'busy', title: `You approved. Waiting for ${shop} to confirm`, text: <>They have until <DateTime value={p.shop_ack_deadline} />. Nothing is booked or held on your card yet.</> }
        : p.status === 'SHOP_CONFIRMED'
          ? p.payment?.status === 'REQUIRES_ACTION'
            ? { tone: 'calm', title: 'Your card needs an authentication step', text: me?.demo_mode ? 'Demo mode has no bank screen: the button below stands in for it. Nothing is booked yet.' : 'Open the proposal to complete it. Nothing is booked yet.' }
            : { tone: 'busy', title: 'Both sides confirmed. Finishing the booking', text: 'Placing the card hold for the price ceiling and reserving the appointment. Nothing is booked yet.' }
          : p.status === 'ACTIVATED'
            ? { tone: 'done', title: 'Booked', text: 'Your job has been created.' }
            : { tone: 'stuck', title: p.status === 'EXPIRED' ? 'This proposal expired' : 'This proposal is closed', text: p.status_reason ? `Reason: ${p.status_reason}.` : 'Your agent will tell you what happens next.' };
  return (
    <div className="fc-proposal" data-tone={state.tone} data-status={p.status} data-testid="proposal-card">
      <ErrorBox error={q.error} retry={q.reload} />
      <div className="fc-proposal-top">
        <span className="fc-proposal-icon" aria-hidden="true">
          <FxIcon name="document" size={22} />
        </span>
        <div>
          <span className="fc-proposal-kicker">Proposal from</span>
          <strong data-testid="proposal-card-shop">{shop}</strong>
        </div>
        <div className="fc-proposal-price">
          <span className="fc-proposal-kicker">Your price</span>
          <strong data-testid="proposal-card-price">
            <Money cents={p.customer_price_cents} />
          </strong>
        </div>
      </div>
      <dl className="fc-proposal-facts">
        <div>
          <dt>Appointment</dt>
          <dd>
            <DateTime value={p.appointment_start} /> ({p.estimated_hours} h estimated)
          </dd>
        </div>
        <div>
          <dt>Price ceiling</dt>
          <dd data-testid="proposal-card-ceiling">
            <Money cents={p.price_ceiling_cents} /> <small>the most the final invoice may reach</small>
          </dd>
        </div>
        <div>
          <dt>Includes</dt>
          <dd>
            Shop price <Money cents={p.base_price_cents} /> + platform fee <Money cents={p.platform_fee_cents} />
          </dd>
        </div>
      </dl>
      {(p.budget_ceiling_exceeded || p.scope_warning || p.insurance_unverified) && (
        <p className="fc-proposal-flags" data-testid="proposal-card-flags">
          <FxIcon name="shield" size={18} />
          {[p.budget_ceiling_exceeded && 'The price is above the budget ceiling you set.', p.scope_warning && 'This type of job is usually above the platform limit.', p.insurance_unverified && 'This shop’s insurance has not been verified by Fixerity.'].filter(Boolean).join(' ')}
        </p>
      )}
      <div className="fc-proposal-state" role="status" data-testid="proposal-card-state">
        {state.tone === 'busy' && <i className="fc-spinner" aria-hidden="true" />}
        <div>
          <strong>{state.title}</strong>
          <small>{state.text}</small>
        </div>
      </div>
      <div className="fc-actions">
        {noCard && (
          <Link href="/customer/payments?for=proposal" className="fc-gold" data-testid="proposal-card-add-payment">
            <FxIcon name="card" size={20} /> Add a payment method
          </Link>
        )}
        {waiting && !needsAck && !noCard && (
          <button type="button" className="fc-gold" disabled={act.busy} onClick={() => void act.run(() => api.confirmProposal(id, [])).then(q.reload).then(onChanged)} data-testid="proposal-card-approve">
            <FxIcon name="check-circle" size={20} /> {act.busy ? 'Approving…' : 'Approve & book'}
          </button>
        )}
        {p.status === 'SHOP_CONFIRMED' && p.payment?.status === 'REQUIRES_ACTION' && me?.demo_mode && (
          <button type="button" className="fc-gold" disabled={act.busy} onClick={() => void act.run(() => api.completePaymentAction(p.payment!.payment_id, true)).then(q.reload).then(onChanged)} data-testid="proposal-card-authenticate">
            <FxIcon name="shield" size={20} /> {act.busy ? 'Authenticating…' : 'Complete card authentication'}
          </button>
        )}
        <button type="button" className={noCard || (waiting && !needsAck) || (p.payment?.status === 'REQUIRES_ACTION' && me?.demo_mode) ? 'fc-ghost' : 'fc-gold'} onClick={() => onReview(id)} aria-haspopup="dialog" data-testid="dashboard-proposal-link">
          {waiting ? (needsAck ? `Review & approve (${p.required_acknowledgements.map((f) => ACK_FLAGS[f] ?? f).join(', ')})` : 'Review details or decline') : 'View proposal'} <FxIcon name="arrow-right" size={18} />
        </button>
      </div>
      <ErrorBox error={act.error} />
    </div>
  );
}

function LiveMatching({ j, others, onPick, onReload, onReview }: { j: IntentDetail; others: { jsr_id: string; label: string }[]; onPick: (id: string) => void; onReload: () => void; onReview: (proposalId: string) => void }) {
  const v = matchingView(j);
  const all = [...(j.matching?.candidates ?? [])].sort((a, b) => Number(b.available) - Number(a.available) || a.rank - b.rank);
  const found = all.filter((c) => c.available);
  const shown = all.slice(0, SHOWN_PEERS);
  const href = `/customer/requests/${j.jsr_id}`;
  // a shop that arrives while the page is open slides in once; nothing replays on a refresh or a poll
  const fresh = useFresh(j.matching ? all.map((c) => c.shop_id ?? `rank-${c.rank}`) : null, 700);
  const net = useRef<HTMLDivElement>(null);
  const paths = useConnections(net, `${j.jsr_id}:${shown.length}:${v.phase}`);
  const [paused, setPaused] = useState(false);
  const act = useAction();
  const title = j.classification.sub_type_label ?? 'Your request';
  const brief = `${title}${j.budget_ceiling_cents ? ` · $${Math.round(j.budget_ceiling_cents / 100).toLocaleString('en-US')} budget` : ''}`;
  const wait = waitingRow(j, v);
  const talks = j.talks ?? [];
  const bar = v.phase === 'queued' ? 'Waiting for matching to start' : v.talking ? `Your agent is talking with the top ${talks.length === 1 ? 'shop agent' : `${talks.length} shop agents`}` : v.phase === 'pricing' ? 'Preparing your proposal' : v.phase === 'booking' ? (j.pipeline.stage === 'ACTIVATING' ? 'Confirming booking' : 'Waiting for the pro to confirm') : v.phase === 'preparing' ? 'Preparing your request' : null;
  const job = j.job;

  return (
    <section className="fx-card fc-matching" aria-labelledby="fc-matching-heading" data-phase={v.phase} data-active={v.busy ? '' : undefined} data-paused={paused ? '' : undefined} data-testid="current-search">
      <header className="fc-head">
        <h2 id="fc-matching-heading">
          <FxIcon name="wrench" size={26} />
          <span>Live matching · {title}</span>
        </h2>
        <div className="fc-head-side">
          {others.length > 0 && (
            <label className="fc-picker">
              <span className="sr-only">Request shown</span>
              <select value={j.jsr_id} onChange={(e) => onPick(e.target.value)} data-testid="request-picker">
                <option value={j.jsr_id}>{title}</option>
                {others.map((o) => (
                  <option key={o.jsr_id} value={o.jsr_id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className={`fc-chip${v.phase === 'stuck' || v.phase === 'closed' ? ' is-stuck' : v.phase === 'needs-details' || v.phase === 'approval' ? ' is-calm' : ''}`} data-live={v.busy ? '' : undefined} data-testid="current-search-stage" role="status">
            {v.busy && <i className="fc-spinner" aria-hidden="true" />}
            {v.chip}
          </span>
          {v.busy && (
            <button type="button" className="fc-pause" onClick={() => setPaused(!paused)} aria-pressed={paused} title={paused ? 'Resume motion' : 'Pause motion'} aria-label={paused ? 'Resume motion' : 'Pause motion'}>
              <FxIcon name={paused ? 'play' : 'pause'} size={18} />
            </button>
          )}
        </div>
      </header>

      <ol className="fc-steps" aria-label="Matching progress">
        {v.steps.map((s) => (
          <li key={s.label} data-state={s.state} aria-current={s.state === 'now' || s.state === 'stuck' ? 'step' : undefined}>
            <i aria-hidden="true">{s.state === 'done' && <FxIcon name="check" size={14} />}</i>
            {s.label}
            <span className="sr-only">{s.state === 'done' ? ' (done)' : s.state === 'now' ? ' (in progress)' : s.state === 'stuck' ? ' (needs attention)' : ''}</span>
          </li>
        ))}
      </ol>

      <div className="fc-network" ref={net}>
        <svg className="fc-lines" aria-hidden="true" focusable="false">
          {paths.map((d, i) => (
            <path key={i} d={d} data-pending={v.phase === 'contacting' ? '' : undefined} />
          ))}
        </svg>
        <div className="fc-network-left">
          <div className="fc-brief">
            <FxIcon name="wrench" size={20} />
            <b>{brief}</b>
          </div>
          <div className="fc-node">
            <span className="fc-node-halo" aria-hidden="true" />
            {/* the same agent picture as step 2 of the landing page's demo */}
            <Image src="/gold/ai-robot.png" alt="" width={115} height={128} />
            <span className="fc-node-label">Your agent</span>
            <span className="fc-node-port" aria-hidden="true" />
          </div>
        </div>
        <ul className="fc-peers" aria-label="Shop agents for this request">
          {shown.map((c) => (
            <Peer key={c.shop_id ?? `rank-${c.rank}`} c={c} fresh={fresh.has(c.shop_id ?? `rank-${c.rank}`)} pricing={v.phase === 'pricing'} talk={talks.find((t) => t.shop_id === c.shop_id)} />
          ))}
          {all.length > shown.length && (
            <li className="fc-peer-more">
              <Link href={href}>+ {all.length - shown.length} more in the request</Link>
            </li>
          )}
          {all.length === 0 && (
            <li className={`fc-peer is-wait is-${v.phase}`} data-peer>
              <span className="fc-peer-icon" aria-hidden="true">
                <FxIcon name={wait.icon} size={20} />
              </span>
              <div>
                <strong>{wait.title}</strong>
                <small>{wait.text}</small>
              </div>
              {wait.dots && (
                <span className="fc-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              )}
            </li>
          )}
        </ul>
      </div>

      {/* the agents' conversations about this request, line by line as the server stores them */}
      {talks.length > 0 && <AgentTalks key={talks[0]!.talk_id} talks={talks} proposedShopId={all.find((c) => c.proposal_status && c.proposal_status !== 'DECLINED' && c.proposal_status !== 'EXPIRED')?.shop_id ?? null} />}

      {/* real pending work whose length is unknown: an indeterminate bar, never a percentage */}
      {bar && (
        <div className="fc-progress">
          <FxIcon name={v.phase === 'booking' ? 'calendar' : v.phase === 'pricing' ? 'document' : 'layers'} size={20} />
          <span>{bar}</span>
          <div className="fc-bar" role="progressbar" aria-label={bar}>
            <i />
          </div>
        </div>
      )}

      {/* the agent's one-tap question, answered here */}
      {j.clarification && (
        <div className="fc-question" data-testid="clarification">
          <strong data-testid="clarify-question">{j.clarification.text}</strong>
          <div>
            {j.clarification.options.map((o) => (
              <button key={o.id} type="button" className="fc-option" disabled={act.busy} onClick={() => void act.run(() => api.answerClarification(j.jsr_id, j.clarification!.question_id, o.id)).then(onReload)} data-testid={`clarify-option-${o.id}`}>
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* the real proposal, in the panel: reviewed and approved without leaving the dashboard */}
      {j.current_proposal_id && v.phase !== 'booked' && <ProposalCard key={j.current_proposal_id} id={j.current_proposal_id} onReview={onReview} onChanged={onReload} />}

      <footer className="fc-foot">
        <dl className="fc-counts">
          <div>
            <dt>Pros qualified</dt>
            <dd>{j.matching?.eligible_shops ?? '—'}</dd>
          </div>
          <div>
            <dt>Top matches</dt>
            <dd>{j.matching ? found.length : '—'}</dd>
          </div>
          <div>
            <dt>Proposals</dt>
            <dd>{j.proposals.length}</dd>
          </div>
        </dl>
        {!(j.current_proposal_id && v.phase !== 'booked') && (
        <div className={`fc-call${v.phase === 'booked' ? ' is-done' : ''}`}>
          <div>
            <strong>
              {v.phase === 'booked' ? 'Your job is booked' : v.phase === 'approval' ? 'A proposal is ready for your approval' : v.phase === 'booking' ? 'You approved. Booking is being confirmed' : found.length > 0 && v.phase === 'pricing' ? `${found.length} ${found.length === 1 ? 'match' : 'matches'} found` : v.chip}
            </strong>
            <small>{v.phase === 'approval' ? 'Review the price, the pro and the appointment. Nothing is booked until you confirm.' : v.talking ? 'Your agent is asking each of them about your job. Your proposal follows as soon as they finish.' : j.pipeline.message}</small>
          </div>
          {v.phase === 'booked' && job ? (
            <Link href={`/customer/jobs/${job.job_id}`} className="fc-gold" data-testid="dashboard-job-link">
              <FxIcon name="check-circle" size={20} /> Open the job
            </Link>
          ) : (
            <div className="fc-actions">
              {(v.stale || v.phase === 'stuck') && (
                <button type="button" className="fc-ghost" onClick={onReload}>
                  Refresh
                </button>
              )}
              {j.can_retry && (
                <button type="button" className="fc-gold" disabled={act.busy} onClick={() => void act.run(() => api.retryIntent(j.jsr_id)).then(onReload)} data-testid="request-retry">
                  {act.busy ? 'Trying…' : 'Search again'}
                </button>
              )}
              <Link href={href} className={j.can_retry ? 'fc-ghost' : 'fc-gold'} data-testid="request-link">
                Request details <FxIcon name="arrow-right" size={18} />
              </Link>
            </div>
          )}
        </div>
        )}
        <ErrorBox error={act.error} />
        {found.length > 0 && <p className="fc-fine">Prices here are each pro’s base price. Your proposal shows the final price, with its ceiling, before you agree to anything.</p>}
      </footer>
    </section>
  );
}

/* ---------- right column ---------- */

function Summary({ j }: { j: IntentDetail }) {
  const prefs = j.match_preferences;
  const rows: [FxIconName, ReactNode][] = [
    ['wrench', j.classification.scope_narrative],
    ['map-pin', j.location.address ?? `ZIP ${j.location.zip}`],
    ['coins', <>Budget: {j.budget_ceiling_cents ? <Money cents={j.budget_ceiling_cents} /> : 'not set'}</>],
  ];
  if (prefs.min_performance_score !== undefined || prefs.min_jobs_completed !== undefined) {
    rows.push([
      'star',
      <>
        {prefs.min_performance_score !== undefined && <>Minimum rating {prefs.min_performance_score / 2} / 5</>}
        {prefs.min_performance_score !== undefined && prefs.min_jobs_completed !== undefined && ' · '}
        {prefs.min_jobs_completed !== undefined && <>at least {prefs.min_jobs_completed} jobs</>}
      </>,
    ]);
  }
  return (
    <section className="fx-card fc-summary" aria-labelledby="fc-summary-heading">
      <h2 id="fc-summary-heading">
        <FxIcon name="clipboard" size={26} />
        Request summary
      </h2>
      <ul>
        {rows.map(([icon, text], i) => (
          <li key={i}>
            <FxIcon name={icon} size={22} />
            <span>{text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Agent activity": the account's real notifications as a timeline, newest first. */
function Activity() {
  const n = useApi(() => api.notifications(), [], { pollMs: 5000 });
  const fresh = useFresh(n.data ? n.data.items.map((x) => x.notification_id) : null);
  return (
    <section className="fx-card fc-activity" id="activity" aria-labelledby="fc-activity-heading">
      <header className="fc-head">
        <h2 id="fc-activity-heading">
          <FxIcon name="activity" size={26} />
          Agent activity
        </h2>
        {n.data && (
          <span className="fc-unread" data-testid="notifications-unread">
            {n.data.unread} unread
          </span>
        )}
      </header>
      {n.loading && !n.data && <Loading />}
      <ErrorBox error={n.error} retry={n.reload} />
      {n.data && n.data.items.length === 0 && <Empty>Nothing yet. What your agent does for you shows up here.</Empty>}
      <ol className="fc-timeline">
        {n.data?.items.slice(0, 5).map((x) => (
          <li key={x.notification_id} className={`${x.read_at ? '' : 'is-unread'}${fresh.has(x.notification_id) ? ' is-new' : ''}`} data-testid={`notification-${x.kind}`}>
            <div>
              <strong>{x.title}</strong>
              <small>{x.body}</small>
            </div>
            <div className="fc-timeline-side">
              <DateTime value={x.created_at} />
              {!x.read_at && (
                <button type="button" className="dlink" onClick={() => void api.readNotification(x.notification_id).then(n.reload)} data-testid="notification-read">
                  Mark read
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Body() {
  const intents = useApi(() => api.listIntents(), [], { pollMs: 4000 });
  const proposals = useApi(() => api.listProposals('PENDING'), [], { pollMs: 4000 });
  const jobs = useApi(() => api.listJobs(), [], { pollMs: 6000 });
  const open = intents.data?.items.filter((i) => !['ACTIVATED', 'CANCELLED'].includes(i.pipeline.stage)) ?? [];
  const active = jobs.data?.items.filter((j) => !['SETTLED', 'REFUNDED', 'NO_SHOW'].includes(j.status)) ?? [];
  // PENDING as reported by the server; expiry is decided server-side, never by the browser clock.
  const waiting = proposals.data?.items ?? [];
  // The request in focus: the one the conversation has just filed or the customer picked, else the newest open
  // one. A picked request stays in view after it is booked, so the confirmation is seen here.
  const [picked, setPicked] = useState<string | null>(null);
  const focusId = picked ?? open[0]?.jsr_id ?? null;
  // Whatever request is in view stays in view: when the pro confirms and it is booked it leaves the open list,
  // and the panel must then show the booking, not fall back to "no active search".
  const newest = open[0]?.jsr_id ?? null;
  useEffect(() => {
    if (picked === null && newest !== null) setPicked(newest);
  }, [picked, newest]);
  // polled faster while a search or the agents' conversations are under way, so their lines arrive as they are written
  const [lively, setLively] = useState(false);
  const focus = useApi(() => api.getIntent(focusId!), [focusId], { pollMs: lively ? 1200 : 4000, enabled: focusId !== null });
  const j = focusId && focus.data?.jsr_id === focusId ? focus.data : null;
  const inFlight = j !== null && (['QUEUED_FOR_MATCHING', 'MATCHING', 'AWAITING_PRICING'].includes(j.pipeline.stage) || (j.talks ?? []).some((t) => t.status === 'OPEN'));
  useEffect(() => setLively(inFlight), [inFlight]);
  const matches = j?.matching?.candidates.filter((c) => c.available) ?? [];
  const others = open.filter((i) => i.jsr_id !== focusId).map((i) => ({ jsr_id: i.jsr_id, label: i.classification.sub_type_label ?? i.classification.scope_narrative.slice(0, 40) }));
  // the proposal being reviewed over the dashboard (same component and API as the proposal page)
  const [review, setReview] = useState<string | null>(null);
  const refresh = (): void => {
    intents.reload();
    focus.reload();
    proposals.reload();
    jobs.reload();
  };

  return (
    <div className="fx-body fc-body">
      <section className="fx-metrics fc-kpis" aria-label="Account overview">
        <a className="fx-metric" href="#fc-matching-heading">
          <FxIcon name="search" />
          <div>
            <strong data-testid="stat-searches">{open.length}</strong>
            <span>{open.length === 1 ? 'Active request' : 'Active requests'}</span>
          </div>
          <FxIcon name="chevron-right" />
        </a>
        <a className="fx-metric" href="#fc-matching-heading">
          <FxIcon name="users" />
          <div>
            <strong data-testid="stat-matches">{matches.length}</strong>
            <span>Qualified matches</span>
          </div>
          <FxIcon name="chevron-right" />
        </a>
        <Link className="fx-metric" href="/customer/jobs">
          <FxIcon name="tools" />
          <div>
            <strong data-testid="stat-jobs">{active.length}</strong>
            <span>{active.length === 1 ? 'Active job' : 'Active jobs'}</span>
          </div>
          <FxIcon name="chevron-right" />
        </Link>
      </section>

      <div className="fc-columns">
        <div className="fc-left">
          <PersonalAgent
            focusId={focusId}
            onFiled={(id) => {
              setPicked(id);
              intents.reload();
            }}
          />

          <ErrorBox error={intents.error} retry={intents.reload} />
          {focus.error && !j && <ErrorBox error={focus.error} retry={focus.reload} />}
          {(intents.loading && !intents.data) || (focusId && !j && !focus.error) ? <Loading /> : null}
          {j && <LiveMatching j={j} others={others} onPick={setPicked} onReload={refresh} onReview={setReview} />}
          {intents.data && focusId === null && (
            <section className="fx-card fc-empty" aria-labelledby="fc-matching-heading">
              <h2 id="fc-matching-heading">
                <FxIcon name="search" size={26} />
                No active search
              </h2>
              <Empty>Your agent is not looking for anyone right now. Tell it what you need above and it starts straight away.</Empty>
            </section>
          )}

          {others.length > 0 && (
            <section className="fx-card" aria-labelledby="fc-others-heading">
              <h2 id="fc-others-heading" className="fc-h2">
                <FxIcon name="layers" size={26} />
                Other open requests
              </h2>
              <ul className="fc-list" data-testid="requests-table">
                {open
                  .filter((i) => i.jsr_id !== focusId)
                  .map((i) => (
                    <li key={i.jsr_id}>
                      <div>
                        <Link href={`/customer/requests/${i.jsr_id}`} data-testid="request-link">
                          {i.classification.scope_narrative.slice(0, 80)}
                        </Link>
                        <small>{i.pipeline.message}</small>
                      </div>
                      <button type="button" className="fc-ghost" onClick={() => setPicked(i.jsr_id)}>
                        Show here
                      </button>
                    </li>
                  ))}
              </ul>
            </section>
          )}
        </div>

        <div className="fc-right">
          {j && <Summary j={j} />}

          {waiting.length > 0 && (
            <section className="fx-card" aria-labelledby="fc-waiting-heading">
              <h2 id="fc-waiting-heading" className="fc-h2">
                <FxIcon name="shield-check" size={26} />
                Waiting for your approval
              </h2>
              <ErrorBox error={proposals.error} retry={proposals.reload} />
              <ul className="fc-list">
                {waiting.map((p) => (
                  <li key={p.proposal_id}>
                    <div>
                      <button type="button" className="fc-linkbtn" onClick={() => setReview(p.proposal_id)} aria-haspopup="dialog" data-testid="waiting-proposal-link">
                        {p.shop_business_name}
                      </button>
                      <small>
                        Expires <DateTime value={p.expiry_at} />
                      </small>
                    </div>
                    <b>
                      <Money cents={p.customer_price_cents} />
                    </b>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <Activity />

          <section className="fx-card fc-jobs" aria-labelledby="fc-jobs-heading">
            <header className="fc-head">
              <h2 id="fc-jobs-heading">
                <FxIcon name="calendar" size={26} />
                My active jobs
              </h2>
              <Link href="/customer/jobs" className="fc-more">
                View all <FxIcon name="arrow-right" size={18} />
              </Link>
            </header>
            {jobs.loading && !jobs.data && <Loading />}
            <ErrorBox error={jobs.error} retry={jobs.reload} />
            {jobs.data && active.length === 0 && (
              <div className="fc-jobs-empty">
                <FxIcon name="calendar" size={40} />
                <b>No active jobs yet.</b>
                <p>Approve a proposal to book a job.</p>
              </div>
            )}
            <ul className="fc-list">
              {active.map((job) => (
                <li key={job.job_id}>
                  <div>
                    <Link href={`/customer/jobs/${job.job_id}`}>{job.scope_narrative.slice(0, 70)}</Link>
                    <small>
                      {job.shop_business_name} · <DateTime value={job.appointment_start} />
                    </small>
                  </div>
                  <StatusBadge status={job.status} />
                </li>
              ))}
            </ul>
          </section>

          <p className="fc-notice">
            <FxIcon name="shield-check" size={30} />
            <span>You’re in control — approve a proposal before booking.</span>
          </p>
        </div>
      </div>

      {/* the proposal, reviewed without leaving the dashboard: the same review, rules and buttons as its own page */}
      <Dialog
        open={review !== null}
        onClose={() => {
          setReview(null);
          refresh();
        }}
        title="Your proposal"
        icon="document"
        wide
        testid="dialog-proposal"
      >
        {review && <ProposalReview id={review} onChanged={refresh} />}
      </Dialog>
    </div>
  );
}

/** Welcome banner: ivory panel, the blueprint at the left, the house photo on the right and the gold ribbon in front. */
function Welcome() {
  const { me } = useSession();
  const first = me?.identity.display_name.trim().split(/\s+/)[0] ?? '';
  return (
    <section className="fc-welcome" aria-label="Welcome">
      <div className="fc-welcome-photo" aria-hidden="true">
        <Image src="/dash/gold/banner-customer.webp" alt="" width={2022} height={324} sizes="(max-width: 900px) 160vw, 90vw" priority />
      </div>
      <div className="fc-welcome-ribbon" aria-hidden="true" />
      <div className="fc-welcome-copy">
        <h1 data-testid="page-title">Welcome back{first ? `, ${first}` : ''}!</h1>
        <p>Your AI agent takes care of finding the right professionals for your home.</p>
      </div>
    </section>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Dashboard" hero={<Welcome />}>
      <Body />
    </Shell>
  );
}
