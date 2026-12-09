/**
 * Typed client for the Fixerity API (services/api). Hand-written against the route modules; one
 * function per endpoint. Money is integer cents, timestamps are ISO strings.
 */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export type Role = 'customer' | 'shop' | 'ops';
export type Category = 'HVAC' | 'Plumbing' | 'Electrical' | 'General';
export type UrgencyTier = 'T1' | 'T2' | 'T3';
/** Loosely typed JSON for views that are displayed as-is. */
export type Json = Record<string, any>;

export interface Identity {
  identity_id: string;
  role: Role;
  customer_id: string | null;
  shop_id: string | null;
  display_name: string;
}
export interface Me {
  identity: Identity;
  demo_mode: boolean;
  now: string;
}
export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

/* ---------- token storage (local development auth adapter) ---------- */
const TOKEN_KEY = 'fx_token';
export const getToken = (): string | null => (typeof window === 'undefined' ? null : window.localStorage.getItem(TOKEN_KEY));
export const setToken = (t: string | null): void => {
  if (typeof window === 'undefined') return;
  if (t) window.localStorage.setItem(TOKEN_KEY, t);
  else window.localStorage.removeItem(TOKEN_KEY);
};

const uuid = (): string => crypto.randomUUID();

interface ReqOpts {
  /** do not redirect to /login on 401 (used by the login form itself) */
  noAuthRedirect?: boolean;
}

async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, opts: ReqOpts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  // One key per user action: every call of an api function is one action.
  if (method !== 'GET') headers['idempotency-key'] = uuid();
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
  } catch {
    throw new ApiError(0, 'NETWORK', 'The API could not be reached. Is it running?');
  }
  if (res.status === 204) return undefined as T;
  let json: Json | null = null;
  try {
    json = (await res.json()) as Json;
  } catch {
    json = null;
  }
  if (!res.ok) {
    if (res.status === 401 && !opts.noAuthRedirect && typeof window !== 'undefined') {
      setToken(null);
      if (!window.location.pathname.startsWith('/login')) window.location.assign('/login');
    }
    const e = json?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? `Request failed (${res.status})`, e.details, e.request_id);
  }
  return json as T;
}

const qs = (params: Record<string, string | number | undefined | null>): string => {
  const p = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return p.length ? `?${p.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')}` : '';
};

