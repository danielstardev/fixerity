'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CATEGORIES } from '@fixerity/domain';
import { Icon3D } from './icons';
import { DateTime, Empty, ErrorBox, Loading, StatusBadge } from './ui';
import '@/app/verification.css';
import { api, uploadFile } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

const KIND_LABEL: Record<string, string> = { LICENSE: 'License', INSURANCE: 'Insurance certificate', OTHER: 'Other' };
const ACCEPT = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
const MAX_BYTES = 5 * 1024 * 1024;
const fileSize = (n: number): string => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * The verification steps of a shop (payout account, documents, activation). Shown on the Verification
 * page and in the dashboard dialog; the same component, so both always agree.
 */
export function VerificationSteps({ onTrain }: { onTrain?: () => void } = {}) {
  const agent = useApi(() => api.shopAgent(), [], { pollMs: 6000 });
  const docs = useApi(() => api.shopDocuments(), []);
  const act = useAction();
  const [kind, setKind] = useState('LICENSE');
  const [category, setCategory] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const pick = (f: File | null): void => {
    if (!f) return;
    if (!ACCEPT.includes(f.type)) return setFileError('That file type is not accepted. Use a PDF, JPG, PNG or WebP file.');
    if (f.size > MAX_BYTES) return setFileError(`That file is ${fileSize(f.size)}. The limit is 5 MB.`);
    setFileError(null);
    setFile(f);
  };
  const [requested, setRequested] = useState<string | null>(null);
  const a = agent.data;
  if (agent.loading && !a) return <Loading />;
  if (!a) return <ErrorBox error={agent.error} retry={agent.reload} />;
  const linked = a.agent?.payout_account_linked ?? false;
  const done = (ok: boolean) => <StatusBadge status={ok ? 'DONE' : 'TO DO'} />;

  return (
    <>
      <ErrorBox error={agent.error} retry={agent.reload} />
      <div className="notice">
        Activation is carried out by Fixerity Operations (concierge onboarding) after they validate your documents and payout account. You cannot activate or verify your own shop.
      </div>

      <div className="card" data-testid="onboarding-step-agent">
        <h2>1. Train your agent {done(a.configured)}</h2>
        <p>Tell your agent how you work in your own words; it sets up its own rules.</p>
        {onTrain ? (
          <button type="button" className="secondary" onClick={onTrain} data-testid="onboarding-agent-link">
            {a.configured ? 'Talk to your agent' : 'Start talking to your agent'}
          </button>
        ) : (
          <Link href="/shop/agent" data-testid="onboarding-agent-link">
            {a.configured ? 'Talk to your agent' : 'Start talking to your agent'}
          </Link>
        )}
      </div>

      <div className="card" data-testid="onboarding-step-payout">
        <h2>2. Link a payout account {done(linked)}</h2>
        <p className="muted">Bank details are held by the payment processor, never by Fixerity. In demo mode a fictional test account reference is created.</p>
        {linked ? (
          <p>
            Payout account linked. Verified by Operations: <StatusBadge status={a.shop.payout_account_verified ? 'YES' : 'NOT YET'} testid="payout-verified" />
          </p>
        ) : (
          <button
            disabled={act.busy || !a.configured}
            onClick={() =>
              void act
                .run(async () => {
                  const r = await api.linkPayoutAccount();
                  if (r.onboarding_url) window.open(r.onboarding_url, '_blank', 'noopener');
                })
                .then(agent.reload)
            }
            data-testid="payout-link"
          >
            Link payout account
          </button>
        )}
        {!a.configured && <p className="muted">Set up your agent rules first.</p>}
      </div>

      <div className="card" data-testid="onboarding-step-documents">
        <h2>3. Submit license and insurance documents {done((docs.data?.items.length ?? 0) > 0)}</h2>
        <p>
          Documents verified by Operations: <StatusBadge status={a.shop.documents_verified ? 'YES' : 'NOT YET'} testid="documents-verified" />
        </p>
        <ErrorBox error={docs.error} retry={docs.reload} />
        {docs.data && docs.data.items.length === 0 && <p className="vdoc-none">Nothing submitted yet. Add your first document below.</p>}
        {docs.data && docs.data.items.length > 0 && (
          <ul className="vdoc-list" data-testid="documents-table">
            {docs.data.items.map((d) => (
              <li key={d.document_id}>
                <Icon3D name={d.kind === 'INSURANCE' ? 'shield' : 'document'} size={30} />
                <span className="vdoc-name">
                  <strong>{KIND_LABEL[d.kind] ?? d.kind}</strong>
                  <small>
                    {d.category ? `${d.category} · ` : ''}
                    <DateTime value={d.created_at} />
                  </small>
                </span>
                <StatusBadge status={d.status} />
              </li>
            ))}
          </ul>
        )}
        <form
          className="vdoc-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!file) return;
            void act
              .run(async () => {
                const object_id = await uploadFile(file, 'SHOP_DOCUMENT');
                await api.submitShopDocument({ kind, object_id, ...(kind === 'LICENSE' && category ? { category } : {}) });
                setFile(null);
              })
              .then(docs.reload);
          }}
        >
          <h3>Add a document</h3>
          <div className="vdoc-kinds" role="radiogroup" aria-label="Document type">
            {(['LICENSE', 'INSURANCE', 'OTHER'] as const).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={`vdoc-kind${kind === k ? ' is-on' : ''}`} onClick={() => setKind(k)} data-testid={`document-kind-${k}`}>
                <Icon3D name={k === 'INSURANCE' ? 'shield' : k === 'LICENSE' ? 'checklist' : 'document'} size={26} />
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
          {kind === 'LICENSE' && (
            <div className="vdoc-trade">
              <label htmlFor="vdoc-trade">Which trade is this license for?</label>
              <select id="vdoc-trade" value={category} onChange={(e) => setCategory(e.target.value)} data-testid="document-category">
                <option value="">Choose a trade</option>
                {CATEGORIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </div>
          )}
          <label
            className={`vdoc-drop${over ? ' is-over' : ''}${file ? ' has-file' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              pick(e.dataTransfer.files?.[0] ?? null);
            }}
          >
            <input
              type="file"
              className="sr-only"
              accept={ACCEPT.join(',')}
              onChange={(e) => {
                pick(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
              data-testid="document-file"
            />
            <Icon3D name="document" size={40} />
            {file ? (
              <span className="vdoc-drop-text">
                <strong data-testid="document-file-name">{file.name}</strong>
                <small>{fileSize(file.size)} · click to choose a different file</small>
              </span>
            ) : (
              <span className="vdoc-drop-text">
                <strong>
                  <u>Choose a file</u> or drop it here
                </strong>
                <small>PDF, JPG, PNG or WebP · up to 5 MB</small>
              </span>
            )}
          </label>
          {fileError && (
            <p className="vdoc-error" role="alert" data-testid="document-file-error">
              {fileError}
            </p>
          )}
          <div className="vdoc-actions">
            {file && (
              <button type="button" className="secondary" onClick={() => setFile(null)} disabled={act.busy}>
                Remove file
              </button>
            )}
            <button type="submit" disabled={act.busy || !file} data-testid="document-submit">
              {act.busy ? 'Uploading…' : 'Submit document'}
            </button>
          </div>
        </form>
      </div>

      <div className="card" data-testid="onboarding-step-activation">
        <h2>4. Request activation {done(a.agent?.active ?? false)}</h2>
        {a.agent?.active ? (
          <p data-testid="activation-active">Your agent is active.</p>
        ) : (
          <>
            <p>What still stands between you and activation:</p>
            {a.activation_blockers.length === 0 ? (
              <Empty>Nothing outstanding. Operations can activate your shop.</Empty>
            ) : (
              <ul data-testid="activation-blockers">
                {a.activation_blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            <button disabled={act.busy || !a.configured} onClick={() => void act.run(async () => setRequested((await api.requestActivation()).status)).then(agent.reload)} data-testid="request-activation">
              Ask Operations to review and activate
            </button>
            {requested && (
              <p className="notice" data-testid="activation-requested">
                Request status: {requested}. Operations will review your shop.
              </p>
            )}
          </>
        )}
      </div>
      <ErrorBox error={act.error} />
    </>
  );
}
