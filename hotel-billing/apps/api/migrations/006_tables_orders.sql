-- Sprint 5: floor (sections and tables) and orders. Order lines store SNAPSHOTS of name, price and tax,
-- so later menu edits never change an order. Variant and add-on ids are kept without foreign keys on purpose.

CREATE TABLE table_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  name text NOT NULL,
  sort_order int NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, outlet_id, name),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id)
);

CREATE TABLE dining_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  section_id uuid NOT NULL,
  number text NOT NULL,
  capacity int NOT NULL DEFAULT 4 CHECK (capacity BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, outlet_id, number),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, section_id) REFERENCES table_sections (tenant_id, id)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('dine_in','takeaway','delivery')),
  table_id uuid,
  token_no int,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled','merged','closed')),
  pax int CHECK (pax IS NULL OR pax >= 1),
  captain_id uuid,
  customer_name text, customer_phone text, delivery_address text, note text,
  merged_into uuid,
  cancel_reason text,
  created_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, table_id) REFERENCES dining_tables (tenant_id, id),
  CHECK (type <> 'dine_in' OR (table_id IS NOT NULL AND pax IS NOT NULL)),
  CHECK (type = 'dine_in' OR table_id IS NULL)
);
-- A table can have only one open order. The database enforces it, so two waiters cannot both open it.
CREATE UNIQUE INDEX orders_one_open_per_table ON orders (tenant_id, table_id) WHERE status = 'open' AND table_id IS NOT NULL;
CREATE INDEX orders_open_idx ON orders (tenant_id, outlet_id, status, opened_at);

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL,
  item_id uuid NOT NULL,
  variant_id uuid,                      -- snapshot only
  name text NOT NULL,                   -- snapshots
  variant_name text,
  tax_code text NOT NULL,
  kitchen_section text,
  unit_price_paise int NOT NULL CHECK (unit_price_paise >= 0),
  qty int NOT NULL CHECK (qty BETWEEN 1 AND 99),
  note text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','cancelled')),
  added_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX order_items_order_idx ON order_items (tenant_id, order_id);

CREATE TABLE order_item_addons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_item_id uuid NOT NULL,
  addon_id uuid,                        -- snapshot only
  name text NOT NULL,
  price_paise int NOT NULL CHECK (price_paise >= 0),
  FOREIGN KEY (tenant_id, order_item_id) REFERENCES order_items (tenant_id, id)
);
CREATE INDEX order_item_addons_idx ON order_item_addons (tenant_id, order_item_id);

CREATE TABLE token_counters (            -- takeaway/delivery token numbers, restart every day per outlet
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  day date NOT NULL,
  last int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, outlet_id, day),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id)
);

CREATE TABLE idempotency_keys (          -- a retried request (flaky network, offline sync) never creates a duplicate
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key text NOT NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['table_sections','dining_tables','orders','order_items','order_item_addons','token_counters','idempotency_keys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hb_app', t);
  END LOOP;
END $$;
-- Orders are never deleted by the app.
REVOKE DELETE ON orders, order_items FROM hb_app;
