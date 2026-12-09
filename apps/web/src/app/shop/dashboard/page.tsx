'use client';

import Image from 'next/image';
import { useState } from 'react';
import { AgentChat } from '@/components/agent-chat';
import Link from 'next/link';
import { Dialog, useFresh, type ActionBadge, type Tone } from '@/components/dashboard';
import { FxIcon, type FxIconName } from '@/components/fx-icons';
import { Icon } from '@/components/icons';
import { Empty, ErrorBox, Loading, Shell } from '@/components/ui';
import { VerificationSteps } from '@/components/verification';
import { api } from '@/lib/api';
import { useAction, useApi, useSession } from '@/lib/hooks';

const ROBOT = '/fixerity-workflow/images/fixerity-robot.png';
/* the line icon that goes with each rule and each kind of note; anything unrecognised gets the neutral one */
const RULE_ICON: [RegExp, FxIconName][] = [[/trade/i, 'wrench'], [/kind of work/i, 'layers'], [/area|distance|radius/i, 'map-pin'], [/job size|budget/i, 'coins'], [/rate|price/i, 'tag'], [/hours|days|schedule/i, 'calendar'], [/urgent|emergency/i, 'zap'], [/accept/i, 'sliders']];
const NOTE_ICON: [RegExp, FxIconName][] = [[/special/i, 'star'], [/material|part/i, 'box'], [/propert|area/i, 'map-pin'], [/warrant|guarantee|insur|licen/i, 'shield'], [/payment|deposit|price/i, 'coins']];
const iconFor = (table: [RegExp, FxIconName][], label: string): FxIconName => table.find(([re]) => re.test(label))?.[1] ?? 'layers';

/**
 * Tradesperson dashboard (design/Fixerity_Tradesperson_Dashboard_Final; styles in fx-dashboard.css). The layout
 * follows the approved design; the agent's status, rules, notes, counts and score are the shop's real data.
 * The agent card holds the training conversation itself, so the owner can brief the agent without leaving the
 * dashboard; the rules beside it update from what is said. "Train Agent", "Business Rules" and "Verification"
 * open over the dashboard, as before.
 */