/* ---------- shared view types ---------- */
export interface LoginResult {
  token: string;
  expires_in: number;
  identity: Identity;
}
export interface Clarification {
  round: number;
  max_rounds: number;
  question_id: string;
  text: string;
  options: { id: string; label: string }[];
}
export interface Intent {
  jsr_id: string;
  status: string;
  version: number;
  pipeline: { stage: string; detail: Json; message: string; matching_attempts: number };
  classification: {
    category: Category | null;
    sub_type: string | null;
    sub_type_label: string | null;
    urgency_tier: UrgencyTier;
    urgency_source: string;
    confidence: number;
    complexity: string | null;
    scope_narrative: string;
    estimated_value_cents: number | null;
    classifier_source: string;
  };
  location: { address: string | null; zip: string; lat: number; lng: number };
  availability_window: { start: string; end: string } | null;
  budget_ceiling_cents: number | null;
  match_preferences: { min_performance_score?: number; min_jobs_completed?: number; notes?: string[] };
  scope_exceeds_ceiling: boolean;
  media_count: number;
  safety_notice: string | null;
  created_at: string;
  updated_at: string;
  clarification?: Clarification | null;
}
export interface Candidate {
  rank: number;
  available: boolean;
  shop_id?: string;
  business_name?: string;
  composite_score?: number;
  price_score?: number;
  performance_score?: number;
  availability_score?: number;
  distance_score?: number;
  raw_price_cents?: number;
  distance_m?: number;
  slot_start?: string;
  slot_end?: string;
  proposal_status?: string | null;
}
/** One conversation between the customer's agent and the agent of one matched shop. */
export interface AgentTalk {
  talk_id: string;
  shop_id: string;
  rank: number;
  business_name: string;
  status: 'OPEN' | 'DONE' | 'FAILED';
  status_reason: string | null;
  fit: 'GOOD' | 'OK' | 'CONCERN' | null;
  summary: string | null;
  started_at: string;
  finished_at: string | null;
  messages: { seq: number; author: 'customer_agent' | 'shop_agent'; body: string; created_at: string }[];
}
export interface IntentDetail extends Intent {
  clarification: Clarification | null;
  /** the conversations for the current matching result: the top three shops at most, empty when there are none */
  talks: AgentTalk[];
  matching: { attempt_no: number; ran_at: string; no_match: boolean; eligible_shops: number; relaxable_options: string[]; candidates: Candidate[] } | null;
  current_proposal_id: string | null;
  proposals: { proposal_id: string; status: string; status_reason: string | null; created_at: string; expiry_at: string; customer_price_cents: number }[];
  job: { job_id: string; status: string } | null;
  can_cancel: boolean;
  can_retry: boolean;
  can_edit: boolean;
  server_time: string;
}
export interface Proposal {
  proposal_id: string;
  jsr_id: string;
  shop_id: string;
  base_price_cents: number;
  platform_fee_cents: number;
  customer_price_cents: number;
  shop_net_cents: number;
  price_ceiling_cents: number;
  yia_multiplier: string;
  scope_narrative: string;
  appointment_start: string;
  appointment_end: string;
  cancellation_policy: Json;
  expiry_at: string;
  budget_ceiling_exceeded: boolean;
  insurance_unverified: boolean;
  scope_warning: boolean;
  status: string;
  status_reason: string | null;
  decline_reason: string | null;
  customer_confirmed_at: string | null;
  shop_confirmed_at: string | null;
  shop_ack_deadline: string | null;
  shop_auto_accepted: boolean;
  pdf_status: string;
  estimated_hours: number;
  created_at: string;
  shop_business_name: string | null;
}
export interface ProposalDetail extends Proposal {
  required_acknowledgements: string[];
  actionable: boolean;
  alternatives: { rank: number; business_name: string; raw_price_cents: number; composite_score: number; slot_start: string; slot_end: string }[];
  job: { job_id: string; status: string } | null;
  payment: { payment_id: string; status: string; failure_code: string | null } | null;
  server_time: string;
}
export interface ShopProposal {
  proposal_id: string;
  status: string;
  status_reason: string | null;
  scope_narrative: string;
  appointment_start: string;
  appointment_end: string;
  estimated_hours: number;
  shop_net_cents: number;
  customer_price_cents: number;
  platform_fee_cents: number;
  price_ceiling_cents: number;
  yia_multiplier: string;
  composite_score: number;
  service_zip: string | null;
  customer_confirmed_at: string | null;
  shop_confirmed_at: string | null;
  shop_auto_accepted: boolean;
  shop_ack_deadline: string | null;
  awaiting_ack: boolean;
  pdf_status: string;
  created_at: string;
  server_time: string;
}
export interface JobListItem {
  job_id: string;
  status: string;
  appointment_start: string;
  appointment_end: string;
  scope_narrative: string;
  shop_business_name: string;
  service_zip: string;
  scope_creep_flag: boolean;
  payment_hold_reason: string | null;
  amount_cents: number;
  created_at: string;
  job_completed_at: string | null;
  settled_at: string | null;
}
export interface JobDetail {
  job_id: string;
  proposal_id: string;
  jsr_id: string;
  status: string;
  scope_creep_flag: boolean;
  appointment_start: string;
  appointment_end: string;
  shop_acknowledged_at: string | null;
  shop_arrived_at: string | null;
  job_completed_at: string | null;
  customer_rating: number | null;
  customer_rating_text: string | null;
  settled_at: string | null;
  payment_hold_reason: string | null;
  estimated_hours: number;
  auto_rated: boolean;
  scope_narrative: string;
  category: string | null;
  sub_type: string | null;
  shop_business_name: string;
  customer_display_name: string;
  service_zip: string;
  service_address: string | null;
  terms: { customer_price_cents: number; price_ceiling_cents: number; shop_net_cents?: number; platform_fee_cents?: number; base_price_cents?: number };
  invoice: { invoice_id: string; submitted_at: string; line_items: { description: string; amount_cents: number }[]; total_cents: number; approved_total_cents: number | null; ceiling_cents: number; exceeds_ceiling: boolean; status: string } | null;
  dispute: { dispute_id: string; reason_code: string; description: string; status: string; opened_at: string; outcome: string | null; captured_cents: number | null; shop_payout_cents: number | null; resolved_at: string | null } | null;
  payment: Json | null;
  lifecycle_events: { event_type: string; from_status: string | null; to_status: string; actor_role: string; occurred_at: string }[];
  can: { acknowledge: boolean; arrive: boolean; complete: boolean; invoice: boolean; rate: boolean; dispute: boolean };
  server_time: string;
}
export interface PaymentMethods {
  gateway: string;
  demo_mode: boolean;
  notice: string;
  fixtures: string[];
  items: { payment_method_id: string; gateway: string; brand: string | null; last4: string | null; is_default: boolean; created_at: string }[];
}
export interface WeekInterval {
  start: string;
  end: string;
}
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export interface Calendar {
  timezone: string;
  weekly: Record<Weekday, WeekInterval[]>;
  overrides: { date: string; intervals: WeekInterval[] }[];
}
export interface AgentConfig {
  service_categories: Category[];
  service_sub_types: { accept_all: true } | Partial<Record<Category, string[]>>;
  service_radius_km: number;
  base_location: { lat: number; lng: number };
  base_rate_cents_per_hr: number;
  minimum_job_value_cents: number;
  maximum_job_value_cents: number;
  availability_calendar: Calendar;
  auto_accept_threshold: number | null;
  preferred_urgency_tiers: UrgencyTier[];
  license_numbers: Partial<Record<Category, string>> | null;
  insurance_expiry: string | null;
}
export interface AgentState extends AgentConfig {
  shop_id: string;
  payout_account_linked: boolean;
  performance_score: number;
  jobs_completed: number;
  current_utilization: number;
  suspension_flags: string[];
  active: boolean;
  version: number;
  updated_at: string;
}
export interface ShopAgentView {
  configured: boolean;
  agent: AgentState | null;
  shop: { shop_id: string; business_name: string; documents_verified: boolean; payout_account_verified: boolean; licenses_verified: Partial<Record<Category, boolean>> };
  activation_blockers: string[];
}
export interface AgentMessage {
  message_id: string;
  author: 'user' | 'agent';
  body: string;
  created_at: string;
}
export interface ShopTrainingView {
  greeting: string;
  messages: AgentMessage[];
  configured: boolean;
  active: boolean;
  rules: { label: string; value: string }[];
  /** what the agent knows beyond its fixed rules, in the order it learned it */
  knowledge: { knowledge_id: string; topic: string; topic_label: string; trade: string | null; statement: string }[];
  /** how many of the agent's questions about the business have an answer */
  knowledge_coverage: { covered: number; total: number };
  activation_blockers: string[];
  next_question: string | null;
  suggestions: string[];
  interpreter: string;
}
export interface CustomerBriefView {
  greeting: string;
  messages: AgentMessage[];
  understood: { label: string; value: string }[];
  next_question: string | null;
  suggestions: string[];
  jsr_id: string | null;
  interpreter: string;
}
export interface Notification {
  notification_id: string;
  kind: string;
  title: string;
  body: string;
  entity_type: string | null;
  entity_id: string | null;
  read_at: string | null;
  created_at: string;
}
export interface OpsQueueItem {
  item_id: string;
  type: string;
  priority: number;
  status: string;
  subject_type: string;
  subject_id: string;
  payload: Json;
  sla_due_at: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution_action: string | null;
  resolution_notes: string | null;
  sla_seconds_remaining: number | null;
  sla_breached: boolean;
}
export interface PricingGroup {
  mae_result_id: string;
  jsr_id: string;
  category: string;
  sub_type: string;
  zip: string;
  urgency_tier: string;
  created_at: string;
  candidates: { pricing_id: string; candidate_id: string; shop_id: string; business_name: string; rank: number; raw_price_cents: number; composite_score: number; slot_start: string; recommended_multiplier: string; signals: Json; status: string; decision: string | null; approved_multiplier: string | null }[];
}

