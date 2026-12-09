'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FxIcon } from '@/components/fx-icons';
import { DateTime, Empty, ErrorBox, KV, Loading, Money, Shell, StatusBadge } from '@/components/ui';
import { api } from '@/lib/api';
import { useAction, useApi, useSession } from '@/lib/hooks';
import { EMPTY_CARD, TEST_CARDS, checkCard, formatCardNumber, formatExpiry, sampleFor, type CardField, type CardForm } from '@/lib/test-cards';
import '@/app/fx-customer.css';
import '@/app/fx-payments.css';

function Receipt({ id }: { id: string }) {
  const q = useApi(() => api.receipt(id), [id]);
  if (q.loading && !q.data) return <Loading what="Loading receipt" />;
  if (!q.data) return <ErrorBox error={q.error} retry={q.reload} />;
  const r = q.data;
  return (
    <div className="card" data-testid="receipt">
      <h3>Receipt {r.is_final ? '' : '(not final yet)'}</h3>
      <KV
        rows={[
          ['Shop', r.payment.shop_business_name],
          ['Payment status', <StatusBadge key="s" status={r.payment.status} testid="receipt-status" />],
          ['Card hold (authorization)', <Money key="a" cents={r.payment.amount_authorized_cents} />],
          ['Charged', <strong key="c" data-testid="receipt-charged"><Money cents={r.charged_cents} /></strong>],
        ]}
      />
      {!r.is_final && <p className="muted">A card hold is not a charge. The final amount appears here once the payment is captured.</p>}
      {r.invoice && (
        <table>
          <tbody>
            {(r.invoice.line_items as { description: string; amount_cents: number }[]).map((l, i) => (
              <tr key={i}>
                <td>{l.description}</td>
                <td>
                  <Money cents={l.amount_cents} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3>Ledger</h3>
      {r.ledger.length === 0 ? (
        <Empty>No ledger entries yet.</Empty>
      ) : (
        <table data-testid="receipt-ledger">
          <tbody>
            {r.ledger.map((e, i) => (
              <tr key={i}>
                <td>
                  <DateTime value={e.created_at} />
                </td>
                <td>{e.entry_type}</td>
                <td>
                  <Money cents={e.amount_cents} />
                </td>
                <td>{e.memo}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const FIELD_ORDER: CardField[] = ['name', 'number', 'expiry', 'cvc', 'zip'];

/**
 * Card entry for the demo gateway. What is typed is checked in the browser only (lib/test-cards.ts): a
 * recognised test card becomes its test token and only that token name goes to the API. Nothing else is
 * sent or stored, and any card that is not a test card is refused.
 */
function AddCard({ busy, onAdd }: { busy: boolean; onAdd: (fixture: string, last4: string) => Promise<boolean> }) {
  const { me } = useSession();
  const [f, setF] = useState<CardForm>(EMPTY_CARD);
  const [errors, setErrors] = useState<Partial<Record<CardField, string>>>({});
  const refs = useRef<Partial<Record<CardField, HTMLInputElement | null>>>({});
  const set = (k: CardField, v: string): void => {
    setF((x) => ({ ...x, [k]: v }));
    if (errors[k]) setErrors((e) => ({ ...e, [k]: undefined }));
  };
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const r = checkCard(f, new Date());
    if (!r.ok) {
      setErrors(r.errors);
      const first = FIELD_ORDER.find((k) => r.errors[k]);
      if (first) refs.current[first]?.focus();
      return;
    }
    setErrors({});
    if (await onAdd(r.fixture, r.last4)) setF(EMPTY_CARD);
  };
  const field = (k: CardField, label: string, props: { placeholder: string; inputMode?: 'numeric' | 'text'; maxLength: number; format?: (s: string) => string; className?: string }) => (
    <div className={`fp-field${props.className ? ` ${props.className}` : ''}`}>
      <label htmlFor={`card-${k}`}>{label}</label>
      <input
        id={`card-${k}`}
        ref={(el) => {
          refs.current[k] = el;
        }}
        type="text"
        // real saved cards must not be offered here: this form accepts test cards only
        autoComplete="off"
        inputMode={props.inputMode ?? 'text'}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        value={f[k]}
        onChange={(e) => set(k, props.format ? props.format(e.target.value) : e.target.value)}
        aria-invalid={errors[k] ? true : undefined}
        aria-describedby={errors[k] ? `card-${k}-error` : undefined}
        data-testid={`card-${k}`}
      />
      {errors[k] && (
        <p className="fp-error" id={`card-${k}-error`} role="alert" data-testid={`card-${k}-error`}>
          {errors[k]}
        </p>
      )}
    </div>
  );
  return (
    <div className="fp-add">
      <form className="fp-form" onSubmit={(e) => void submit(e)} noValidate data-testid="card-form">
        <h3>Add a card</h3>
        {field('name', 'Name on card', { placeholder: 'Name as printed on the card', maxLength: 80, className: 'fp-wide' })}
        {field('number', 'Card number', { placeholder: '1234 1234 1234 1234', inputMode: 'numeric', maxLength: 19, format: formatCardNumber, className: 'fp-wide' })}
        {field('expiry', 'Expiry date', { placeholder: 'MM/YY', inputMode: 'numeric', maxLength: 5, format: formatExpiry })}
        {field('cvc', 'Security code', { placeholder: 'CVC', inputMode: 'numeric', maxLength: 4, format: (s) => s.replace(/\D/g, '') })}
        {field('zip', 'ZIP code', { placeholder: '98101', inputMode: 'numeric', maxLength: 5, format: (s) => s.replace(/\D/g, ''), className: 'fp-zip' })}
        <div className="fp-submit">
          <button type="submit" className="fc-gold" disabled={busy} data-testid="card-save">
            <FxIcon name="card" size={20} /> {busy ? 'Saving…' : 'Save card'}
          </button>
          <small>The card you save becomes your default. You are not charged for saving it.</small>
        </div>
      </form>

      <aside className="fp-tests" aria-labelledby="fp-tests-title" data-testid="test-cards">
        <h3 id="fp-tests-title">
          <FxIcon name="flask" size={20} /> Test cards for this demo
        </h3>
        <p>Use any future expiry date, any 3-digit security code and any 5-digit ZIP code. Each card makes the booking behave differently.</p>
        <ul className="fp-test-list">
          {TEST_CARDS.map((c, i) => (
            <li key={c.fixture}>
              <div>
                <code>{formatCardNumber(c.number)}</code>
                <b>{c.title}</b>
                {i === 0 && <span className="fp-first">Start with this one</span>}
                <small>{c.outcome}</small>
              </div>
              <button
                type="button"
                className="fp-small"
                onClick={() => {
                  setF(sampleFor(c, me?.identity.display_name ?? 'Demo Customer', new Date()));
                  setErrors({});
                  refs.current.number?.focus();
                }}
                data-testid={`test-card-${c.fixture}`}
              >
                Fill in
              </button>
            </li>
          ))}
        </ul>
        <small>Real cards are refused. Card details are checked in your browser and are never sent or stored.</small>
      </aside>
    </div>
  );
}

function Methods() {
  const methods = useApi(() => api.paymentMethods(), []);
  const act = useAction();
  const [saved, setSaved] = useState<string | null>(null);
  // "?for=proposal": the customer came from a proposal that is waiting for a card
  const [forProposal, setForProposal] = useState(false);
  useEffect(() => setForProposal(new URLSearchParams(window.location.search).get('for') === 'proposal'), []);
  const m = methods.data;
  const hasCard = !!m?.items.some((x) => x.is_default);
  const about = (last4: string | null): string | null => (m?.demo_mode ? (TEST_CARDS.find((c) => c.number.endsWith(last4 ?? '-'))?.title ?? null) : null);
  const change = (fn: () => Promise<unknown>): void => {
    setSaved(null);
    void act.run(fn).then(methods.reload);
  };
  return (
    <section className="fp-card" aria-labelledby="fp-title" data-testid="payment-methods">
      <div>
        <h2 id="fp-title">Payment methods</h2>
        <p className="fp-lead">You need a saved card before you can approve a proposal. Saving a card does not charge it.</p>
      </div>

      <ol className="fp-steps" aria-label="How paying works">
        <li data-done={hasCard} data-testid="pay-step-card">
          <i>{hasCard ? <FxIcon name="check" size={18} /> : 1}</i>
          <strong>Save a card</strong>
          <span>{hasCard ? 'Done. Your default card is used for new bookings.' : 'Add it below. It becomes your default card.'}</span>
        </li>
        <li>
          <i>2</i>
          <strong>Approve a proposal</strong>
          <span>Once you and the pro both confirm, a hold for the price ceiling is placed on the card. A hold is not a charge.</span>
        </li>
        <li>
          <i>3</i>
          <strong>Pay when the job is done</strong>
          <span>You are charged the final invoice, never more than the ceiling. The rest of the hold is released.</span>
        </li>
      </ol>

      {methods.loading && !m && <Loading />}
      <ErrorBox error={methods.error} retry={methods.reload} />

      {m && saved && hasCard && (
        <div className="fp-note" data-tone="done" role="status" data-testid="card-saved">
          <FxIcon name="check-circle" size={22} />
          <div>
            <strong>Card ending {saved} saved as your default.</strong>
            {forProposal ? 'Your proposal is still waiting for your approval.' : 'You can now approve proposals from your dashboard.'}
          </div>
          <Link href="/customer/dashboard" className="fc-gold" data-testid="card-saved-back">
            {forProposal ? 'Back to your proposal' : 'Go to dashboard'} <FxIcon name="arrow-right" size={18} />
          </Link>
        </div>
      )}
      {m && forProposal && !hasCard && (
        <div className="fp-note" role="status" data-testid="card-needed">
          <FxIcon name="card" size={22} />
          <div>
            <strong>Your proposal is waiting for a card.</strong>
            Save one below, then go back to approve. Nothing is booked or held until you approve.
          </div>
        </div>
      )}

      {m && (
        <>
          <div>
            <h3>Your cards</h3>
            {m.items.length === 0 ? (
              <p className="fp-empty" data-testid="empty">
                No card saved yet.
              </p>
            ) : (
              <ul className="fp-methods" data-testid="methods-table">
                {m.items.map((x) => (
                  <li key={x.payment_method_id} data-default={x.is_default} data-testid={`method-row-${x.last4}`}>
                    <span className="fp-chip" aria-hidden="true">
                      <FxIcon name="card" size={20} />
                    </span>
                    <div className="fp-method-text">
                      <strong>
                        {x.brand === 'test' || !x.brand ? 'Test card' : x.brand[0]!.toUpperCase() + x.brand.slice(1)} •••• {x.last4}
                      </strong>
                      <small>
                        {about(x.last4) ? `${about(x.last4)} · ` : ''}Added <DateTime value={x.created_at} />
                      </small>
                    </div>
                    {x.is_default && (
                      <span className="fp-default" data-testid="method-default">
                        Default
                      </span>
                    )}
                    <div className="fp-method-actions">
                      {!x.is_default && (
                        <button type="button" className="fp-small" disabled={act.busy} onClick={() => change(() => api.setDefaultMethod(x.payment_method_id))} data-testid="method-make-default">
                          Make default
                        </button>
                      )}
                      <button type="button" className="fp-small" disabled={act.busy} onClick={() => change(() => api.deleteMethod(x.payment_method_id))} data-testid="method-remove">
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <ErrorBox error={act.error} />

          {m.demo_mode ? (
            <>
              <AddCard
                busy={act.busy}
                onAdd={async (fixture, last4) => {
                  setSaved(null);
                  const r = await act.run(() => api.addFixtureMethod(fixture));
                  if (!r) return false;
                  methods.reload();
                  setSaved(last4);
                  return true;
                }}
              />
              <p className="fp-note" data-tone="plain" data-testid="payment-notice">
                <FxIcon name="shield-check" size={20} />
                <span>Demo mode: this is a fake payment gateway. No real money moves, and no card details are collected.</span>
              </p>
            </>
          ) : (
            <div className="fp-note" data-testid="stripe-not-built">
              <FxIcon name="card" size={22} />
              <div>
                <strong data-testid="payment-notice">{m.notice}</strong>
                Card entry with Stripe.js is not built into this screen yet. Add a method through the API (setup intent) or switch the server to the fake gateway.
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Body() {
  const payments = useApi(() => api.payments(), [], { pollMs: 5000 });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <Methods />

      <div className="card">
        <h2>Payments</h2>
        {payments.loading && !payments.data && <Loading />}
        <ErrorBox error={payments.error} retry={payments.reload} />
        {payments.data && payments.data.items.length === 0 && <Empty>No payments yet.</Empty>}
        {payments.data && payments.data.items.length > 0 && (
          <table data-testid="payments-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Shop</th>
                <th>Status</th>
                <th>Card hold</th>
                <th>Charged</th>
                <th>Job</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {payments.data.items.map((p) => (
                <tr key={p.payment_id} data-testid={`payment-row-${p.payment_id}`}>
                  <td>
                    <DateTime value={p.created_at} />
                  </td>
                  <td>{p.shop_business_name}</td>
                  <td>
                    <StatusBadge status={p.status} testid="payment-status" />
                  </td>
                  <td>
                    <Money cents={p.amount_authorized_cents} />
                  </td>
                  <td>
                    <Money cents={p.amount_captured_cents} />
                  </td>
                  <td>{p.job_id ? <Link href={`/customer/jobs/${p.job_id}`}>{p.job_status}</Link> : '—'}</td>
                  <td>
                    <button className="secondary" onClick={() => setOpen(open === p.payment_id ? null : p.payment_id)} data-testid="receipt-toggle">
                      {open === p.payment_id ? 'Hide receipt' : 'Receipt'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {open && <Receipt id={open} />}
      </div>
    </>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Payments">
      <Body />
    </Shell>
  );
}
