-- The source allows one ACTIVATED proposal per JSR. After a shop no-show the customer may be
-- matched again for the same request, which needs a second activation. The no-show proposal stays
-- ACTIVATED (terminal, immutable history) but is marked superseded, and the uniqueness rule applies
-- to activated proposals that have not been superseded. Recorded in docs/implementation-status.md.
ALTER TABLE contract_proposals ADD COLUMN superseded_at TIMESTAMPTZ;

DROP INDEX uq_proposal_activated;
CREATE UNIQUE INDEX uq_proposal_activated ON contract_proposals (jsr_id)
  WHERE status = 'ACTIVATED' AND superseded_at IS NULL;
