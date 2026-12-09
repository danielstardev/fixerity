-- Extensions needed by the pipeline, activation and the local fake payment gateway.

-- Two more pipeline stages: a failed payment hold and an offered re-match after a no-show.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'job_scope_records'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%MATCHING_TIMEOUT%';
  EXECUTE format('ALTER TABLE job_scope_records DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE job_scope_records ADD CONSTRAINT job_scope_records_pipeline_stage_check
  CHECK (pipeline_stage IN ('CLARIFYING','NEEDS_REVIEW','QUEUED_FOR_MATCHING','MATCHING','MATCHING_TIMEOUT','NO_MATCH',
    'AWAITING_PRICING','PROPOSAL_PENDING','AWAITING_SHOP','ACTIVATING','ACTIVATED','CANDIDATES_EXHAUSTED','CANCELLED',
    'PAYMENT_FAILED','REMATCH_OFFERED'));

-- PII-stripped, normalized intake text (max 500), kept so clarification rounds can re-classify.
ALTER TABLE job_scope_records ADD COLUMN normalized_text VARCHAR(500);

-- Ops may approve a breaching invoice at (or below) the contract ceiling; the original total is kept.
ALTER TABLE invoices ADD COLUMN approved_total_cents INTEGER
  CHECK (approved_total_cents IS NULL OR (approved_total_cents > 0 AND approved_total_cents <= ceiling_cents));

-- ---------------------------------------------------------------------------------------------
-- Local FAKE payment gateway state. It stands in for an external processor in demo mode only:
-- no real money moves. The application never reads these tables directly; it goes through the
-- PaymentGateway interface exactly as it would for Stripe.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE fake_gateway_intents (
  intent_ref              VARCHAR(64) PRIMARY KEY,
  idempotency_key         VARCHAR(120) NOT NULL UNIQUE,
  method_ref              VARCHAR(255) NOT NULL,
  amount_cents            INTEGER NOT NULL CHECK (amount_cents > 0),
  status                  VARCHAR(24) NOT NULL
                            CHECK (status IN ('requires_action','requires_capture','succeeded','canceled','failed')),
  amount_capturable_cents INTEGER NOT NULL DEFAULT 0,
  amount_captured_cents   INTEGER NOT NULL DEFAULT 0,
  amount_refunded_cents   INTEGER NOT NULL DEFAULT 0,
  capture_before          TIMESTAMPTZ,
  failure_code            VARCHAR(60),
  created_at              TIMESTAMPTZ NOT NULL
);

CREATE TABLE fake_gateway_operations (
  idempotency_key VARCHAR(120) PRIMARY KEY,
  kind            VARCHAR(12) NOT NULL CHECK (kind IN ('capture','cancel','refund','transfer')),
  intent_ref      VARCHAR(64),
  amount_cents    INTEGER NOT NULL DEFAULT 0,
  result_ref      VARCHAR(64),
  created_at      TIMESTAMPTZ NOT NULL
);

CREATE TABLE fake_gateway_events (
  event_id     VARCHAR(64) PRIMARY KEY,
  event_type   VARCHAR(80) NOT NULL,
  payload      JSONB NOT NULL,
  created_seq  BIGSERIAL,
  delivered_at TIMESTAMPTZ
);
