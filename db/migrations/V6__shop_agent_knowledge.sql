-- What a shop's agent knows beyond its fixed rules (owner decision, 2026-11-28).
--
-- shop_agents holds the exact values the matching filter needs (trades, area, job size, hours).
-- Everything else an owner tells the agent in training — who supplies materials, what they
-- specialise in or refuse, property types, warranty, where the agent may bend a rule, what always
-- needs the owner's OK — is kept here as short statements, one per row, grouped by topic. This is
-- the material the agent answers other agents from. Nothing here changes an existing table.
--
-- A statement is never edited: a correction retires the old row and adds a new one, so what the
-- agent knew at any time can be reconstructed.
CREATE TABLE shop_agent_knowledge (
  knowledge_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id      UUID NOT NULL REFERENCES shops,
  topic        VARCHAR(20) NOT NULL CHECK (topic IN ('specialty', 'exclusion', 'materials', 'property', 'experience', 'warranty', 'payment', 'flexibility', 'approval', 'other')),
  -- the trade the statement is about, when it is about one; the platform's four trades only
  trade        VARCHAR(20) CHECK (trade IN ('HVAC', 'Plumbing', 'Electrical', 'General')),
  statement    TEXT NOT NULL CHECK (char_length(statement) BETWEEN 2 AND 300),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at   TIMESTAMPTZ,
  seq          BIGSERIAL
);
CREATE INDEX idx_shop_agent_knowledge_shop ON shop_agent_knowledge (shop_id, seq) WHERE retired_at IS NULL;

ALTER TABLE shop_agent_knowledge ENABLE ROW LEVEL SECURITY;
CREATE POLICY shop_agent_knowledge_tenant ON shop_agent_knowledge
  USING (app_privileged() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR shop_id = app_shop_id());
