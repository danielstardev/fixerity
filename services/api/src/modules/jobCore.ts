import { TOPICS } from '@fixerity/contracts';
import { jobMachine, type JobEvent, type JobStatus } from '@fixerity/domain';
import type { Deps } from '../app.js';
import type { Ctx, Tx } from '../lib/db.js';
import { emit } from '../lib/events.js';

export interface JobRef {
  job_id: string;
  shop_id: string;
  customer_id: string;
  status: JobStatus;
}

/** Appends to the immutable lifecycle log and publishes job.lifecycle_event (partitioned by job id). */
export async function recordJobEvent(deps: Deps, tx: Tx, ctx: Ctx, job: JobRef, type: string, from: JobStatus | null, to: JobStatus, payload: Record<string, unknown> = {}): Promise<void> {
  const now = deps.clock.now();
  await tx.query('INSERT INTO job_lifecycle_events (job_id, event_type, from_status, to_status, actor_identity, actor_role, payload, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
    job.job_id, type, from, to, ctx.identityId, ctx.role, JSON.stringify(payload), now,
  ]);
  await emit(tx, ctx, now, { topic: TOPICS.JOB_LIFECYCLE_EVENT, type, key: job.job_id, payload: { job_id: job.job_id, shop_id: job.shop_id, from, to, ...payload } });
}

/** Moves a job through the state machine (throws InvalidTransitionError for anything not allowed). */
export async function transitionJob(deps: Deps, tx: Tx, ctx: Ctx, job: JobRef, event: JobEvent, payload: Record<string, unknown> = {}): Promise<JobStatus> {
  const to = jobMachine.next(job.status, event);
  await tx.query('UPDATE jobs SET status = $2, updated_at = $3, version = version + 1 WHERE job_id = $1', [job.job_id, to, deps.clock.now()]);
  await recordJobEvent(deps, tx, ctx, job, event, job.status, to, payload);
  return to;
}
