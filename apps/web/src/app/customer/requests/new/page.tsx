'use client';

import { useState } from 'react';
import { AgentChat } from '@/components/agent-chat';
import { ErrorBox, Loading, Shell, toCents } from '@/components/ui';
import { api, uploadFile, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

/** The mock geocoder's fixture addresses (services/api/src/lib/geocoder.ts). Fictional. */
const FIXTURES = ['100 Demo Way, Seattle, WA 98101', '200 Sample Ave, Bellevue, WA 98004', '300 Example St, Tacoma, WA 98402', '400 Fixture Rd, Redmond, WA 98052'];
const MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

function ManualForm() {
  const [description, setDescription] = useState('');
  const [address, setAddress] = useState('');
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [budget, setBudget] = useState('');
  const [urgency, setUrgency] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const act = useAction();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const body: Json = { raw_description: description, location: { address } };
    if (lat !== '' || lng !== '') {
      if (lat === '' || lng === '' || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) return setLocalError('Enter both latitude and longitude, or neither.');
      body.location.lat = Number(lat);
      body.location.lng = Number(lng);
    }
    if (start || end) {
      if (!start || !end) return setLocalError('Enter both the start and end of your time window, or neither.');
      body.availability_window = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    }
    if (budget) {
      const c = toCents(budget);
      if (c === null || c <= 0) return setLocalError('Budget must be a dollar amount like 250 or 250.00.');
      body.budget_ceiling_cents = c;
    }
    if (urgency) body.urgency_tier = urgency;
    if (files.length > 3) return setLocalError('At most 3 attachments.');
    const bad = files.find((f) => !MIME.includes(f.type) || f.size > 5 * 1024 * 1024);
    if (bad) return setLocalError(`${bad.name}: only JPEG, PNG, WebP or PDF up to 5 MB.`);
    void act.run(async () => {
      if (files.length) {
        const ids: string[] = [];
        for (const f of files) ids.push(await uploadFile(f, 'INTAKE_MEDIA'));
        body.media_attachments = ids;
      }
      const created = await api.createIntent(body);
      window.location.assign(`/customer/requests/${created.jsr_id}`);
    });
  };

  return (
    <form className="card" onSubmit={submit}>
      <label htmlFor="desc">What needs doing? (up to 500 characters)</label>
      <textarea id="desc" required maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} data-testid="request-description" placeholder="My kitchen sink is leaking" />
      <p className="muted">Do not include phone numbers or emails; they are removed before the text is classified.</p>

      <label htmlFor="addr">Service address</label>
      <input id="addr" type="text" required value={address} onChange={(e) => setAddress(e.target.value)} data-testid="request-address" />
      <div className="row muted">
        Demo addresses:
        {FIXTURES.map((a, i) => (
          <button key={a} type="button" className="secondary" onClick={() => setAddress(a)} data-testid={`request-address-fixture-${i}`}>
            {a}
          </button>
        ))}
      </div>
      <div className="grid">
        <div>
          <label>Latitude (optional)</label>
          <input type="text" value={lat} onChange={(e) => setLat(e.target.value)} data-testid="request-lat" />
        </div>
        <div>
          <label>Longitude (optional)</label>
          <input type="text" value={lng} onChange={(e) => setLng(e.target.value)} data-testid="request-lng" />
        </div>
      </div>
      <p className="muted">Other addresses need a ZIP code plus coordinates inside the service area (this demo uses a mock geocoder).</p>

      <div className="grid">
        <div>
          <label>Earliest time you are available (optional)</label>
          <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} data-testid="request-window-start" />
        </div>
        <div>
          <label>Latest time (optional)</label>
          <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} data-testid="request-window-end" />
        </div>
        <div>
          <label>Budget ceiling in dollars (optional)</label>
          <input type="text" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} data-testid="request-budget" />
        </div>
        <div>
          <label>Urgency (optional)</label>
          <select value={urgency} onChange={(e) => setUrgency(e.target.value)} data-testid="request-urgency">
            <option value="">Let Fixerity infer it from my description</option>
            <option value="T1">Within 24 hours</option>
            <option value="T2">In 24–48 hours</option>
            <option value="T3">In 48–72 hours</option>
          </select>
        </div>
      </div>

      <label>Photos or documents (optional, up to 3; JPEG, PNG, WebP or PDF, 5 MB each)</label>
      <input type="file" multiple accept={MIME.join(',')} onChange={(e) => setFiles(Array.from(e.target.files ?? []))} data-testid="request-files" />

      {localError && (
        <div className="error" data-testid="request-local-error">
          {localError}
        </div>
      )}
      <ErrorBox error={act.error} />
      <p>
        <button type="submit" disabled={act.busy} data-testid="request-submit">
          {act.busy ? 'Submitting…' : 'Submit request'}
        </button>
      </p>
    </form>
  );
}

/**
 * The customer tells their agent what they need and what they insist on. The agent asks only for
 * what is missing, files the request itself and goes looking; the form below is a fallback.
 */
function Body() {
  const view = useApi(() => api.customerBrief(), []);
  const act = useAction();
  const v = view.data;
  if (!v) return view.loading ? <Loading what="Waking your agent" /> : <ErrorBox error={view.error} retry={view.reload} />;

  const send = (text: string) =>
    void act
      .run(async () => {
        const r = await api.briefCustomerAgent(text);
        // The agent has everything: it filed the request and started the search.
        if (r.jsr_id) window.location.assign(`/customer/requests/${r.jsr_id}`);
      })
      .then(view.reload);

  return (
    <>
      <p className="chat-lead">
        Tell your agent what you need and what matters to you — type it, or press the microphone and say it. It checks with the agents of the pros near you and comes back with the best match and a firm price. Nothing is booked until you say yes.
      </p>
      <AgentChat
        bot="customer"
        greeting={v.greeting}
        messages={v.messages}
        suggestions={v.suggestions}
        busy={act.busy}
        error={act.error}
        onSend={send}
        placeholder="For example: My kitchen sink is leaking. Budget $300. I want someone rated at least 4.5."
        panelTitle="What your agent understood"
        panelIcon="checklist"
        panelItems={v.understood}
        panelEmpty="Nothing yet. As you talk, what your agent will look for appears here."
      />
      <details className="chat-manual" data-testid="request-manual">
        <summary>Prefer a form? Fill in the details yourself</summary>
        <ManualForm />
      </details>
    </>
  );
}

export default function Page() {
  return (
    <Shell role="customer" title="Ask your agent" wide>
      <Body />
    </Shell>
  );
}
