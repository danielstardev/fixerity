import type { Deps } from './app.js';

/**
 * OpenAPI 3.1 document generated from the routes actually registered on the server, so it cannot
 * drift from the code. Each route is described in ROUTE_DOCS; a test fails if one is missing.
 * `source: true` marks endpoints taken from the v1.1 architecture document; everything else is an
 * implementation extension (documented separately, as the brief requires).
 */
type Auth = 'none' | 'customer' | 'shop' | 'ops' | 'any' | 'customer|shop' | 'service' | 'signature';
interface RouteDoc {
  summary: string;
  auth: Auth;
  tag: string;
  source?: boolean;
  demo?: boolean;
}
const d = (tag: string, auth: Auth, summary: string, extra: Partial<RouteDoc> = {}): RouteDoc => ({ tag, auth, summary, ...extra });
const S = { source: true };

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /health': d('system', 'none', 'Liveness probe'),
  'GET /ready': d('system', 'none', 'Readiness probe (PostgreSQL and Redis)'),
  'GET /openapi.json': d('system', 'none', 'This document'),

  'POST /v1/auth/register/customer': d('auth', 'none', 'Register a customer (local adapter)'),
  'POST /v1/auth/register/shop': d('auth', 'none', 'Register a shop and link its owner identity; the agent starts inactive'),
  'POST /v1/auth/login': d('auth', 'none', 'Sign in; returns a short-lived JWT'),
  'POST /v1/auth/refresh': d('auth', 'any', 'Exchange a valid token for a fresh one'),
  'GET /v1/me': d('auth', 'any', 'Caller identity, derived from the verified JWT'),
  'POST /v1/auth/forgot-password': d('auth', 'none', 'Send a reset link through the mail adapter'),
  'POST /v1/auth/reset-password': d('auth', 'none', 'Set a new password with a single-use token'),
  'GET /v1/dev/mailbox': d('demo', 'none', 'Read the local mail sink (reset links)', { demo: true }),

  'POST /v1/uploads': d('uploads', 'customer|shop', 'Create an owned media object and a signed PUT URL'),
  'PUT /v1/storage/object': d('uploads', 'signature', 'Upload bytes to a signed URL (MIME and size validated)'),
  'GET /v1/storage/object': d('uploads', 'signature', 'Download a private object from a signed URL'),
  'GET /v1/uploads/:id/url': d('uploads', 'any', 'Signed download link for an object you own (or Operations)'),

  'GET /v1/customer/agent/brief': d('customer', 'customer', 'The open conversation with your agent and what it has understood so far'),
  'POST /v1/customer/agent/brief': d('customer', 'customer', 'Tell your agent what you need in plain language; it files the request when it knows enough'),
  'GET /v1/intents/:jsr_id/brief': d('customer', 'customer', 'The conversation that produced a request'),
  'GET /v1/shop/agent/training': d('shop', 'shop', 'The training conversation with your agent and the rules it has learned'),
  'POST /v1/shop/agent/training': d('shop', 'shop', 'Tell your agent how you work in plain language; it updates its own rules and notes everything else it should know'),
  'DELETE /v1/shop/agent/knowledge/:knowledge_id': d('shop', 'shop', 'Remove something your agent noted about how you work'),
  'POST /v1/intents': d('customer', 'customer', 'Submit a request; the Customer Agent produces a Job Scope Record', S),
  'GET /v1/intents': d('customer', 'customer', 'List own requests'),
  'GET /v1/intents/:jsr_id': d('customer', 'customer', 'Request with pipeline progress, clarification and the top three candidates', S),
  'DELETE /v1/intents/:jsr_id': d('customer', 'customer', 'Cancel a request', S),
  'PATCH /v1/intents/:jsr_id': d('customer', 'customer', 'Versioned edit of time window, budget or urgency; stale proposals are invalidated'),
  'POST /v1/intents/:jsr_id/clarifications': d('customer', 'customer', 'Answer the open clarification question'),
  'POST /v1/intents/:jsr_id/retry': d('customer', 'customer', 'Ask for matching again after no match, payment failure or a no-show'),
  'GET /v1/proposals': d('customer', 'customer', 'List own proposals'),
  'GET /v1/proposals/:proposal_id': d('customer', 'customer', 'Contract proposal with read-only alternatives', S),
  'POST /v1/proposals/:proposal_id/confirm': d('customer', 'customer', 'Confirm (flag acknowledgements required where set)', S),
  'POST /v1/proposals/:proposal_id/decline': d('customer', 'customer', 'Decline; the next candidate is prepared', S),
  'GET /v1/proposals/:proposal_id/pdf': d('customer', 'customer|shop', 'Signed link to the contract PDF'),
  'GET /v1/jobs': d('customer', 'customer', 'List own jobs', S),
  'GET /v1/jobs/:job_id': d('customer', 'customer', 'Job with lifecycle events, invoice, dispute and payment status', S),
  'POST /v1/jobs/:job_id/rate': d('customer', 'customer', 'Rate 1-5 within 24 hours of completion', S),
  'POST /v1/jobs/:job_id/dispute': d('customer', 'customer', 'Open a dispute within 72 hours of completion', S),
  'GET /v1/payment-methods': d('payments', 'customer', 'Tokenized payment methods'),
  'POST /v1/payment-methods': d('payments', 'customer', 'Add a tokenized method (fake fixture, or a Stripe payment method id)'),
  'POST /v1/payment-methods/setup-intent': d('payments', 'customer', 'Stripe only: client secret for card entry with Stripe.js'),
  'POST /v1/payment-methods/:id/default': d('payments', 'customer', 'Make a method the default'),
  'DELETE /v1/payment-methods/:id': d('payments', 'customer', 'Remove a method'),
  'GET /v1/payments': d('payments', 'customer', 'Own payments and their status'),
  'GET /v1/payments/:id/receipt': d('payments', 'customer', 'Receipt built from the ledger'),
  'POST /v1/payments/:id/complete-action': d('demo', 'customer', 'Fake gateway: finish the card authentication step', { demo: true }),

  'GET /v1/shop/agent': d('shop', 'shop', 'Shop Agent configuration and activation blockers', S),
  'PATCH /v1/shop/agent': d('shop', 'shop', 'Update agent rules; privileged fields are rejected', S),
  'PUT /v1/shop/agent/calendar': d('shop', 'shop', 'Replace the availability calendar', S),
  'GET /v1/shop/agent/preview': d('shop', 'shop', 'Preview how the rules treat a sample job'),
  'POST /v1/shop/agent/request-activation': d('shop', 'shop', 'Ask Operations for concierge activation'),
  'POST /v1/shop/payout-account': d('shop', 'shop', 'Link a payout account reference (verification is an Ops action)'),
  'GET /v1/shop/documents': d('shop', 'shop', 'Submitted license / insurance documents'),
  'POST /v1/shop/documents': d('shop', 'shop', 'Submit an uploaded document for review'),
  'GET /v1/shop/proposals': d('shop', 'shop', 'Proposals awaiting acknowledgement', S),
  'GET /v1/shop/proposals/:id': d('shop', 'shop', 'One proposal'),
  'POST /v1/shop/proposals/:id/ack': d('shop', 'shop', 'Acknowledge within 15 minutes', S),
  'POST /v1/shop/proposals/:id/decline': d('shop', 'shop', 'Decline; the next candidate is prepared', S),
  'GET /v1/shop/jobs': d('shop', 'shop', 'List own jobs', S),
  'GET /v1/shop/jobs/:job_id': d('shop', 'shop', 'One job'),
  'POST /v1/shop/jobs/:job_id/ack': d('shop', 'shop', 'Acknowledge the job (separate from the proposal ACK)'),
  'POST /v1/shop/jobs/:job_id/arrived': d('shop', 'shop', 'Mark arrived; job becomes IN_PROGRESS', S),
  'POST /v1/shop/jobs/:job_id/completed': d('shop', 'shop', 'Mark completed', S),
  'POST /v1/shop/jobs/:job_id/invoice': d('shop', 'shop', 'Submit the invoice; held if above the ceiling', S),
  'GET /v1/shop/performance': d('shop', 'shop', 'Performance score, history and component breakdown', S),
  'GET /v1/shop/payments': d('shop', 'shop', 'Earnings from actual transfers'),

  'GET /v1/ops/queue': d('ops', 'ops', 'Operations queue with SLA countdown', S),
  'POST /v1/ops/queue/:id/resolve': d('ops', 'ops', 'Close a queue item with notes', S),
  'GET /v1/ops/dashboard': d('ops', 'ops', 'Counts computed from live data'),
  'GET /v1/ops/audit': d('ops', 'ops', 'Audit log'),
  'GET /v1/ops/shops': d('ops', 'ops', 'List shops'),
  'GET /v1/ops/shops/:id': d('ops', 'ops', 'Shop, agent, documents and performance history', S),
  'POST /v1/ops/shops/:id/verify': d('ops', 'ops', 'Record document, license and payout-account verification'),
  'POST /v1/ops/shops/:id/activate': d('ops', 'ops', 'Concierge activation after validation'),
  'POST /v1/ops/shops/:id/deactivate': d('ops', 'ops', 'Deactivate an agent'),
  'POST /v1/ops/shops/:id/suspend': d('ops', 'ops', 'Add a suspension flag', S),
  'POST /v1/ops/shops/:id/reinstate': d('ops', 'ops', 'Clear a suspension flag', S),
  'GET /v1/ops/intents/:jsr_id': d('ops', 'ops', 'A request awaiting review'),
  'POST /v1/ops/intents/:jsr_id/classify': d('ops', 'ops', 'Manually classify a NEEDS_REVIEW request and release it to matching'),
  'POST /v1/ops/intents/:jsr_id/reject': d('ops', 'ops', 'Reject a request that cannot be scoped'),
  'GET /v1/ops/pricing': d('ops', 'ops', 'Pricing recommendations awaiting a decision'),
  'POST /v1/ops/yia/:result_id/approve': d('ops', 'ops', 'Approve, override within bounds, or apply no adjustment', S),
  'GET /v1/ops/supply-gaps': d('ops', 'ops', 'No-match events with constraint analysis', S),
  'GET /v1/ops/disputes/:id': d('ops', 'ops', 'Dispute with evidence and job context', S),
  'POST /v1/ops/disputes/:id/resolve': d('ops', 'ops', 'Resolve RELEASE / PARTIAL / REFUND', S),
  'POST /v1/ops/invoices/:id/resolve': d('ops', 'ops', 'Review an invoice above the contract ceiling'),
  'POST /v1/ops/payments/:id/retry-transfer': d('ops', 'ops', 'Retry a failed payout'),

  'GET /v1/notifications': d('notifications', 'any', 'Own notifications'),
  'POST /v1/notifications/:id/read': d('notifications', 'any', 'Mark a notification read'),

  'POST /v1/webhooks/fake': d('webhooks', 'signature', 'Fake gateway events (signed)', { demo: true }),
  'POST /v1/webhooks/stripe': d('webhooks', 'signature', 'Stripe events (signature verified on the raw body)', S),

  'GET /v1/dev/clock': d('demo', 'any', 'Application clock'),
  'POST /v1/dev/clock/advance': d('demo', 'ops', 'Advance the demo clock', { demo: true }),
  'POST /v1/dev/clock/reset': d('demo', 'ops', 'Reset the demo clock', { demo: true }),
  'POST /v1/dev/tick': d('demo', 'ops', 'Run every background timer once', { demo: true }),
  'POST /v1/dev/fake-gateway/replay-webhooks': d('demo', 'ops', 'Replay every fake gateway event (shows dedupe)', { demo: true }),

  'GET /internal/sas/proposals/:id': d('internal', 'service', 'Shop Agent: proposal and auto-accept rule'),
  'POST /internal/sas/proposals/:id/auto-accept': d('internal', 'service', 'Shop Agent: confirm by rule'),
  'POST /internal/sas/agents/:id/refresh': d('internal', 'service', 'Shop Agent: rebuild the cache projection'),
  'GET /internal/matching/:jsr_id/inputs': d('internal', 'service', 'MAE: request, shop pool, distances, reservations'),
  'POST /internal/matching/:jsr_id/result': d('internal', 'service', 'MAE: persist an immutable matching attempt'),
  'POST /internal/matching/:jsr_id/timeout': d('internal', 'service', 'MAE: record a timeout / failure'),
  'GET /internal/pricing/:mae_result_id/inputs': d('internal', 'service', 'YIA: utilization, slot and demand inputs'),
  'POST /internal/pricing/:mae_result_id/recommendations': d('internal', 'service', 'YIA: store advisory recommendations'),
  'GET /internal/talks/by-result/:mae_result_id': d('internal', 'service', 'Agent conversations still to run for a matching result'),
  'POST /internal/talks/:talk_id/step': d('internal', 'service', 'Agent conversation: write the next line'),
  'GET /v1/shop/agent/talks': d('shop', 'shop', 'What the agent of this shop said to the agents of customers (latest 20)'),
  'GET /internal/contracts/:jsr_id/next': d('internal', 'service', 'CGA: unattempted candidates with approved pricing'),
  'POST /internal/contracts/:jsr_id/proposals': d('internal', 'service', 'CGA: persist a proposal (terms re-verified)'),
  'POST /internal/contracts/:jsr_id/exhausted': d('internal', 'service', 'CGA: no candidate can be offered'),
  'GET /internal/contracts/proposals/:id': d('internal', 'service', 'CGA: data for the PDF template'),
  'PUT /internal/contracts/proposals/:id/pdf': d('internal', 'service', 'CGA: store the rendered PDF'),
  'POST /internal/contracts/proposals/:id/pdf-failed': d('internal', 'service', 'CGA: record a failed render'),
  'POST /internal/activation/:proposal_id/begin': d('internal', 'service', 'Activation: recheck, reserve the slot, open the payment'),
  'POST /internal/activation/:proposal_id/authorize': d('internal', 'service', 'Activation: place the card hold'),
  'POST /internal/activation/:proposal_id/finalize': d('internal', 'service', 'Activation: create the job'),
  'POST /internal/activation/:proposal_id/fail': d('internal', 'service', 'Activation: compensate (release slot and hold)'),
  'GET /internal/tma/jobs/:job_id': d('internal', 'service', 'TMA: facts for scoring'),
  'POST /internal/tma/jobs/:job_id/score': d('internal', 'service', 'TMA: apply a job score once'),
  'POST /internal/tma/jobs/:job_id/adjustment': d('internal', 'service', 'TMA: audited adjustment after a late dispute'),
  'POST /internal/outbox/claim': d('internal', 'service', 'Worker: unpublished outbox events'),
  'POST /internal/outbox/ack': d('internal', 'service', 'Worker: mark events published / failed'),
  'POST /internal/inbox/check': d('internal', 'service', 'Consumer dedupe: was this event processed?'),
  'POST /internal/inbox/mark': d('internal', 'service', 'Consumer dedupe: mark processed'),
  'POST /internal/dead-letters': d('internal', 'service', 'Record an event that could not be processed'),
  'GET /internal/ticks': d('internal', 'service', 'Worker: timer catalogue'),
  'POST /internal/tick/:name': d('internal', 'service', 'Worker: run one timer'),
};

