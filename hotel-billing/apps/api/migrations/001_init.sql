-- Sprint 1 foundation: tenants, outlets, users, config, audit log, GST rate table.
-- Tenant tables: tenant_id NOT NULL + ENABLE and FORCE row level security.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ===== Platform tables (no tenant_id; managed by Super Admin via owner connection) =====
CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  gstin       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gst_rates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code           text NOT NULL,                 -- e.g. FOOD_5, FOOD_18, SERVICE
  rate_percent   numeric(5,2) NOT NULL CHECK (rate_percent >= 0),
  effective_from date NOT NULL,
  UNIQUE (code, effective_from)
);

-- ===== Tenant tables =====
CREATE TABLE outlets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL,
  type       text NOT NULL DEFAULT 'restaurant',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outlets_tenant_idx ON outlets (tenant_id, id);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  email         text NOT NULL,
  full_name     text NOT NULL,
  role          text NOT NULL CHECK (role IN ('owner','manager','cashier','waiter','kitchen','store')),
  password_hash text,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);
CREATE INDEX users_tenant_idx ON users (tenant_id, id);

CREATE TABLE tenant_config (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  key        text NOT NULL,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE audit_logs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  actor_id   uuid,
  action     text NOT NULL,
  entity     text,
  entity_id  text,
  details    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_idx ON audit_logs (tenant_id, created_at DESC);

-- ===== Row level security =====
-- Current tenant comes only from the transaction-local setting app.tenant_id.
CREATE FUNCTION current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['outlets','users','tenant_config','audit_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

-- A tenant may only see its own row in tenants.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants FOR SELECT USING (id = current_tenant_id());

-- ===== Grants for the app role =====
GRANT USAGE ON SCHEMA public TO hb_app;
GRANT SELECT ON tenants, gst_rates TO hb_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON outlets, users, tenant_config TO hb_app;
-- Audit log is append-only for the app.
GRANT SELECT, INSERT ON audit_logs TO hb_app;
