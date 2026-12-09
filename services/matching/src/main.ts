import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { resolveAvailability, runMatching } from '@fixerity/domain';
import { matchingAgent } from './handler.js';

loadEnv();
// Warm-up: load timezone data and JIT the scoring path before the first real request arrives.
const day = [{ start: '00:00', end: '24:00' }];
resolveAvailability({ timezone: 'America/Los_Angeles', weekly: { mon: day, tue: day, wed: day, thu: day, fri: day, sat: day, sun: day }, overrides: [] }, 'T2', new Date(), { durationHours: 1.5 });
runMatching({ jsrId: 'warm-up', category: 'General', subType: 'handyman_small', urgencyTier: 'T2', complexity: 'LOW', estimatedValueCents: 10000 }, []);
await runAgent(matchingAgent);