const AUTH_TEXT: Record<Auth, string> = {
  none: 'No authentication.',
  customer: 'Customer JWT.',
  shop: 'Shop JWT.',
  ops: 'Operations JWT.',
  any: 'Any signed-in user.',
  'customer|shop': 'Customer or shop JWT.',
  service: 'Service JWT (agents and worker only).',
  signature: 'No JWT; the request is authenticated by its signature.',
};

export function buildOpenApi(deps: Deps): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of deps.routes) {
    const doc = ROUTE_DOCS[`${r.method} ${r.url}`];
    const path = r.url.replace(/:([A-Za-z_]+)/g, '{$1}');
    const params = [...r.url.matchAll(/:([A-Za-z_]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string', format: m[1] === 'name' ? undefined : 'uuid' } }));
    const mutating = r.method !== 'GET';
    paths[path] ??= {};
    paths[path]![r.method.toLowerCase()] = {
      tags: [doc?.tag ?? 'undocumented'],
      summary: doc?.summary ?? 'UNDOCUMENTED',
      description: `${AUTH_TEXT[doc?.auth ?? 'none']}${doc?.source ? ' Defined in the v1.1 architecture document.' : ' Implementation extension.'}${doc?.demo ? ' Available only outside production.' : ''}`,
      'x-fixerity-source-endpoint': Boolean(doc?.source),
      'x-fixerity-extension': !doc?.source,
      ...(doc && doc.auth !== 'none' && doc.auth !== 'signature' ? { security: [{ bearerAuth: [] }] } : {}),
      parameters: [...params, ...(mutating ? [{ $ref: '#/components/parameters/IdempotencyKey' }] : [])],
      responses: {
        '200': { description: 'Success (201 for creations, 204 for deletions)' },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Fixerity API',
      version: '0.1.0',
      description:
        'Core MVP API. Money is integer cents; timestamps are UTC ISO-8601; ids are UUIDs. Tenant identity always comes from the verified JWT. NOT production ready.',
    },
    servers: [{ url: deps.config.publicUrl }],
    tags: ['auth', 'customer', 'shop', 'ops', 'payments', 'uploads', 'notifications', 'webhooks', 'demo', 'internal', 'system'].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      parameters: {
        IdempotencyKey: { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Replays return the stored response for 24h; reuse with a different payload is a 409.' },
      },
      schemas: {
        ErrorEnvelope: {
          type: 'object',
          required: ['error'],
          properties: { error: { type: 'object', required: ['code', 'message', 'request_id'], properties: { code: { type: 'string' }, message: { type: 'string' }, request_id: { type: 'string' }, details: {} } } },
        },
      },
    },
  };
}