/* ---------- endpoints ---------- */
export const api = {
  // auth
  login: (email: string, password: string, role: Role) => request<LoginResult>('POST', '/v1/auth/login', { email, password, role }, { noAuthRedirect: true }),
  registerCustomer: (b: { email: string; password: string; display_name: string }) => request<LoginResult>('POST', '/v1/auth/register/customer', b, { noAuthRedirect: true }),
  registerShop: (b: { email: string; password: string; display_name: string; business_name: string }) => request<LoginResult>('POST', '/v1/auth/register/shop', b, { noAuthRedirect: true }),
  refresh: () => request<LoginResult>('POST', '/v1/auth/refresh', {}),
  me: () => request<Me>('GET', '/v1/me'),
  forgotPassword: (email: string) => request<{ status: string; message: string }>('POST', '/v1/auth/forgot-password', { email }, { noAuthRedirect: true }),
  resetPassword: (token: string, password: string) => request<{ status: string }>('POST', '/v1/auth/reset-password', { token, password }, { noAuthRedirect: true }),
  devMailbox: (email: string) => request<{ items: { subject: string; body: string; created_at: string }[] }>('GET', `/v1/dev/mailbox${qs({ email })}`, undefined, { noAuthRedirect: true }),

  // uploads
  createUpload: (b: { purpose: 'INTAKE_MEDIA' | 'DISPUTE_EVIDENCE' | 'SHOP_DOCUMENT'; mime_type: string; size_bytes: number }) =>
    request<{ object_id: string; upload: { method: string; url: string; headers: Record<string, string>; expires_in: number } }>('POST', '/v1/uploads', b),
  uploadUrl: (id: string) => request<{ url: string; expires_in: number }>('GET', `/v1/uploads/${id}/url`),

  // customer: requests
  customerBrief: () => request<CustomerBriefView>('GET', '/v1/customer/agent/brief'),
  briefCustomerAgent: (message: string) => request<CustomerBriefView>('POST', '/v1/customer/agent/brief', { message }),
  intentBrief: (id: string) => request<{ messages: AgentMessage[] }>('GET', `/v1/intents/${id}/brief`),
  createIntent: (b: Json) => request<Intent>('POST', '/v1/intents', b),
  listIntents: (page = 1) => request<Page<Intent>>('GET', `/v1/intents${qs({ page, limit: 50 })}`),
  getIntent: (id: string) => request<IntentDetail>('GET', `/v1/intents/${id}`),
  answerClarification: (id: string, question_id: string, option_id: string) => request<Intent>('POST', `/v1/intents/${id}/clarifications`, { question_id, option_id }),
  editIntent: (id: string, b: Json) => request<Intent>('PATCH', `/v1/intents/${id}`, b),
  retryIntent: (id: string) => request<Intent>('POST', `/v1/intents/${id}/retry`, {}),
  cancelIntent: (id: string) => request<void>('DELETE', `/v1/intents/${id}`),

  // customer: proposals
  listProposals: (status?: string) => request<Page<Proposal>>('GET', `/v1/proposals${qs({ status, limit: 50 })}`),
  getProposal: (id: string) => request<ProposalDetail>('GET', `/v1/proposals/${id}`),
  confirmProposal: (id: string, acknowledged_flags: string[]) => request<ProposalDetail>('POST', `/v1/proposals/${id}/confirm`, { acknowledged_flags }),
  declineProposal: (id: string, decline_reason?: string) => request<ProposalDetail>('POST', `/v1/proposals/${id}/decline`, decline_reason ? { decline_reason } : {}),
  proposalPdf: (id: string) => request<{ url: string; expires_in: number }>('GET', `/v1/proposals/${id}/pdf`),

  // customer: jobs
  listJobs: (status?: string) => request<Page<JobListItem>>('GET', `/v1/jobs${qs({ status, limit: 50 })}`),
  getJob: (id: string) => request<JobDetail>('GET', `/v1/jobs/${id}`),
  rateJob: (id: string, rating: number, text?: string) => request<JobDetail>('POST', `/v1/jobs/${id}/rate`, text ? { rating, text } : { rating }),
  disputeJob: (id: string, b: { reason_code: string; description: string; evidence_object_ids?: string[] }) => request<{ dispute_id: string; job_status: string }>('POST', `/v1/jobs/${id}/dispute`, b),

  // customer: payments
  paymentMethods: () => request<PaymentMethods>('GET', '/v1/payment-methods'),
  addFixtureMethod: (fixture: string) => request<{ items: PaymentMethods['items'] }>('POST', '/v1/payment-methods', { fixture }),
  setDefaultMethod: (id: string) => request<{ items: PaymentMethods['items'] }>('POST', `/v1/payment-methods/${id}/default`, {}),
  deleteMethod: (id: string) => request<void>('DELETE', `/v1/payment-methods/${id}`),
  payments: () => request<Page<Json> & { demo_mode: boolean }>('GET', `/v1/payments${qs({ limit: 50 })}`),
  receipt: (id: string) => request<{ demo_mode: boolean; payment: Json; invoice: Json | null; ledger: { entry_type: string; amount_cents: number; memo: string; created_at: string }[]; charged_cents: number; is_final: boolean }>('GET', `/v1/payments/${id}/receipt`),
  completePaymentAction: (id: string, succeed: boolean) => request<{ status: string }>('POST', `/v1/payments/${id}/complete-action`, { succeed }),

  // shop
  shopAgent: () => request<ShopAgentView>('GET', '/v1/shop/agent'),
  shopTraining: () => request<ShopTrainingView>('GET', '/v1/shop/agent/training'),
  trainShopAgent: (message: string) => request<ShopTrainingView>('POST', '/v1/shop/agent/training', { message }),
  forgetShopKnowledge: (id: string) => request<ShopTrainingView>('DELETE', `/v1/shop/agent/knowledge/${id}`),
  patchShopAgent: (b: Partial<AgentConfig>) => request<ShopAgentView>('PATCH', '/v1/shop/agent', b),
  putShopCalendar: (availability_calendar: Calendar) => request<ShopAgentView>('PUT', '/v1/shop/agent/calendar', { availability_calendar }),
  shopPreview: (category: string, sub_type: string, urgency_tier: string) => request<Json>('GET', `/v1/shop/agent/preview${qs({ category, sub_type, urgency_tier })}`),
  requestActivation: () => request<{ status: string; activation_blockers: string[] }>('POST', '/v1/shop/agent/request-activation', {}),
  linkPayoutAccount: () => request<{ payout_account_linked: boolean; onboarding_url: string | null }>('POST', '/v1/shop/payout-account', {}),
  shopDocuments: () => request<{ items: Json[] }>('GET', '/v1/shop/documents'),
  submitShopDocument: (b: { kind: string; category?: string; object_id: string }) => request<Json>('POST', '/v1/shop/documents', b),
  shopProposals: (status?: string) => request<Page<ShopProposal>>('GET', `/v1/shop/proposals${qs({ status, limit: 50 })}`),
  ackShopProposal: (id: string) => request<ShopProposal>('POST', `/v1/shop/proposals/${id}/ack`, {}),
  declineShopProposal: (id: string, decline_reason: string) => request<ShopProposal>('POST', `/v1/shop/proposals/${id}/decline`, { decline_reason }),
  shopJobs: (status?: string) => request<Page<JobListItem>>('GET', `/v1/shop/jobs${qs({ status, limit: 50 })}`),
  shopJob: (id: string) => request<JobDetail>('GET', `/v1/shop/jobs/${id}`),
  shopJobAction: (id: string, action: 'ack' | 'arrived' | 'completed') => request<JobDetail>('POST', `/v1/shop/jobs/${id}/${action}`, {}),
  shopInvoice: (id: string, line_items: { description: string; amount_cents: number }[]) =>
    request<{ invoice_id: string; status: string; total_cents: number; ceiling_cents: number; exceeds_ceiling: boolean }>('POST', `/v1/shop/jobs/${id}/invoice`, { line_items }),
  shopPayments: () => request<Json>('GET', `/v1/shop/payments${qs({ limit: 50 })}`),

  // notifications
  notifications: () => request<Page<Notification> & { unread: number }>('GET', `/v1/notifications${qs({ limit: 20 })}`),
  readNotification: (id: string) => request<{ status: string }>('POST', `/v1/notifications/${id}/read`, {}),

  // ops
  opsDashboard: () => request<Json>('GET', '/v1/ops/dashboard'),
  opsQueue: (type?: string, status: 'OPEN' | 'RESOLVED' = 'OPEN') => request<Page<OpsQueueItem> & { server_time: string }>('GET', `/v1/ops/queue${qs({ type, status, limit: 100 })}`),
  opsResolveItem: (id: string, action: string, notes: string) => request<Json>('POST', `/v1/ops/queue/${id}/resolve`, { action, notes }),
  opsShops: () => request<Page<Json>>('GET', `/v1/ops/shops${qs({ limit: 100 })}`),
  opsShop: (id: string) => request<Json>('GET', `/v1/ops/shops/${id}`),
  opsVerifyShop: (id: string, b: Json) => request<Json>('POST', `/v1/ops/shops/${id}/verify`, b),
  opsActivateShop: (id: string) => request<Json>('POST', `/v1/ops/shops/${id}/activate`, {}),
  opsDeactivateShop: (id: string, reason: string) => request<Json>('POST', `/v1/ops/shops/${id}/deactivate`, { reason }),
  opsSuspendShop: (id: string, flag_code: string, reason: string) => request<Json>('POST', `/v1/ops/shops/${id}/suspend`, { flag_code, reason }),
  opsReinstateShop: (id: string, flag_code: string, notes: string) => request<Json>('POST', `/v1/ops/shops/${id}/reinstate`, { flag_code, notes }),
  opsIntent: (id: string) => request<Json>('GET', `/v1/ops/intents/${id}`),
  opsClassifyIntent: (id: string, b: { category: string; sub_type: string; urgency_tier?: string; notes?: string }) => request<Json>('POST', `/v1/ops/intents/${id}/classify`, b),
  opsRejectIntent: (id: string, notes: string) => request<Json>('POST', `/v1/ops/intents/${id}/reject`, { notes }),
  opsPricing: () => request<{ advisory_mode: boolean; bounds: { min: number; max: number }; items: PricingGroup[] }>('GET', '/v1/ops/pricing'),
  opsApprovePricing: (resultId: string, b: { multiplier?: number; action?: 'APPROVE' | 'OVERRIDE' | 'NO_ADJUSTMENT'; candidate_id?: string }) =>
    request<{ mae_result_id: string; decided: number; pricing_ready: boolean }>('POST', `/v1/ops/yia/${resultId}/approve`, b),
  opsSupplyGaps: (f: { zip?: string; category?: string }) => request<Page<Json> & { summary: Json[] }>('GET', `/v1/ops/supply-gaps${qs({ ...f, limit: 100 })}`),
  opsDispute: (id: string) => request<Json>('GET', `/v1/ops/disputes/${id}`),
  opsResolveDispute: (id: string, b: { outcome: string; notes: string; amount_cents?: number }) => request<Json>('POST', `/v1/ops/disputes/${id}/resolve`, b),
  opsResolveInvoice: (id: string, notes: string) => request<Json>('POST', `/v1/ops/invoices/${id}/resolve`, { action: 'APPROVE_AT_CEILING', notes }),
  opsRetryTransfer: (paymentId: string) => request<Json>('POST', `/v1/ops/payments/${paymentId}/retry-transfer`, {}),

  // demo controls
  clock: () => request<{ now: string; offset_ms: number; demo_controls: boolean }>('GET', '/v1/dev/clock'),
  advanceClock: (hours: number) => request<{ now: string; offset_ms: number }>('POST', '/v1/dev/clock/advance', { hours }),
  resetClock: () => request<{ now: string; offset_ms: number }>('POST', '/v1/dev/clock/reset', {}),
  runTimers: () => request<{ results: Json }>('POST', '/v1/dev/tick', {}),
};

/** POST /v1/uploads, then PUT the bytes to the signed URL. Returns the owned object id. */
export async function uploadFile(file: File, purpose: 'INTAKE_MEDIA' | 'DISPUTE_EVIDENCE' | 'SHOP_DOCUMENT'): Promise<string> {
  const created = await api.createUpload({ purpose, mime_type: file.type, size_bytes: file.size });
  let res: Response;
  try {
    res = await fetch(created.upload.url, { method: 'PUT', headers: created.upload.headers, body: file });
  } catch {
    throw new ApiError(0, 'NETWORK', 'The upload could not reach the API.');
  }
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as Json | null;
    throw new ApiError(res.status, j?.error?.code ?? 'UPLOAD_FAILED', j?.error?.message ?? 'Upload failed');
  }
  return created.object_id;
}
