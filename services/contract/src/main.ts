import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { contractAgent } from './handler.js';

loadEnv();
await runAgent(contractAgent);
