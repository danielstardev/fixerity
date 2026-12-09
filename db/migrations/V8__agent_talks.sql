-- Agent-to-agent conversations (owner decision, 2026-12-07).
--
-- After the matching engine has ranked the shops, the customer's agent talks with the agent of each of the
-- top three candidates: one short conversation per candidate. The conversation informs the customer; it never
-- changes the ranking, the price or the appointment, and it books nothing.
--
-- agent_talks holds one row per candidate of a matching result; agent_talk_messages the lines, in order.
-- Both carry the customer and the shop so each party reads only its own conversations. Nothing existing changes.
CREATE TABLE agent_talks (
  talk_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mae_result_id UUID NOT NULL REFERENCES mae_results,
  candidate_id  UUID NOT NULL UNIQUE REFERENCES mae_result_candidates,
  jsr_id        UUID NOT NULL REFERENCES job_scope_records,
  customer_id   UUID NOT NULL REFERENCES customers,
  shop_id       UUID NOT NULL REFERENCES shops,
  status        VARCHAR(8) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DONE', 'FAILED')),
  -- FAILED only: TIMEOUT (did not finish in time), SUPERSEDED (the request moved on), DISABLED
  status_reason VARCHAR(20),
  -- DONE only: the customer's agent's reading of the conversation, and its one-sentence summary for the customer
  fit           VARCHAR(8) CHECK (fit IN ('GOOD', 'OK', 'CONCERN')),
  summary       VARCHAR(400),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  CHECK ((status = 'OPEN') = (finished_at IS NULL))
);
CREATE INDEX idx_agent_talks_result ON agent_talks (mae_result_id);
CREATE INDEX idx_agent_talks_open ON agent_talks (created_at) WHERE status = 'OPEN';
CREATE INDEX idx_agent_talks_shop ON agent_talks (shop_id, created_at DESC);

CREATE TABLE agent_talk_messages (
  message_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  talk_id     UUID NOT NULL REFERENCES agent_talks,
  customer_id UUID NOT NULL REFERENCES customers,
  shop_id     UUID NOT NULL REFERENCES shops,
  seq         SMALLINT NOT NULL CHECK (seq BETWEEN 1 AND 12),
  author      VARCHAR(14) NOT NULL CHECK (author IN ('customer_agent', 'shop_agent')),
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1200),
  -- who wrote the line: the language model, or the plain writer used when no model is available
  source      VARCHAR(8) NOT NULL CHECK (source IN ('openai', 'local')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (talk_id, seq)
);

ALTER TABLE agent_talks ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_talks_tenant ON agent_talks
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged());
ALTER TABLE agent_talk_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_talk_messages_tenant ON agent_talk_messages
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged());
