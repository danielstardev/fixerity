import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { activationAgent } from './handler.js';

loadEnv();
await runAgent(activationAgent);
