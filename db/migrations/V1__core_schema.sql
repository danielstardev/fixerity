-- Fixerity core schema. Forward-only (Flyway naming). All ids UUID, all timestamps TIMESTAMPTZ (UTC),
-- all money INTEGER cents. Reference tables follow the v1.1 architecture document; columns and
-- tables marked "ext:" are implementation extensions recorded in docs/implementation-status.md.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------------------------
-- Customers / shops / identities
-- ---------------------------------------------------------------------------------------------
CREATE TABLE customers (
  customer_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email              BYTEA NOT NULL,                 -- pgcrypto pgp_sym_encrypt (app-layer key)
  email_hash         CHAR(64) NOT NULL UNIQUE,       -- ext: sha256(lower(email)) for uniqueness/lookup
  phone              BYTEA,                          -- encrypted, E.164
  display_name       VARCHAR(100) NOT NULL,
  default_location   GEOGRAPHY(POINT, 4326),
  stripe_customer_id VARCHAR(255),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at         TIMESTAMPTZ
);

CREATE TABLE shops (
  shop_id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_name           VARCHAR(160) NOT NULL,
  contact_email           BYTEA NOT NULL,
  contact_email_hash      CHAR(64) NOT NULL UNIQUE,
  contact_phone           BYTEA,
  -- ext: Ops-only verification state (never writable by the shop)
  documents_verified      BOOLEAN NOT NULL DEFAULT false,
  payout_account_verified BOOLEAN NOT NULL DEFAULT false,
  licenses_verified       JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {category: true}
  onboarding_notes        TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at              TIMESTAMPTZ
);

-- ext: local identity + role mapping (production: Cognito subject mapped to the same columns)
CREATE TABLE identities (
  identity_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email_hash    CHAR(64) NOT NULL UNIQUE,
  password_hash TEXT,                                 -- local adapter only (scrypt); NULL under Cognito
  external_sub  VARCHAR(255) UNIQUE,                  -- Cognito subject
  role          VARCHAR(10) NOT NULL CHECK (role IN ('customer','shop','ops')),
  customer_id   UUID REFERENCES customers,
  shop_id       UUID REFERENCES shops,
  display_name  VARCHAR(100) NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at   TIMESTAMPTZ,
  CHECK ((role = 'customer' AND customer_id IS NOT NULL AND shop_id IS NULL)
      OR (role = 'shop'     AND shop_id IS NOT NULL AND customer_id IS NULL)
      OR (role = 'ops'      AND shop_id IS NULL AND customer_id IS NULL))
);
CREATE UNIQUE INDEX uq_identities_customer ON identities (customer_id) WHERE customer_id IS NOT NULL;

