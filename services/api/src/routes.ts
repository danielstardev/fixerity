import type { FastifyInstance } from 'fastify';
import type { Deps } from './app.js';
import { registerAgentTalkRoutes } from './modules/agentTalk.js';
import { registerAuthRoutes } from './modules/auth.js';
import { registerIntakeRoutes } from './modules/intake.js';
import { registerJobRoutes } from './modules/jobs.js';
import { registerMatchingRoutes } from './modules/matching.js';
import { registerPaymentRoutes } from './modules/payments.js';
import { registerPricingRoutes } from './modules/pricing.js';
import { registerProposalRoutes } from './modules/proposals.js';
import { registerSasRoutes } from './modules/sas.js';
import { registerSystemRoutes } from './modules/system.js';
import { registerTalkRoutes } from './modules/talks.js';

export function registerRoutes(app: FastifyInstance, deps: Deps): void {
  registerAuthRoutes(app, deps);
  registerSasRoutes(app, deps);
  registerIntakeRoutes(app, deps);
  registerMatchingRoutes(app, deps);
  registerPricingRoutes(app, deps);
  registerProposalRoutes(app, deps);
  registerPaymentRoutes(app, deps);
  registerJobRoutes(app, deps);
  registerSystemRoutes(app, deps);
  registerAgentTalkRoutes(app, deps);
  registerTalkRoutes(app, deps);
}
