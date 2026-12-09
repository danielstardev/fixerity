import { describe, expect, it } from 'vitest';
import { matchingView, type MatchingInput } from './matching-view';

const T0 = '2026-12-07T10:00:00.000Z';
const base: MatchingInput = { pipeline: { stage: 'QUEUED_FOR_MATCHING', message: '' }, matching: null, proposals: [], job: null, current_proposal_id: null, clarification: null, can_retry: false, updated_at: T0, server_time: T0 };
const at = (stage: string, more: Partial<MatchingInput> = {}): MatchingInput => ({ ...base, ...more, pipeline: { stage, message: '' } });
const run = (available: boolean[]): MatchingInput['matching'] => ({ eligible_shops: available.length, candidates: available.map((a) => ({ available: a })) });
const states = (j: MatchingInput): string => matchingView(j).steps.map((s) => s.state[0]).join('');

describe('matchingView', () => {
  it('says the agents are talking only while a conversation is open and the proposal is still being prepared', () => {
    const open = at('AWAITING_PRICING', { matching: run([true, true, true]), talks: [{ status: 'DONE' }, { status: 'OPEN' }, { status: 'OPEN' }] });
    expect(matchingView(open)).toMatchObject({ phase: 'pricing', busy: true, talking: true, chip: 'Agents are talking' });
    const done = at('AWAITING_PRICING', { matching: run([true, true, true]), talks: [{ status: 'DONE' }, { status: 'DONE' }, { status: 'FAILED' }] });
    expect(matchingView(done)).toMatchObject({ talking: false, chip: 'Preparing your proposal' });
    // a request that has its proposal is not "talking", whatever is left open
    const later = at('PROPOSAL_PENDING', { matching: run([true]), proposals: [{}], current_proposal_id: 'p1', talks: [{ status: 'OPEN' }] });
    expect(matchingView(later)).toMatchObject({ phase: 'approval', talking: false, chip: 'Needs your approval' });
    expect(matchingView(at('AWAITING_PRICING', { matching: run([true]) })).talking).toBe(false);
  });

  it('a queued request is queued: Request done, Contact pending, nothing contacted', () => {
    const v = matchingView(at('QUEUED_FOR_MATCHING'));
    expect(v.phase).toBe('queued');
    expect(v.busy).toBe(true);
    expect(states(at('QUEUED_FOR_MATCHING'))).toBe('dntttt');
    expect(v.stale).toBe(false);
  });

  it('calls out a request that has sat in the queue for over a minute, from server times only', () => {
    expect(matchingView(at('QUEUED_FOR_MATCHING', { server_time: '2026-12-07T10:00:59.000Z' })).stale).toBe(false);
    expect(matchingView(at('QUEUED_FOR_MATCHING', { server_time: '2026-12-07T10:02:00.000Z' })).stale).toBe(true);
    // only the queue can be stale: a search that is running is not
    expect(matchingView(at('MATCHING', { server_time: '2026-12-07T11:00:00.000Z' })).stale).toBe(false);
  });

  it('waiting for the customer is calm: no busy motion while the agent needs details or an approval', () => {
    expect(matchingView(at('CLARIFYING')).busy).toBe(false);
    expect(matchingView(at('CLARIFYING')).phase).toBe('needs-details');
    expect(states(at('CLARIFYING'))).toBe('nttttt');
    const approval = at('PROPOSAL_PENDING', { matching: run([true]), proposals: [{}], current_proposal_id: 'p1' });
    expect(matchingView(approval).busy).toBe(false);
    expect(states(approval)).toBe('ddddnt');
  });

  it('never shows qualification or comparison before the server reports matches and a proposal', () => {
    expect(states(at('MATCHING'))).toBe('dntttt');
    expect(states(at('AWAITING_PRICING', { matching: run([false, false]) }))).toBe('ddnttt');
    expect(states(at('AWAITING_PRICING', { matching: run([true, false]) }))).toBe('dddntt');
    expect(matchingView(at('AWAITING_PRICING', { matching: run([true]) })).phase).toBe('pricing');
  });

  it('approval is not booking, and booking is only confirmed when the job exists', () => {
    const confirmed = at('AWAITING_SHOP', { matching: run([true]), proposals: [{}] });
    expect(matchingView(confirmed).phase).toBe('booking');
    expect(states(confirmed)).toBe('dddddn');
    const booked = at('ACTIVATED', { matching: run([true]), proposals: [{}], job: { job_id: 'j1' } });
    expect(matchingView(booked).phase).toBe('booked');
    expect(matchingView(booked).busy).toBe(false);
    expect(states(booked)).toBe('dddddd');
  });

  it('stops on failure states and marks the step that could not complete', () => {
    const none = at('NO_MATCH', { matching: run([]), can_retry: true });
    expect(matchingView(none).phase).toBe('stuck');
    expect(matchingView(none).busy).toBe(false);
    expect(states(none)).toBe('ddsttt');
    expect(matchingView(at('PAYMENT_FAILED', { matching: run([true]), proposals: [{}] })).busy).toBe(false);
    expect(matchingView(at('CANCELLED')).phase).toBe('closed');
  });

  it('gives the same answer for the same snapshot (a poll never moves a stage on its own)', () => {
    const j = at('MATCHING');
    expect(matchingView(j)).toEqual(matchingView({ ...j }));
  });
});
