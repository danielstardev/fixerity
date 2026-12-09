'use client';

import { useState } from 'react';
import { DateTime, Empty, ErrorBox, Shell } from '@/components/ui';
import { api, type Json } from '@/lib/api';
import { useAction, useApi } from '@/lib/hooks';

/** Demo-only tools, kept away from the dashboard so day-to-day work never sits next to a button that moves time. */
function Body() {
  const clock = useApi(() => api.clock(), [], { pollMs: 5000 });
  const act = useAction();
  const [hours, setHours] = useState('72');
  const [ticks, setTicks] = useState<Json | null>(null);
  if (clock.data && !clock.data.demo_controls) return <Empty>Demo tools are switched off on this server.</Empty>;
  return (
    <div className="card" data-testid="demo-controls">
      <h2>Demo clock</h2>
      <div className="warn">
        These tools exist for demonstrations only. Moving the clock affects every request, proposal and job in the system: open proposals can expire, jobs can be rated automatically and payments can settle.
      </div>
      <ErrorBox error={clock.error} retry={clock.reload} />
      {clock.data && (
        <p>
          Application clock: <strong data-testid="clock-now"><DateTime value={clock.data.now} /></strong> (offset <span data-testid="clock-offset-hours">{(clock.data.offset_ms / 3_600_000).toFixed(2)}</span> hours)
        </p>
      )}
      <div className="row">
        <input type="number" min={0.01} step="any" style={{ width: 110 }} value={hours} onChange={(e) => setHours(e.target.value)} aria-label="Hours to advance" data-testid="clock-advance-hours" />
        <button disabled={act.busy || !(Number(hours) > 0)} onClick={() => void act.run(() => api.advanceClock(Number(hours))).then(clock.reload)} data-testid="clock-advance-submit">
          Advance clock by hours
        </button>
        <button className="secondary" disabled={act.busy} onClick={() => void act.run(() => api.resetClock()).then(clock.reload)} data-testid="clock-reset">
          Reset clock
        </button>
        <button disabled={act.busy} onClick={() => void act.run(async () => setTicks((await api.runTimers()).results))} data-testid="run-timers">
          Run background timers now
        </button>
      </div>
      <p className="muted">Advancing the clock lets time-based steps (24-hour rating window, 72-hour settlement delay) be shown without waiting. “Run background timers now” makes the system do its scheduled checks immediately.</p>
      <ErrorBox error={act.error} />
      {ticks && <pre data-testid="run-timers-result">{JSON.stringify(ticks, null, 2)}</pre>}
    </div>
  );
}

export default function Page() {
  return (
    <Shell role="ops" title="Demo tools">
      <Body />
    </Shell>
  );
}
