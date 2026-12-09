import { runAgent } from '@fixerity/agent-runtime';
import { loadEnv } from '@fixerity/db';
import { trustAgent } from './handler.js';

loadEnv();
await runAgent(trustAgent);
