-- Application role privileges and row-level security (defense in depth behind API authorization).
-- The API connects as fixerity_app (not the table owner, so RLS applies) and sets, per transaction:
--   app.role        customer | shop | ops | service
--   app.customer_id / app.shop_id   tenant ids derived from the verified JWT (never from the request body)

GRANT USAGE ON SCHEMA public TO fixerity_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fixerity_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fixerity_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fixerity_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO fixerity_app;
-- history tables: the app may only append
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, job_lifecycle_events, performance_score_events, ledger_entries,
  mae_results, mae_result_candidates, jsr_revisions, supply_gaps, dispute_resolutions FROM fixerity_app;
REVOKE ALL ON schema_migrations FROM fixerity_app;

CREATE FUNCTION app_role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT coalesce(current_setting('app.role', true), '') $$;
CREATE FUNCTION app_customer_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.customer_id', true), '')::uuid $$;
CREATE FUNCTION app_shop_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.shop_id', true), '')::uuid $$;
CREATE FUNCTION app_privileged() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT app_role() IN ('ops', 'service') $$;

ALTER TABLE job_scope_records  ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices           ENABLE ROW LEVEL SECURITY;
ALTER TABLE disputes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments           ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_methods    ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_agents        ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservations       ENABLE ROW LEVEL SECURITY;

CREATE POLICY jsr_tenant ON job_scope_records
  USING (app_privileged() OR customer_id = app_customer_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id());

CREATE POLICY proposal_tenant ON contract_proposals
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id());

CREATE POLICY job_tenant ON jobs
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id());

CREATE POLICY invoice_tenant ON invoices
  USING (app_privileged() OR shop_id = app_shop_id()
         OR EXISTS (SELECT 1 FROM jobs j WHERE j.job_id = invoices.job_id AND j.customer_id = app_customer_id()))
  WITH CHECK (app_privileged() OR shop_id = app_shop_id());

CREATE POLICY dispute_tenant ON disputes
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id());

CREATE POLICY payment_tenant ON payments
  USING (app_privileged() OR customer_id = app_customer_id() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged());

CREATE POLICY payment_method_tenant ON payment_methods
  USING (app_privileged() OR customer_id = app_customer_id())
  WITH CHECK (app_privileged() OR customer_id = app_customer_id());

CREATE POLICY shop_agent_tenant ON shop_agents
  USING (app_privileged() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged() OR shop_id = app_shop_id());

CREATE POLICY reservation_tenant ON reservations
  USING (app_privileged() OR shop_id = app_shop_id())
  WITH CHECK (app_privileged());