CREATE TABLE password_reset_tokens (
  token_hash  CHAR(64) PRIMARY KEY,
  identity_id UUID NOT NULL REFERENCES identities,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------
-- Shop agents (source 2.2.1)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE shop_agents (
  shop_id                 UUID PRIMARY KEY REFERENCES shops,
  service_categories      VARCHAR(20)[] NOT NULL
                            CHECK (cardinality(service_categories) >= 1
                               AND service_categories <@ ARRAY['HVAC','Plumbing','Electrical','General']::VARCHAR(20)[]),
  service_sub_types       JSONB NOT NULL,
  service_radius_km       NUMERIC(5,2) NOT NULL CHECK (service_radius_km BETWEEN 1.0 AND 80.0),
  base_location           GEOGRAPHY(POINT, 4326) NOT NULL,
  base_rate_cents_per_hr  INTEGER NOT NULL CHECK (base_rate_cents_per_hr > 0),
  minimum_job_value_cents INTEGER NOT NULL CHECK (minimum_job_value_cents >= 0),
  maximum_job_value_cents INTEGER NOT NULL CHECK (maximum_job_value_cents <= 250000),
  availability_calendar   JSONB NOT NULL,
  auto_accept_threshold   NUMERIC(3,2) CHECK (auto_accept_threshold BETWEEN 0.0 AND 1.0),
  preferred_urgency_tiers VARCHAR(2)[] NOT NULL
                            CHECK (preferred_urgency_tiers <@ ARRAY['T1','T2','T3']::VARCHAR(2)[]),
  license_numbers         JSONB,
  insurance_expiry        DATE,
  bank_account_ref        VARCHAR(255),               -- Stripe Connect account id only
  performance_score       NUMERIC(4,2) NOT NULL DEFAULT 6.5 CHECK (performance_score BETWEEN 0.0 AND 10.0),
  jobs_completed          INTEGER NOT NULL DEFAULT 0 CHECK (jobs_completed >= 0),
  current_utilization     NUMERIC(3,2) NOT NULL DEFAULT 0.0 CHECK (current_utilization BETWEEN 0.0 AND 1.0),
  suspension_flags        VARCHAR(30)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(30)[],
  active                  BOOLEAN NOT NULL DEFAULT false,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  version                 INTEGER NOT NULL DEFAULT 1,  -- ext: optimistic concurrency
  CHECK (maximum_job_value_cents >= minimum_job_value_cents)
);
CREATE INDEX idx_sa_location_gist ON shop_agents USING GIST (base_location);
CREATE INDEX idx_sa_active_categories ON shop_agents (active, suspension_flags)
  WHERE active = true AND array_length(suspension_flags, 1) IS NULL;

CREATE TABLE shop_documents (
  document_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id     UUID NOT NULL REFERENCES shops,
  kind        VARCHAR(30) NOT NULL CHECK (kind IN ('LICENSE','INSURANCE','OTHER')),
  category    VARCHAR(20),
  object_key  VARCHAR(512) NOT NULL,
  status      VARCHAR(12) NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','VERIFIED','REJECTED')),
  reviewed_by UUID REFERENCES identities,
  reviewed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------
-- Taxonomy + Job Scope Records (source 3.2.2)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE job_sub_types (
  category         VARCHAR(20) NOT NULL CHECK (category IN ('HVAC','Plumbing','Electrical','General')),
  sub_type         VARCHAR(100) NOT NULL,
  label            VARCHAR(160) NOT NULL,
  complexity       VARCHAR(10) NOT NULL CHECK (complexity IN ('LOW','MEDIUM','HIGH')),
  p50_value_cents  INTEGER NOT NULL CHECK (p50_value_cents > 0),
  taxonomy_version VARCHAR(40) NOT NULL,
  PRIMARY KEY (category, sub_type)
);

CREATE TABLE job_scope_records (
  jsr_id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id               UUID NOT NULL REFERENCES customers,
  version                   INTEGER NOT NULL DEFAULT 1,
  -- Classification columns are NOT NULL in the source. They are nullable here ONLY while the CA is
  -- still clarifying or the record awaits Ops review; the CHECK below enforces the source rule for
  -- every released JSR (ext, documented).
  category                  VARCHAR(20) CHECK (category IN ('HVAC','Plumbing','Electrical','General')),
  sub_type                  VARCHAR(100),
  urgency_tier              CHAR(2) NOT NULL CHECK (urgency_tier IN ('T1','T2','T3')),
  location                  GEOGRAPHY(POINT, 4326) NOT NULL,
  location_zip              VARCHAR(10) NOT NULL,
  location_address          TEXT,                    -- ext: removed 72h after settlement (ZIP retained)
  availability_window       TSTZRANGE,
  budget_ceiling_cents      INTEGER CHECK (budget_ceiling_cents > 0),
  scope_narrative           VARCHAR(300) NOT NULL,
  complexity_estimate       VARCHAR(10) CHECK (complexity_estimate IN ('LOW','MEDIUM','HIGH')),
  estimated_value_cents     INTEGER CHECK (estimated_value_cents > 0),
  classification_confidence NUMERIC(4,3) NOT NULL CHECK (classification_confidence BETWEEN 0 AND 1),
  scope_exceeds_ceiling     BOOLEAN NOT NULL DEFAULT false,
  media_s3_keys             TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[] CHECK (cardinality(media_s3_keys) <= 3),
  status                    VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                              CHECK (status IN ('PENDING','MATCHED','CLEARED','CANCELLED','NEEDS_REVIEW')),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- ext: pipeline progress, kept apart from status so JSR status and job status are never conflated
  pipeline_stage            VARCHAR(24) NOT NULL DEFAULT 'CLARIFYING'
                              CHECK (pipeline_stage IN ('CLARIFYING','NEEDS_REVIEW','QUEUED_FOR_MATCHING','MATCHING',
                                'MATCHING_TIMEOUT','NO_MATCH','AWAITING_PRICING','PROPOSAL_PENDING','AWAITING_SHOP',
                                'ACTIVATING','ACTIVATED','CANDIDATES_EXHAUSTED','CANCELLED')),
  pipeline_detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
  urgency_source            VARCHAR(10) NOT NULL DEFAULT 'default' CHECK (urgency_source IN ('explicit','inferred','default')),
  classifier_source         VARCHAR(20) NOT NULL DEFAULT 'local-keyword',
  taxonomy_version          VARCHAR(40),
  safety_notice             TEXT,
  clarification_rounds      SMALLINT NOT NULL DEFAULT 0 CHECK (clarification_rounds BETWEEN 0 AND 2),
  matching_attempts         SMALLINT NOT NULL DEFAULT 0,
  next_matching_at          TIMESTAMPTZ,
  current_mae_result_id     UUID,                    -- pointer to the current immutable attempt row
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at              TIMESTAMPTZ,
  FOREIGN KEY (category, sub_type) REFERENCES job_sub_types (category, sub_type),
  CHECK (pipeline_stage IN ('CLARIFYING','NEEDS_REVIEW','CANCELLED')
      OR (category IS NOT NULL AND sub_type IS NOT NULL AND complexity_estimate IS NOT NULL AND estimated_value_cents IS NOT NULL))
);
CREATE INDEX idx_jsr_customer_status ON job_scope_records (customer_id, status, created_at DESC);
CREATE INDEX idx_jsr_zip_category_created ON job_scope_records (location_zip, category, created_at DESC)
  WHERE status != 'CANCELLED';
CREATE INDEX idx_jsr_pipeline ON job_scope_records (pipeline_stage, next_matching_at);

CREATE TABLE jsr_revisions (
  jsr_id     UUID NOT NULL REFERENCES job_scope_records,
  version    INTEGER NOT NULL,
  snapshot   JSONB NOT NULL,
  reason     VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (jsr_id, version)
);

CREATE TABLE clarification_rounds (
  round_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jsr_id                UUID NOT NULL REFERENCES job_scope_records,
  round_no              SMALLINT NOT NULL CHECK (round_no BETWEEN 1 AND 2),
  question_id           VARCHAR(40) NOT NULL,
  question_text         TEXT NOT NULL,
  options               JSONB NOT NULL,
  option_id             VARCHAR(40),
  answer_label          TEXT,
  classification_before JSONB NOT NULL,
  classification_after  JSONB,
  asked_at              TIMESTAMPTZ NOT NULL,
  answered_at           TIMESTAMPTZ,
  UNIQUE (jsr_id, round_no)
);

CREATE TABLE media_objects (
  object_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_identity_id UUID NOT NULL REFERENCES identities,
  object_key        VARCHAR(512) NOT NULL UNIQUE,
  purpose           VARCHAR(20) NOT NULL CHECK (purpose IN ('INTAKE_MEDIA','DISPUTE_EVIDENCE','SHOP_DOCUMENT')),
  mime_type         VARCHAR(80) NOT NULL,
  size_bytes        INTEGER NOT NULL CHECK (size_bytes > 0),
  status            VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','UPLOADED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  uploaded_at       TIMESTAMPTZ
);

-- ---------------------------------------------------------------------------------------------
-- Matching (source 3.2.3). CHANGE (documented): the source says one MAE result per JSR (UNIQUE)
-- but also requires re-runs and an immutable audit trail. Each run is an immutable attempt row;
-- job_scope_records.current_mae_result_id points at the current one.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE mae_results (
  mae_result_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jsr_id              UUID NOT NULL REFERENCES job_scope_records,
  jsr_version         INTEGER NOT NULL,
  attempt_no          INTEGER NOT NULL,
  ran_at              TIMESTAMPTZ NOT NULL,
  shops_in_pool       INTEGER NOT NULL,
  shops_filtered      INTEGER NOT NULL,
  no_match            BOOLEAN NOT NULL DEFAULT false,
  constraint_analysis JSONB,
  scoring_weights     JSONB NOT NULL,
  tie_threshold       NUMERIC(5,4) NOT NULL,
  ties                JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_source         VARCHAR(10) NOT NULL CHECK (data_source IN ('redis','postgres')),
  duration_ms         INTEGER NOT NULL,
  excluded_shop_ids   UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  UNIQUE (jsr_id, attempt_no)
);
ALTER TABLE job_scope_records
  ADD CONSTRAINT fk_jsr_current_mae FOREIGN KEY (current_mae_result_id) REFERENCES mae_results;

CREATE TABLE mae_result_candidates (
  candidate_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mae_result_id      UUID NOT NULL REFERENCES mae_results,
  shop_id            UUID NOT NULL REFERENCES shops,
  rank               SMALLINT NOT NULL CHECK (rank BETWEEN 1 AND 3),
  composite_score    NUMERIC(6,4) NOT NULL,
  price_score        NUMERIC(6,4) NOT NULL,
  performance_score  NUMERIC(6,4) NOT NULL,
  availability_score NUMERIC(6,4) NOT NULL,
  distance_score     NUMERIC(6,4) NOT NULL,
  raw_price_cents    INTEGER NOT NULL,
  distance_m         INTEGER NOT NULL,
  available_slot     TSTZRANGE NOT NULL,
  scoring_inputs     JSONB NOT NULL,                 -- ext: immutable snapshot of shop inputs used
  UNIQUE (mae_result_id, rank),
  UNIQUE (mae_result_id, shop_id)
);

CREATE TABLE supply_gaps (
  gap_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jsr_id              UUID NOT NULL REFERENCES job_scope_records,
  mae_result_id       UUID NOT NULL REFERENCES mae_results,
  zip                 VARCHAR(10) NOT NULL,
  category            VARCHAR(20) NOT NULL,
  sub_type            VARCHAR(100) NOT NULL,
  urgency_tier        CHAR(2) NOT NULL,
  constraint_analysis JSONB NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_supply_gaps_lookup ON supply_gaps (zip, category, created_at DESC);

-- ---------------------------------------------------------------------------------------------
-- Pricing decisions (YIA advisory mode, source 2.4.3)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE pricing_decisions (
  pricing_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mae_result_id          UUID NOT NULL REFERENCES mae_results,
  candidate_id           UUID NOT NULL REFERENCES mae_result_candidates UNIQUE,
  shop_id                UUID NOT NULL REFERENCES shops,
  recommended_multiplier NUMERIC(4,3) NOT NULL CHECK (recommended_multiplier BETWEEN 0.800 AND 1.250),
  signals                JSONB NOT NULL,
  yia_available          BOOLEAN NOT NULL DEFAULT true,
  status                 VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DECIDED')),
  decision               VARCHAR(16) CHECK (decision IN ('APPROVED','OVERRIDDEN','NO_ADJUSTMENT','FALLBACK')),
  approved_multiplier    NUMERIC(4,3) CHECK (approved_multiplier BETWEEN 0.800 AND 1.250),
  decided_by             UUID REFERENCES identities,
  decided_at             TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'PENDING' AND decision IS NULL AND approved_multiplier IS NULL)
      OR (status = 'DECIDED' AND decision IS NOT NULL AND approved_multiplier IS NOT NULL AND decided_at IS NOT NULL)),
  -- every human decision carries the staff id; only the audited automatic fallback may omit it
  CHECK (decision IS NULL OR decision = 'FALLBACK' OR decided_by IS NOT NULL)
);
CREATE INDEX idx_pricing_pending ON pricing_decisions (status, created_at) WHERE status = 'PENDING';

-- ---------------------------------------------------------------------------------------------
-- Contract proposals (source 2.5.1 / 3.2.4)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE contract_proposals (
  proposal_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jsr_id                  UUID NOT NULL REFERENCES job_scope_records,
  shop_id                 UUID NOT NULL REFERENCES shops,
  customer_id             UUID NOT NULL REFERENCES customers,
  mae_result_id           UUID NOT NULL REFERENCES mae_results,
  base_price_cents        INTEGER NOT NULL CHECK (base_price_cents > 0),
  platform_fee_cents      INTEGER NOT NULL CHECK (platform_fee_cents >= 0),
  customer_price_cents    INTEGER NOT NULL,
  shop_net_cents          INTEGER NOT NULL,
  price_ceiling_cents     INTEGER NOT NULL,
  yia_multiplier          NUMERIC(4,3) NOT NULL CHECK (yia_multiplier BETWEEN 0.800 AND 1.250),
  scope_narrative         TEXT NOT NULL,
  appointment_window      TSTZRANGE NOT NULL,
  cancellation_policy     JSONB NOT NULL,
  expiry_at               TIMESTAMPTZ NOT NULL,
  budget_ceiling_exceeded BOOLEAN NOT NULL DEFAULT false,
  insurance_unverified    BOOLEAN NOT NULL DEFAULT false,
  scope_warning           BOOLEAN NOT NULL DEFAULT false,
  status                  VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  customer_confirmed_at   TIMESTAMPTZ,
  shop_confirmed_at       TIMESTAMPTZ,
  pdf_s3_key              VARCHAR(512),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- ext
  candidate_id            UUID NOT NULL REFERENCES mae_result_candidates,
  pricing_id              UUID NOT NULL REFERENCES pricing_decisions,
  jsr_version             INTEGER NOT NULL,
  composite_score         NUMERIC(6,4) NOT NULL,
  estimated_hours         NUMERIC(3,1) NOT NULL,
  snapshot                JSONB NOT NULL,            -- immutable copy of JSR, candidate and terms
  acknowledged_flags      TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  shop_ack_deadline       TIMESTAMPTZ,
  shop_auto_accepted      BOOLEAN NOT NULL DEFAULT false,
  status_reason           VARCHAR(60),
  decline_reason          TEXT,
  closed_at               TIMESTAMPTZ,
  pdf_status              VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (pdf_status IN ('PENDING','READY','FAILED')),
  pdf_attempts            SMALLINT NOT NULL DEFAULT 0 CHECK (pdf_attempts BETWEEN 0 AND 5),
  pdf_next_attempt_at     TIMESTAMPTZ,
  version                 INTEGER NOT NULL DEFAULT 1,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (customer_price_cents = base_price_cents + platform_fee_cents),
  CHECK (shop_net_cents = base_price_cents),
  CHECK (price_ceiling_cents = round(customer_price_cents * 1.15)),
  CHECK (status IN ('PENDING','CUSTOMER_CONFIRMED','SHOP_CONFIRMED','ACTIVATED','EXPIRED','DECLINED')),
  UNIQUE (mae_result_id, shop_id)
);
-- only one activated proposal per JSR (source), and only one live proposal per JSR at a time (ext)
CREATE UNIQUE INDEX uq_proposal_activated ON contract_proposals (jsr_id) WHERE status = 'ACTIVATED';
CREATE UNIQUE INDEX uq_proposal_live ON contract_proposals (jsr_id)
  WHERE status IN ('PENDING','CUSTOMER_CONFIRMED','SHOP_CONFIRMED');
CREATE INDEX idx_proposals_jsr_status ON contract_proposals (jsr_id, status);
CREATE INDEX idx_proposals_shop_status ON contract_proposals (shop_id, status);
CREATE INDEX idx_proposals_expiry ON contract_proposals (status, expiry_at) WHERE status = 'PENDING';
CREATE INDEX idx_proposals_ack ON contract_proposals (status, shop_ack_deadline) WHERE status = 'CUSTOMER_CONFIRMED';

-- ---------------------------------------------------------------------------------------------
-- Jobs, reservations, lifecycle, invoices, disputes
-- ---------------------------------------------------------------------------------------------
CREATE TABLE jobs (
  job_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id          UUID NOT NULL UNIQUE REFERENCES contract_proposals,
  jsr_id               UUID NOT NULL REFERENCES job_scope_records,
  shop_id              UUID NOT NULL REFERENCES shops,
  customer_id          UUID NOT NULL REFERENCES customers,
  status               VARCHAR(20) NOT NULL
                         CHECK (status IN ('ACTIVATED','ACKNOWLEDGED','IN_PROGRESS','COMPLETED','RATED','AUTO_RATED',
                                           'DISPUTED','NO_SHOW','SETTLED','REFUNDED')),
  scope_creep_flag     BOOLEAN NOT NULL DEFAULT false,
  appointment_window   TSTZRANGE NOT NULL,
  shop_acknowledged_at TIMESTAMPTZ,
  shop_arrived_at      TIMESTAMPTZ,
  job_started_at       TIMESTAMPTZ,
  job_completed_at     TIMESTAMPTZ,
  customer_rating      SMALLINT CHECK (customer_rating BETWEEN 1 AND 5),
  customer_rating_text VARCHAR(500),
  rated_at             TIMESTAMPTZ,
  payment_released_at  TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- ext
  estimated_hours      NUMERIC(3,1) NOT NULL,
  internal_rating      NUMERIC(2,1),                 -- 3.5 for AUTO_RATED; never shown as a customer review
  no_show_at           TIMESTAMPTZ,
  settled_at           TIMESTAMPTZ,
  payment_hold_reason  VARCHAR(40),
  score_applied        BOOLEAN NOT NULL DEFAULT false,
  address_removed_at   TIMESTAMPTZ,
  version              INTEGER NOT NULL DEFAULT 1,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_jobs_jsr_live ON jobs (jsr_id) WHERE status NOT IN ('NO_SHOW','REFUNDED');
CREATE INDEX idx_jobs_shop_status ON jobs (shop_id, status, appointment_window);
CREATE INDEX idx_jobs_customer_status ON jobs (customer_id, status, created_at DESC);

CREATE TABLE reservations (
  reservation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id        UUID NOT NULL REFERENCES shops,
  proposal_id    UUID NOT NULL UNIQUE REFERENCES contract_proposals,
  job_id         UUID REFERENCES jobs,
  slot           TSTZRANGE NOT NULL CHECK (NOT isempty(slot) AND lower_inc(slot) AND NOT upper_inc(slot)),
  status         VARCHAR(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RELEASED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at    TIMESTAMPTZ,
  release_reason VARCHAR(40),
  -- a shop can never hold two overlapping active reservations (half-open ranges)
  EXCLUDE USING GIST (shop_id WITH =, slot WITH &&) WHERE (status = 'ACTIVE')
);

CREATE TABLE job_lifecycle_events (
  event_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id         UUID NOT NULL REFERENCES jobs,
  event_type     VARCHAR(40) NOT NULL,
  from_status    VARCHAR(20),
  to_status      VARCHAR(20) NOT NULL,
  actor_identity UUID REFERENCES identities,
  actor_role     VARCHAR(10) NOT NULL,
  payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_jle_job ON job_lifecycle_events (job_id, occurred_at);

CREATE TABLE invoices (
  invoice_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id             UUID NOT NULL UNIQUE REFERENCES jobs,
  shop_id            UUID NOT NULL REFERENCES shops,
  submitted_at       TIMESTAMPTZ NOT NULL,
  line_items         JSONB NOT NULL,
  total_cents        INTEGER NOT NULL CHECK (total_cents >= 0),
  ceiling_cents      INTEGER NOT NULL,
  exceeds_ceiling    BOOLEAN NOT NULL,
  status             VARCHAR(20) NOT NULL DEFAULT 'SUBMITTED'
                       CHECK (status IN ('SUBMITTED','APPROVED','HELD','PAID','DISPUTED')),
  stripe_transfer_id VARCHAR(255),
  CHECK (exceeds_ceiling = (total_cents > ceiling_cents))
);

CREATE TABLE disputes (
  dispute_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id           UUID NOT NULL UNIQUE REFERENCES jobs,
  customer_id      UUID NOT NULL REFERENCES customers,
  shop_id          UUID NOT NULL REFERENCES shops,
  reason_code      VARCHAR(40) NOT NULL,
  description      TEXT NOT NULL,
  evidence_s3_keys TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  status           VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
  prior_job_status VARCHAR(20) NOT NULL,
  opened_at        TIMESTAMPTZ NOT NULL
);

CREATE TABLE dispute_resolutions (
  resolution_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id          UUID NOT NULL UNIQUE REFERENCES disputes,
  outcome             VARCHAR(10) NOT NULL CHECK (outcome IN ('RELEASE','PARTIAL','REFUND')),
  captured_cents      INTEGER NOT NULL CHECK (captured_cents >= 0),   -- charged to the customer
  shop_payout_cents   INTEGER NOT NULL CHECK (shop_payout_cents >= 0),
  notes               TEXT NOT NULL,
  resolved_by         UUID NOT NULL REFERENCES identities,
  resolved_at         TIMESTAMPTZ NOT NULL,
  CHECK (shop_payout_cents <= captured_cents)
);

-- ---------------------------------------------------------------------------------------------
-- Payments (status kept separate from job status), operations (durable dedupe) and ledger
-- ---------------------------------------------------------------------------------------------
CREATE TABLE payment_methods (
  payment_method_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        UUID NOT NULL REFERENCES customers,
  gateway            VARCHAR(10) NOT NULL CHECK (gateway IN ('fake','stripe')),
  gateway_method_ref VARCHAR(255) NOT NULL,          -- tokenized reference only; never card data
  brand              VARCHAR(20),
  last4              CHAR(4),
  is_default         BOOLEAN NOT NULL DEFAULT false,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at         TIMESTAMPTZ,
  UNIQUE (gateway, gateway_method_ref)
);
CREATE UNIQUE INDEX uq_default_method ON payment_methods (customer_id) WHERE is_default AND deleted_at IS NULL;

CREATE TABLE payments (
  payment_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id             UUID NOT NULL UNIQUE REFERENCES contract_proposals,
  job_id                  UUID UNIQUE REFERENCES jobs,
  customer_id             UUID NOT NULL REFERENCES customers,
  shop_id                 UUID NOT NULL REFERENCES shops,
  gateway                 VARCHAR(10) NOT NULL CHECK (gateway IN ('fake','stripe')),
  gateway_payment_ref     VARCHAR(255) UNIQUE,
  payment_method_id       UUID REFERENCES payment_methods,
  status                  VARCHAR(20) NOT NULL DEFAULT 'AUTH_PENDING'
                            CHECK (status IN ('AUTH_PENDING','REQUIRES_ACTION','AUTHORIZED','CAPTURE_PENDING','CAPTURED',
                                              'VOIDED','FAILED','AUTH_EXPIRED','REFUNDED','PARTIALLY_REFUNDED')),
  currency                CHAR(3) NOT NULL DEFAULT 'usd',
  amount_requested_cents  INTEGER NOT NULL CHECK (amount_requested_cents > 0),
  amount_authorized_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_authorized_cents >= 0),
  amount_captured_cents   INTEGER NOT NULL DEFAULT 0 CHECK (amount_captured_cents >= 0),
  amount_refunded_cents   INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded_cents >= 0),
  ceiling_cents           INTEGER NOT NULL,
  capture_before          TIMESTAMPTZ,
  transfer_ref            VARCHAR(255),
  transfer_status         VARCHAR(12) NOT NULL DEFAULT 'NONE' CHECK (transfer_status IN ('NONE','PENDING','CREATED','FAILED')),
  transfer_amount_cents   INTEGER NOT NULL DEFAULT 0 CHECK (transfer_amount_cents >= 0),
  failure_code            VARCHAR(60),
  version                 INTEGER NOT NULL DEFAULT 1,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (amount_captured_cents <= amount_authorized_cents),
  CHECK (amount_captured_cents <= ceiling_cents),
  CHECK (amount_refunded_cents <= amount_captured_cents),
  CHECK (transfer_amount_cents <= amount_captured_cents)
);

CREATE TABLE payment_operations (
  operation_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id      UUID NOT NULL REFERENCES payments,
  operation       VARCHAR(12) NOT NULL CHECK (operation IN ('AUTHORIZE','CAPTURE','VOID','REFUND','TRANSFER')),
  idempotency_key VARCHAR(120) NOT NULL UNIQUE,      -- sent to the gateway; kept beyond the 24h cache
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  status          VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCEEDED','FAILED','UNKNOWN')),
  gateway_ref     VARCHAR(255),
  error_code      VARCHAR(60),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ
);
-- exactly one live authorize / capture / transfer per payment: the concurrency guard for settlement
CREATE UNIQUE INDEX uq_payment_op_single ON payment_operations (payment_id, operation)
  WHERE operation IN ('AUTHORIZE','CAPTURE','TRANSFER','VOID') AND status <> 'FAILED';

CREATE TABLE ledger_entries (
  entry_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id   UUID NOT NULL REFERENCES payments,
  job_id       UUID REFERENCES jobs,
  operation_id UUID REFERENCES payment_operations,
  entry_type   VARCHAR(24) NOT NULL
                 CHECK (entry_type IN ('AUTHORIZATION','AUTH_VOID','AUTH_EXPIRED','CAPTURE','PLATFORM_FEE','SHOP_TRANSFER','REFUND')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  memo         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (operation_id, entry_type)
);

CREATE TABLE webhook_events (
  gateway      VARCHAR(10) NOT NULL,
  event_id     VARCHAR(255) NOT NULL,
  event_type   VARCHAR(80) NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  outcome      VARCHAR(20),
  PRIMARY KEY (gateway, event_id)
);

-- ---------------------------------------------------------------------------------------------
-- Performance, operations queue, notifications, audit
-- ---------------------------------------------------------------------------------------------
CREATE TABLE performance_score_events (
  event_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id    UUID NOT NULL REFERENCES shops,
  job_id     UUID NOT NULL REFERENCES jobs,
  kind       VARCHAR(12) NOT NULL CHECK (kind IN ('JOB_SCORE','ADJUSTMENT')),
  old_score  NUMERIC(4,2) NOT NULL,
  job_score  NUMERIC(4,2) NOT NULL,
  new_score  NUMERIC(4,2) NOT NULL,
  components JSONB NOT NULL,
  reason     VARCHAR(60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- a job is counted exactly once; later dispute outcomes are ADJUSTMENT rows, never a second count
CREATE UNIQUE INDEX uq_pse_job_score ON performance_score_events (job_id) WHERE kind = 'JOB_SCORE';
CREATE INDEX idx_pse_shop_created ON performance_score_events (shop_id, created_at DESC);

CREATE TABLE ops_queue_items (
  item_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type              VARCHAR(30) NOT NULL
                      CHECK (type IN ('JSR_NEEDS_REVIEW','PRICING_APPROVAL','NO_MATCH','MATCHING_FAILED','INVOICE_CEILING_BREACH',
                                      'DISPUTE','NO_SHOW','SCOPE_CREEP','SHOP_ACTIVATION','PERFORMANCE_REVIEW','PAYMENT_ISSUE')),
  priority          SMALLINT NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  status            VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
  subject_type      VARCHAR(20) NOT NULL,
  subject_id        UUID NOT NULL,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  sla_due_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ,
  resolved_by       UUID REFERENCES identities,
  resolution_action VARCHAR(40),
  resolution_notes  TEXT
);
CREATE UNIQUE INDEX uq_ops_open_item ON ops_queue_items (type, subject_id) WHERE status = 'OPEN';
CREATE INDEX idx_ops_queue ON ops_queue_items (status, priority, created_at);

CREATE TABLE notifications (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_id     UUID NOT NULL REFERENCES identities,
  kind            VARCHAR(40) NOT NULL,
  title           VARCHAR(160) NOT NULL,
  body            TEXT NOT NULL,
  entity_type     VARCHAR(20),
  entity_id       UUID,
  dedupe_key      VARCHAR(160) UNIQUE,
  read_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_notifications_identity ON notifications (identity_id, created_at DESC);

-- local mail adapter sink (production: SES or similar behind the same interface)
CREATE TABLE dev_mailbox (
  mail_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_id UUID REFERENCES identities,
  subject     VARCHAR(200) NOT NULL,
  body        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  audit_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at    TIMESTAMPTZ NOT NULL,
  actor_identity UUID,
  actor_role     VARCHAR(10) NOT NULL,
  action         VARCHAR(60) NOT NULL,
  entity_type    VARCHAR(30) NOT NULL,
  entity_id      UUID,
  detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id     VARCHAR(64),
  correlation_id UUID
);
CREATE INDEX idx_audit_entity ON audit_log (entity_type, entity_id, occurred_at);

-- ---------------------------------------------------------------------------------------------
-- Messaging: transactional outbox, consumer inbox, idempotency keys, settings
-- ---------------------------------------------------------------------------------------------
CREATE TABLE outbox (
  event_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  topic            VARCHAR(60) NOT NULL,
  partition_key    VARCHAR(64) NOT NULL,
  event_type       VARCHAR(60) NOT NULL,
  schema_version   SMALLINT NOT NULL DEFAULT 1,
  correlation_id   UUID NOT NULL,
  payload          JSONB NOT NULL,
  occurred_at      TIMESTAMPTZ NOT NULL,
  created_seq      BIGSERIAL,
  published_at     TIMESTAMPTZ,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  dead_lettered_at TIMESTAMPTZ
);
CREATE INDEX idx_outbox_unpublished ON outbox (created_seq) WHERE published_at IS NULL AND dead_lettered_at IS NULL;

CREATE TABLE inbox (
  consumer     VARCHAR(60) NOT NULL,
  event_id     UUID NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE dead_letters (
  dead_letter_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  consumer       VARCHAR(60) NOT NULL,
  topic          VARCHAR(60) NOT NULL,
  event_id       UUID,
  payload        JSONB NOT NULL,
  error          TEXT NOT NULL,
  attempts       INTEGER NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- durable idempotency record for critical (money / activation) operations; the 24h response
-- cache for ordinary endpoints lives in Redis.
CREATE TABLE idempotency_keys (
  identity_id  UUID NOT NULL,
  method       VARCHAR(8) NOT NULL,
  path         VARCHAR(255) NOT NULL,
  key          UUID NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  status_code  SMALLINT,
  response     JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (identity_id, method, path, key)
);

CREATE TABLE system_settings (
  key        VARCHAR(60) PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------
-- Immutability: audit and history tables are append-only
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% not allowed)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_log','job_lifecycle_events','performance_score_events','ledger_entries',
                           'mae_results','mae_result_candidates','jsr_revisions','supply_gaps','dispute_resolutions']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_mutation()',
                   'trg_' || t || '_immutable', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()',
                   'trg_' || t || '_no_truncate', t);
  END LOOP;
END $$;

-- Confirmed commercial terms of a proposal can never change after creation.
CREATE FUNCTION forbid_proposal_term_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.base_price_cents, NEW.platform_fee_cents, NEW.customer_price_cents, NEW.shop_net_cents, NEW.price_ceiling_cents,
      NEW.yia_multiplier, NEW.appointment_window, NEW.scope_narrative, NEW.snapshot, NEW.jsr_id, NEW.shop_id, NEW.customer_id,
      NEW.cancellation_policy, NEW.expiry_at)
     IS DISTINCT FROM
     (OLD.base_price_cents, OLD.platform_fee_cents, OLD.customer_price_cents, OLD.shop_net_cents, OLD.price_ceiling_cents,
      OLD.yia_multiplier, OLD.appointment_window, OLD.scope_narrative, OLD.snapshot, OLD.jsr_id, OLD.shop_id, OLD.customer_id,
      OLD.cancellation_policy, OLD.expiry_at)
  THEN
    RAISE EXCEPTION 'contract proposal terms are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('ACTIVATED','DECLINED','EXPIRED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'proposal is in terminal state %', OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_proposal_terms BEFORE UPDATE ON contract_proposals
  FOR EACH ROW EXECUTE FUNCTION forbid_proposal_term_change();
CREATE TRIGGER trg_proposal_no_delete BEFORE DELETE ON contract_proposals
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
