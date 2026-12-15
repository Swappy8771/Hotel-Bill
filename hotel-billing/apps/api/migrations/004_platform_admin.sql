-- Sprint 3: Super Admin accounts (mandatory 2FA), platform audit log, business profile, GST seed.
CREATE TABLE platform_users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text NOT NULL UNIQUE,
  full_name       text NOT NULL,
  role            text NOT NULL CHECK (role IN ('super_admin','support','finance')),
  password_hash   text NOT NULL,
  totp_secret     text NOT NULL,                 -- 2FA is mandatory: no account without it
  active          boolean NOT NULL DEFAULT true,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform_audit_logs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id   uuid,
  action     text NOT NULL,
  tenant_id  uuid,
  details    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- hb_app is deliberately given NO access to these two tables.

ALTER TABLE tenants ADD COLUMN fssai text, ADD COLUMN address text;
CREATE POLICY tenant_self_update ON tenants FOR UPDATE
  USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());
GRANT UPDATE (name, gstin, fssai, address) ON tenants TO hb_app;

-- Starting GST codes. VERIFY WITH A CA BEFORE USE. Rates live here, never in code.
INSERT INTO gst_rates (code, rate_percent, effective_from) VALUES
  ('FOOD_5', 5, '2019-10-01'), ('FOOD_18', 18, '2019-10-01'), ('EXEMPT', 0, '2019-10-01');
