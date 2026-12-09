-- Automatic pricing mode (YIA_ADVISORY_MODE=false): the pricing agent's recommendation, already limited to the
-- allowed band, is applied without an Operations decision so a request can go on to its proposal by itself.
-- Such a decision is recorded as AUTO_APPLIED. Like the audited FALLBACK it has no staff id; every human
-- decision still must carry one. Nothing else about pricing_decisions changes, and no row is modified.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'pricing_decisions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%FALLBACK%'
  LOOP
    EXECUTE format('ALTER TABLE pricing_decisions DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE pricing_decisions
  ADD CONSTRAINT pricing_decisions_decision_check CHECK (decision IN ('APPROVED', 'OVERRIDDEN', 'NO_ADJUSTMENT', 'FALLBACK', 'AUTO_APPLIED'));

-- every human decision carries the staff id; only the two audited automatic outcomes may omit it
ALTER TABLE pricing_decisions
  ADD CONSTRAINT pricing_decisions_staff_check CHECK (decision IS NULL OR decision IN ('FALLBACK', 'AUTO_APPLIED') OR decided_by IS NOT NULL);
