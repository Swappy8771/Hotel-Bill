-- Sprint 4: menu. Money is integer paise. Composite foreign keys (tenant_id, id) mean a row can
-- never point at another hotel's row, even if application code had a bug.

CREATE TABLE kitchen_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  sort_order int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX categories_name_uq ON categories (tenant_id, lower(name));

CREATE TABLE items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  category_id uuid NOT NULL,
  name text NOT NULL,
  description text,
  food_type text NOT NULL DEFAULT 'veg' CHECK (food_type IN ('veg','non_veg','egg','none')),
  tax_code text NOT NULL,                       -- a code from gst_rates, e.g. FOOD_5
  kitchen_section_id uuid,
  price_paise int NOT NULL CHECK (price_paise >= 0),
  available boolean NOT NULL DEFAULT true,      -- "out of stock" toggle
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id),
  FOREIGN KEY (tenant_id, kitchen_section_id) REFERENCES kitchen_sections (tenant_id, id)
);
CREATE UNIQUE INDEX items_name_uq ON items (tenant_id, category_id, lower(name));
CREATE INDEX items_cat_idx ON items (tenant_id, category_id);

CREATE TABLE item_variants (                    -- e.g. Half / Full. If present, the variant price is used.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  item_id uuid NOT NULL,
  name text NOT NULL,
  price_paise int NOT NULL CHECK (price_paise >= 0),
  sort_order int NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, item_id, name),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE addon_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  min_select int NOT NULL DEFAULT 0 CHECK (min_select >= 0),
  max_select int NOT NULL DEFAULT 1 CHECK (max_select >= 1),
  active boolean NOT NULL DEFAULT true,
  CHECK (min_select <= max_select),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE addons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  name text NOT NULL,
  price_paise int NOT NULL DEFAULT 0 CHECK (price_paise >= 0),
  available boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, group_id, name),
  FOREIGN KEY (tenant_id, group_id) REFERENCES addon_groups (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE item_addon_groups (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  item_id uuid NOT NULL,
  group_id uuid NOT NULL,
  sort_order int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, item_id, group_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, group_id) REFERENCES addon_groups (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE outlet_item_overrides (             -- per-outlet price and availability
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  item_id uuid NOT NULL,
  price_paise int CHECK (price_paise >= 0),      -- null = use the item's price
  available boolean,                              -- null = use the item's availability
  PRIMARY KEY (tenant_id, outlet_id, item_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id) ON DELETE CASCADE
);
-- outlets needs a (tenant_id, id) key so the override can reference it
ALTER TABLE outlets ADD CONSTRAINT outlets_tenant_id_uq UNIQUE (tenant_id, id);
ALTER TABLE outlet_item_overrides ADD FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id) ON DELETE CASCADE;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kitchen_sections','categories','items','item_variants','addon_groups','addons','item_addon_groups','outlet_item_overrides'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hb_app', t);
  END LOOP;
END $$;

-- Default kitchen sections for hotels that already exist (new hotels get them at onboarding).
INSERT INTO kitchen_sections (tenant_id, name) SELECT id, 'Kitchen' FROM tenants;
INSERT INTO kitchen_sections (tenant_id, name) SELECT id, 'Bar' FROM tenants;
