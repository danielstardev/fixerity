import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { yieldAgent } from './handler.js';

loadEnv();
await runAgent(yieldAgent);
