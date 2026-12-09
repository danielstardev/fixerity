-- Conversational agents (owner decision, 2026-11-26): a shop owner trains the shop's agent, and a
-- customer briefs their agent, by talking to it. The agent turns what was said into the same
-- structured records as before (shop_agents, job_scope_records); nothing is configured by hand.
--
-- agent_messages keeps the conversation and, on the agent's turns, the draft it has understood so
-- far (`state`), so a conversation can continue across page loads before a record can be written.
CREATE TABLE agent_messages (
  message_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope       VARCHAR(10) NOT NULL CHECK (scope IN ('shop', 'customer')),
  shop_id     UUID REFERENCES shops,
  customer_id UUID REFERENCES customers,
  thread_id   UUID NOT NULL,
  author      VARCHAR(6) NOT NULL CHECK (author IN ('user', 'agent')),
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  state       JSONB,                       -- agent turns only: what the agent has understood so far
  jsr_id      UUID REFERENCES job_scope_records,   -- customer thread: the request this brief produced
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  seq         BIGSERIAL,
  CHECK ((scope = 'shop' AND shop_id IS NOT NULL AND customer_id IS NULL)
      OR (scope = 'customer' AND customer_id IS NOT NULL AND shop_id IS NULL))
);
CREATE INDEX idx_agent_messages_shop ON agent_messages (shop_id, seq) WHERE shop_id IS NOT NULL;
CREATE INDEX idx_agent_messages_customer ON agent_messages (customer_id, seq) WHERE customer_id IS NOT NULL;

ALTER TABLE agent_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_messages_tenant ON agent_messages
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id());

-- What the customer told their agent to insist on when choosing a pro. Applied by the matching
-- engine as a hard filter after the platform's own filters:
--   { "min_performance_score": 9.0, "min_jobs_completed": 5 }
-- Other things the customer said (materials, payment wishes) are kept as notes for the record.
ALTER TABLE job_scope_records ADD COLUMN match_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;
