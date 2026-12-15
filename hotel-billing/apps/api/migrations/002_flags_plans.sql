-- Plans, feature flags (platform-defined) and per-tenant overrides.
ALTER TABLE tenants ADD COLUMN plan text NOT NULL DEFAULT 'basic' CHECK (plan IN ('basic','pro','enterprise'));

CREATE TABLE feature_flags (
  key              text PRIMARY KEY,
  description      text NOT NULL DEFAULT '',
  default_enabled  boolean NOT NULL DEFAULT false,
  plans            text[] NOT NULL DEFAULT '{}',        -- plans that always get the feature
  rollout_percent  int NOT NULL DEFAULT 0 CHECK (rollout_percent BETWEEN 0 AND 100)
);

CREATE TABLE tenant_feature_overrides (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  key        text NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
  enabled    boolean NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
ALTER TABLE tenant_feature_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_feature_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_feature_overrides
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

GRANT SELECT ON feature_flags TO hb_app;
GRANT SELECT ON tenant_feature_overrides TO hb_app;   -- only Super Admin changes overrides

INSERT INTO feature_flags (key, description, default_enabled, plans) VALUES
  ('module.inventory', 'Inventory and recipes', false, '{pro,enterprise}'),
  ('module.rooms',     'Room folio and PMS',    false, '{enterprise}'),
  ('module.qr_menu',   'QR menu self-order',    false, '{pro,enterprise}');
