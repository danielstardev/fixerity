'use client';

import Image from 'next/image';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FxIcon } from './fx-icons';
import { Icon, Icon3D, type Icon3DName } from './icons';

/** 'fx' is the tradesperson dashboard's gold robot (design/Fixerity_Tradesperson_Dashboard_Final). */
type Bot = 'shop' | 'customer' | 'fx';
import { ErrorBox } from './ui';
import '@/app/agent-chat.css';

export interface ChatMessage {
  message_id: string;
  author: 'user' | 'agent';
  body: string;
  created_at: string;
}

/** Minimal typing for the browser speech recogniser (Chrome, Edge, Safari). */
interface SpeechRec {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}
const speechCtor = (): (new () => SpeechRec) | null => {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

/**
 * A conversation with the user's agent: typed or spoken. The page owns the data; this component
 * only shows it and hands back what the user said.
 */
export function AgentChat({
  greeting,
  messages,
  suggestions = [],
  busy,
  error,
  onSend,
  placeholder,
  panelTitle,
  panelIcon,
  panelItems = [],
  panelEmpty,
  panelFooter,
  embedded = false,
  bot = 'shop',
  userInitial,
  sendLabel = 'Send',
  sendIcon = 'arrow',
}: {
  greeting: string;
  messages: ChatMessage[];
  /** one-tap answers to the agent's current question */
  suggestions?: string[];
  busy: boolean;
  error: Error | null;
  onSend: (text: string) => void;
  placeholder: string;
  panelTitle?: string;
  panelIcon?: Icon3DName;
  panelItems?: { label: string; value: string }[];
  panelEmpty?: string;
  panelFooter?: ReactNode;
  /** inside the dashboard's agent card: a short conversation box and the composer, no side panel */
  embedded?: boolean;
  /** whose agent is speaking: its robot is the avatar on every agent message */
  bot?: Bot;
  /** shown in the user's own avatar instead of the person icon */
  userInitial?: string;
  /** text of the send button (the customer dashboard calls the first send "Find a pro") */
  sendLabel?: string;
  /** 'plane' draws the outline paper plane before the label instead of the arrow after it */
  sendIcon?: 'arrow' | 'plane';
}) {
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const rec = useRef<SpeechRec | null>(null);
  const base = useRef('');
  const end = useRef<HTMLDivElement | null>(null);
  const log = useRef<HTMLDivElement | null>(null);

  useEffect(() => setCanSpeak(speechCtor() !== null), []);
  // whether the reader is at (or near) the newest message; if not, new messages do not pull the log down
  const nearEnd = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const failed = useRef<string | null>(null);
  useEffect(() => {
    if (busy) return;
    // a send that failed gives the words back to the box, so nothing typed is lost
    if (error && pending !== null) failed.current = pending;
    setPending(null);
  }, [busy, messages.length]);
  useEffect(() => {
    if (failed.current === null) return;
    const back = failed.current;
    failed.current = null;
    setText((now) => (now.trim() ? now : back));
  }, [pending]);
  useEffect(() => {
    // Show the newest message when the reader is already at the end or has just sent one. The conversation
    // box itself is scrolled; on a full page the page follows too, but inside the dashboard card or a dialog
    // only the box moves. A reader who has scrolled up keeps their place and gets a "New messages" button.
    const el = log.current;
    if (el && (nearEnd.current || pending !== null)) {
      el.scrollTop = el.scrollHeight;
      nearEnd.current = true;
      setUnseen(false);
      if (!embedded && !el.closest('dialog')) end.current?.scrollIntoView({ block: 'nearest' });
    } else if (el) setUnseen(true);
  }, [messages.length, pending, busy, embedded]);
  useEffect(() => () => rec.current?.stop(), []);

  const send = (value: string) => {
    const v = value.trim();
    if (!v || busy) return;
    rec.current?.stop();
    setPending(v);
    setText('');
    onSend(v);
  };

  const toggleMic = () => {
    if (listening) return rec.current?.stop();
    const Ctor = speechCtor();
    if (!Ctor) return;
    const r = new Ctor();
    r.lang = 'en-US';
    r.interimResults = true;
    r.continuous = true;
    base.current = text ? `${text.trim()} ` : '';
    r.onresult = (e) => {
      let said = '';
      for (let i = 0; i < e.results.length; i++) said += e.results[i]![0]!.transcript;
      setText(base.current + said);
    };
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  };

  return (
    <div className={`chat${embedded ? ' is-embedded' : ''}`}>
      <section className="chat-main" aria-label="Conversation with your agent">
        <div
          ref={log}
          className="chat-log"
          data-testid="agent-log"
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget;
            nearEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
            if (nearEnd.current) setUnseen(false);
          }}
        >
          <Bubble author="agent" body={greeting} embedded={embedded} bot={bot} />
          {messages.map((m) => (
            <Bubble key={m.message_id} author={m.author} body={m.body} testid={`agent-message-${m.author}`} embedded={embedded} bot={bot} userInitial={userInitial} />
          ))}
          {pending && <Bubble author="user" body={pending} embedded={embedded} bot={bot} userInitial={userInitial} />}
          {busy && (
            <div className="chat-row chat-row-agent" data-testid="agent-thinking">
              <AgentAvatar embedded={embedded} bot={bot} />
              <div className="chat-bubble chat-typing" aria-label="Your agent is thinking">
                <i />
                <i />
                <i />
              </div>
            </div>
          )}
          <div ref={end} />
        </div>
        {unseen && (
          <button
            type="button"
            className="chat-new"
            onClick={() => {
              if (log.current) log.current.scrollTop = log.current.scrollHeight;
              setUnseen(false);
            }}
          >
            New messages ↓
          </button>
        )}
        <ErrorBox error={error} />
        {suggestions.length > 0 && !busy && (
          <div className="chat-suggestions" data-testid="agent-suggestions">
            {suggestions.map((s, i) => (
              <button key={s} type="button" className="chat-chip" onClick={() => send(s)} data-testid={`agent-suggestion-${i}`}>
                {s}
              </button>
            ))}
          </div>
        )}
        <form
          className="chat-compose"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
          }}
        >
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter makes a new line; Enter that confirms an input-method choice does neither
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(text);
              }
            }}
            maxLength={2000}
            rows={embedded ? 1 : 2}
            placeholder={listening ? 'Listening… speak now' : placeholder}
            aria-label="Message to your agent"
            data-testid="agent-input"
          />
          {canSpeak && (
            <button type="button" className={`chat-mic${listening ? ' is-on' : ''}`} onClick={toggleMic} aria-pressed={listening} aria-label={listening ? 'Stop listening' : 'Speak to your agent'} title={listening ? 'Stop listening' : 'Speak instead of typing'} data-testid="agent-mic">
              <Icon name="mic" size={22} />
            </button>
          )}
          <button type="submit" className="chat-send" disabled={busy || !text.trim()} data-testid="agent-send">
            {sendIcon === 'plane' && <FxIcon name="send" size={20} />}
            {sendLabel}
            {sendIcon === 'arrow' && <Icon name="arrow-right" size={18} />}
          </button>
        </form>
      </section>

      {!embedded && panelTitle && panelIcon && (
        <aside className="chat-panel" data-testid="agent-panel">
          <h2>
            <Icon3D name={panelIcon} size={34} />
            {panelTitle}
          </h2>
          {panelItems.length === 0 ? (
            <p className="muted">{panelEmpty}</p>
          ) : (
            <dl>
              {panelItems.map((r, i) => (
                <div key={`${r.label}-${i}`}>
                  <dt>{r.label}</dt>
                  <dd>{r.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {panelFooter}
        </aside>
      )}
    </div>
  );
}

/** The agent's face: the same robot as on the dashboard, wherever the conversation is shown. */
function AgentAvatar({ bot = 'shop' }: { embedded?: boolean; bot?: Bot }) {
  return (
    <span className="chat-avatar is-bot">
      {bot === 'fx' ? (
        <Image src="/dash/fx/fixerity-robot-avatar.png" alt="" width={705} height={545} sizes="44px" />
      ) : bot === 'customer' ? (
        <Image src="/dash/gold/bot-customer.webp" alt="" width={838} height={833} sizes="44px" />
      ) : (
        <Image src="/dash/gold/bot-tradesperson.webp" alt="" width={599} height={834} sizes="44px" />
      )}
    </span>
  );
}

function Bubble({ author, body, testid, embedded, bot, userInitial }: { author: 'user' | 'agent'; body: string; testid?: string; embedded?: boolean; bot?: Bot; userInitial?: string }) {
  return (
    <div className={`chat-row chat-row-${author}`} data-testid={testid}>
      {author === 'agent' && <AgentAvatar bot={bot} />}
      <div className="chat-bubble">{body}</div>
      {author === 'user' && embedded && (
        <span className="chat-avatar is-user" aria-hidden="true">
          {userInitial ?? <Icon name="user" size={20} />}
        </span>
      )}
    </div>
  );
}
