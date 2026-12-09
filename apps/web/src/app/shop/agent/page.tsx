'use client';

import Link from 'next/link';
import { AgentChat } from '@/components/agent-chat';
import { ErrorBox, Loading, Shell } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

/**
 * The owner trains the shop's agent by talking to it. Nothing is configured by hand: the agent
 * turns what it is told into its own rules, fills in the rest, and asks only for what it cannot
 * know. There is no rule sheet to fill in or edit: the conversation is the only way to change a rule.
 */
function Body() {
  const view = useApi(() => api.shopTraining(), []);
  const act = useAction();
  const v = view.data;
  if (!v) return view.loading ? <Loading what="Waking your agent" /> : <ErrorBox error={view.error} retry={view.reload} />;

  return (
    <>
      <p className="chat-lead">
        Tell your agent how you work — type it, or press the microphone and say it. It sets itself up, answers customers’ agents for you and fills your free hours. You can change anything later the same way.
      </p>
      <AgentChat
        greeting={v.greeting}
        messages={v.messages}
        suggestions={v.suggestions}
        busy={act.busy}
        error={act.error}
        onSend={(text) => void act.run(async () => void (await api.trainShopAgent(text))).then(view.reload)}
        placeholder="For example: I’m an electrician in 98004. No same-day jobs, nothing under $200, weekdays 8 to 5."
        panelTitle="What your agent knows"
        panelIcon="checklist"
        panelItems={[...v.rules, ...v.knowledge.map((k) => ({ label: `${k.topic_label}${k.trade ? ` · ${k.trade}` : ''}`, value: k.statement }))]}
        panelEmpty="Nothing yet. As you talk, the rules your agent is working to appear here."
        panelFooter={
          <div className="chat-panel-foot">
            <p>
              <span className={`chat-status${v.active ? ' is-live' : ''}`} data-testid="agent-training-status">
                {v.active ? 'Live — taking jobs' : v.configured ? 'Set up — waiting for Fixerity’s checks' : 'Still learning the basics'}
              </span>
            </p>
            {v.configured && !v.active && v.activation_blockers.length > 0 && (
              <>
                <p className="muted">Before your agent goes live:</p>
                <ul>
                  {v.activation_blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
                <p>
                  <Link href="/shop/onboarding">Send your licence and insurance documents</Link>
                </p>
              </>
            )}
          </div>
        }
      />
    </>
  );
}

export default function Page() {
  return (
    <Shell role="shop" title="Train your agent" wide>
      <Body />
    </Shell>
  );
}
