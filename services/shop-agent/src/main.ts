import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { shopAgent } from './handler.js';

loadEnv();
await runAgent(shopAgent);