function Body() {
  const agent = useApi(() => api.shopAgent(), [], { pollMs: 8000 });
  const training = useApi(() => api.shopTraining(), [], { pollMs: 15000 });
  const proposals = useApi(() => api.shopProposals(), [], { pollMs: 3000 });
  const jobs = useApi(() => api.shopJobs(), [], { pollMs: 5000 });
  const say = useAction();
  const { me } = useSession();
  const initial = me?.identity.display_name.trim()[0]?.toUpperCase();
  const a = agent.data;
  const t = training.data;
  const needAction = jobs.data?.items.filter((x) => ['ACTIVATED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED'].includes(x.status)) ?? [];
  const waiting = proposals.data?.items ?? [];
  const flags = a?.agent?.suspension_flags ?? [];
  // a rule whose value changed since the page opened (a saved update) is highlighted once
  const changed = useFresh(t ? t.rules.map((r) => `${r.label}=${r.value}`) : null, 1000);
  // a note the agent has just taken slides in
  const fresh = useFresh(t ? t.knowledge.map((k) => k.knowledge_id) : null);
  // the three shortcuts open here, over the dashboard, instead of leaving it
  const [dialog, setDialog] = useState<'train' | 'rules' | 'verify' | null>(null);

  // rules or notes already taken from the conversation, before the agent has all it needs to be saved
  const learning = !!t && !t.configured && (t.rules.length > 0 || t.knowledge.length > 0);
  // The agent's state in plain words; `agent-state` keeps the machine-readable value.
  const state = !a ? 'LOADING' : !a.configured ? 'NOT CONFIGURED' : a.agent!.active ? 'ACTIVE' : 'INACTIVE';
  const status: { text: string; tone: Tone; blurb: string } =
    state === 'LOADING'
      ? { text: 'Checking…', tone: 'wait', blurb: 'Looking up your agent.' }
      : state === 'NOT CONFIGURED'
        ? learning
          ? { text: 'Learning your rules', tone: 'wait', blurb: 'I have noted what you told me so far. Answer my last question and I can start working for you.' }
          : { text: 'Not trained yet', tone: 'off', blurb: 'Tell me how you run your business and I set myself up from what you say.' }
        : state === 'INACTIVE'
          ? { text: 'Trained — waiting for Fixerity’s checks', tone: 'wait', blurb: 'I know your rules. I start taking jobs as soon as Fixerity has verified your documents and payout account.' }
          : flags.length > 0
            ? { text: `Paused: ${flags.join(', ')}`, tone: 'off', blurb: 'While a pause is set, I am not offered to customers.' }
            : { text: 'Accepting qualified opportunities', tone: 'ok', blurb: 'I’m finding suitable jobs based on your business rules and availability.' };

  // Whether the task behind each shortcut is done, from the same data the dialogs show.
  const done: ActionBadge = { tone: 'done', text: '✓', label: 'Done' };
  const cover = t?.knowledge_coverage;
  const blockers = a?.activation_blockers.length ?? 0;
  const badges: Record<'train' | 'rules' | 'verify', ActionBadge | undefined> = {
    train: !t ? undefined : !t.configured ? (learning ? { tone: 'wait', text: '…', label: 'Training started: your agent still has a question for you' } : { tone: 'todo', text: '!', label: 'Not trained yet' }) : t.next_question === null ? { ...done, label: 'Training complete' } : { tone: 'wait', text: `${cover!.covered}/${cover!.total}`, label: `${cover!.covered} of ${cover!.total} questions answered` },
    rules: !t ? undefined : t.rules.length === 0 ? { tone: 'todo', text: '0', label: 'No rules learned yet' } : t.configured ? { ...done, label: `${t.rules.length} rules learned` } : { tone: 'wait', text: String(t.rules.length), label: `${t.rules.length} rule${t.rules.length === 1 ? '' : 's'} learned so far` },
    verify: !a ? undefined : a.agent?.active ? { ...done, label: 'Verified and live' } : !a.configured ? { tone: 'todo', text: '!', label: 'Not started' } : { tone: 'wait', text: blockers > 0 ? String(blockers) : '…', label: blockers > 0 ? `${blockers} check${blockers === 1 ? '' : 's'} still open` : 'Waiting for Fixerity to activate' },
  };

  const send = (text: string): void =>
    void say
      .run(async () => void (await api.trainShopAgent(text)))
      .then(() => {
        training.reload();
        agent.reload();
      });
  const example = 'For example: I’m an electrician in 98004. No same-day jobs, nothing under $200, weekdays 8 to 5.';
  const liveChip = t && (
    <span className={`chat-status${t.active ? ' is-live' : ''}`}>{t.active ? 'Live — taking jobs' : t.configured ? 'Set up — waiting for Fixerity’s checks' : 'Still learning the basics'}</span>
  );

  const tabs: { key: 'train' | 'rules' | 'verify'; label: string; testid: string }[] = [
    { key: 'train', label: 'Train Agent', testid: 'dashboard-train-link' },
    { key: 'rules', label: 'Business Rules', testid: 'dashboard-rules-link' },
    { key: 'verify', label: 'Verification', testid: 'dashboard-verify-link' },
  ];

  return (
    <div className="fx-body">
      <ErrorBox error={agent.error} retry={agent.reload} />

      <section className="fx-metrics" aria-label="Business performance">
        <Link className="fx-metric" href="/shop/proposals">
          <FxIcon name="handshake" />
          <div>
            <strong data-testid="stat-opportunities">{waiting.length}</strong>
            <span>Awaiting your OK</span>
          </div>
          <FxIcon name="chevron-right" />
        </Link>
        <Link className="fx-metric" href="/shop/jobs">
          <FxIcon name="hardhat" />
          <div>
            <strong data-testid="stat-jobs">{needAction.length}</strong>
            <span>Jobs in progress</span>
          </div>
          <FxIcon name="chevron-right" />
        </Link>
        <Link className="fx-metric" href="/shop/jobs">
          <FxIcon name="star" />
          <div>
            <strong data-testid="stat-score">{a?.agent ? `${a.agent.performance_score} / 10` : '—'}</strong>
            <span>{a?.agent ? `Score · ${a.agent.jobs_completed} done` : 'Performance'}</span>
          </div>
          <FxIcon name="chevron-right" />
        </Link>
      </section>

      <div className="fx-panels">
        <section className="fx-card fx-agent" aria-labelledby="fx-agent-heading" data-mood={agent.error ? 'off' : 'idle'} data-testid="agent-hero">
          <div className="fx-agent-intro">
            <Image className="fx-robot" src={ROBOT} alt="Fixerity gold and white AI agent" width={1437} height={1095} sizes="(max-width: 520px) 110px, 190px" priority />
            <div>
              <h2 id="fx-agent-heading">Your AI Business Agent</h2>
              <span className="fx-status" data-tone={status.tone}>
                {status.text}
              </span>
              <p>{status.blurb}</p>
            </div>
          </div>
          <div className="fx-tabs" role="group" aria-label="AI Business Agent">
            {tabs.map((tab) => {
              const badge = badges[tab.key];
              return (
                <button key={tab.key} type="button" className={tab.key === 'train' ? 'is-current' : undefined} onClick={() => setDialog(tab.key)} aria-haspopup="dialog" data-testid={tab.testid}>
                  {tab.label}
                  {badge && (
                    <span className="dbtn-badge" data-tone={badge.tone} title={badge.label} data-testid={`${tab.testid}-badge`}>
                      <span aria-hidden="true">{badge.text}</span>
                      <span className="sr-only">: {badge.label}</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="fx-train">
            <h3>Train your agent</h3>
            <p>Chat with your agent to teach it how you work — type it, or press the microphone and say it. You can change anything later the same way.</p>
            {training.loading && !t && <Loading what="Waking your agent" />}
            <ErrorBox error={training.error} retry={training.reload} />
            {t && (
              <AgentChat
                embedded
                greeting={t.greeting}
                messages={t.messages}
                suggestions={t.suggestions}
                busy={say.busy}
                error={say.error}
                onSend={send}
                placeholder="Message your agent..."
                bot="fx"
                userInitial={initial}
              />
            )}
          </div>
        </section>

        <div className="fx-right">
          <section className="fx-card" aria-labelledby="fx-rules-heading">
            <h2 id="fx-rules-heading">AI Agent Knowledge &amp; Business Rules</h2>
            {training.loading && !t && <Loading />}
            {t && t.rules.length === 0 && <Empty>Your agent has no rules yet. Tell it how you work, on the left, and they appear here.</Empty>}
            {t && t.rules.length > 0 && (
              <dl className="fx-rules" data-testid="dashboard-rules">
                {t.rules.map((r) => (
                  <div key={r.label} className={`fx-rule${changed.has(`${r.label}=${r.value}`) ? ' is-updated' : ''}`}>
                    <FxIcon name={iconFor(RULE_ICON, r.label)} size={23} />
                    <dt>{r.label}</dt>
                    <dd>{r.value}</dd>
                    <FxIcon name="check-circle" size={21} />
                  </div>
                ))}
              </dl>
            )}
            {t && (
              <div className="fx-rules-foot">
                <span className={`chat-status${t.active ? ' is-live' : ''}`} data-testid="dashboard-training-status">
                  {t.active ? 'Live — taking jobs' : t.configured ? 'Set up — waiting for Fixerity’s checks' : 'Still learning the basics'}
                </span>
                {a?.configured && !a.agent!.active && a.activation_blockers.length > 0 && (
                  <p>
                    Before your agent goes live: {a.activation_blockers.join('; ')}.{' '}
                    <button type="button" className="dlink" onClick={() => setDialog('verify')}>
                      See verification
                    </button>
                  </p>
                )}
              </div>
            )}
          </section>

          {/* what the agent knows beyond the fixed rules: learned from the conversation, never typed into a form */}
          {t && (t.configured || t.knowledge.length > 0) && (
            <section className="fx-card fx-known" aria-labelledby="fx-known-heading" data-testid="dashboard-knowledge">
              <div className="fx-card-header">
                <h2 id="fx-known-heading">What else your agent knows</h2>
                {t.knowledge_coverage.total > 0 && (
                  <span data-testid="dashboard-knowledge-coverage">
                    {t.knowledge_coverage.covered} of {t.knowledge_coverage.total}
                    <span className="sr-only"> topics</span>
                  </span>
                )}
              </div>
              {t.knowledge.length === 0 && <p className="muted">Nothing yet. Answer your agent’s questions and what it learns appears here.</p>}
              {t.knowledge.length > 0 && <p className="muted">To change or remove one, tell your agent — for example “forget the warranty note”.</p>}
              {t.knowledge.length > 0 && (
                <ul className="fx-knowledge">
                  {t.knowledge.map((k) => (
                    <li key={k.knowledge_id} className={fresh.has(k.knowledge_id) ? 'is-new' : undefined}>
                      <FxIcon name={iconFor(NOTE_ICON, k.topic_label)} />
                      <b>
                        {k.topic_label}
                        {k.trade ? ` · ${k.trade}` : ''}
                      </b>
                      <FxIcon name="check-circle" size={21} />
                      <small>{k.statement}</small>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>

        {/* ---- the three shortcuts, as dialogs over the dashboard ---- */}
        <Dialog open={dialog === 'train'} onClose={() => setDialog(null)} title="Train your agent" icon="idea" wide testid="dialog-train">
          <div className="dtrain-head">
            <Image src={ROBOT} alt="" width={1437} height={1095} sizes="140px" />
            <div>
              <h3>Your AI Business Agent</h3>
              <span className="dagent-status" data-tone={status.tone}>
                {status.text}
              </span>
              <p>Tell your agent how you work — type it, or press the microphone and say it. Everything it learns comes from this conversation.</p>
            </div>
          </div>
          {t && (
            <AgentChat
              embedded
              greeting={t.greeting}
              messages={t.messages}
              suggestions={t.suggestions}
              busy={say.busy}
              error={say.error}
              onSend={send}
              placeholder={example}
              bot="fx"
              userInitial={initial}
            />
          )}
        </Dialog>

        <Dialog open={dialog === 'rules'} onClose={() => setDialog(null)} title="Business rules your agent has learned" icon="settings" testid="dialog-rules">
          {t && t.rules.length === 0 && <Empty>Your agent has no rules yet. Tell it how you work and they appear here.</Empty>}
          {t && t.rules.length > 0 && (
            <dl className="drules" data-testid="dialog-rules-list">
              {t.rules.map((r) => (
                <div key={r.label} style={{ display: 'contents' }}>
                  <dt>{r.label}</dt>
                  <dd>{r.value}</dd>
                  <Icon name="check-circle" size={18} />
                </div>
              ))}
            </dl>
          )}
          {t && t.knowledge.length > 0 && (
            <div className="dknow is-open">
              <h3>
                What else your agent knows
                <span>
                  {t.knowledge_coverage.covered} of {t.knowledge_coverage.total} topics
                </span>
              </h3>
              <ul>
                {t.knowledge.map((k) => (
                  <li key={k.knowledge_id}>
                    <span>
                      <small>
                        {k.topic_label}
                        {k.trade ? ` · ${k.trade}` : ''}
                      </small>
                      {k.statement}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="drules-foot">
            {liveChip}
            <p className="muted">These rules come only from what you tell your agent. To change one, say it in the conversation.</p>
            <button type="button" className="dbtn is-primary is-small" onClick={() => setDialog('train')} data-testid="dialog-rules-train">
              Talk to your agent
            </button>
          </div>
        </Dialog>

        <Dialog open={dialog === 'verify'} onClose={() => setDialog(null)} title="Verification" icon="shield" wide testid="dialog-verify">
          <VerificationSteps onTrain={() => setDialog('train')} />
        </Dialog>
        <span data-testid="agent-state" data-status={state} hidden>
          {state}
        </span>
        {flags.map((f) => (
          <span key={f} data-testid={`agent-flag-${f}`} hidden>
            {f}
          </span>
        ))}
    </div>
  );
}

/** Welcome banner: ivory panel with the blueprint and the kit's photo; the text is live, the first name in ochre. */
function Welcome() {
  const { me } = useSession();
  const first = me?.identity.display_name.trim().split(/\s+/)[0] ?? '';
  return (
    <section className="fx-welcome" aria-label="Welcome">
      <Image className="fx-banner-photo" src="/dash/fx/welcome-construction.png" alt="" width={1438} height={415} sizes="(max-width: 520px) 100vw, 60vw" priority />
      <div className="fx-welcome-copy">
        <p className="fx-eyebrow">Your business at a glance</p>
        <h1 data-testid="page-title">
          Welcome back{first ? ',' : ''} {first && <span>{first}!</span>}
          {!first && '!'}
        </h1>
        <p>Your AI agent helps manage and grow your business.</p>
      </div>
    </section>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Dashboard" hero={<Welcome />}>
      <Body />
    </Shell>
  );
}
