-- Sprint 7: bills, invoice numbering, tax summary. Bills are never deleted: a wrong bill is cancelled,
-- and its number stays in the series, marked cancelled.

-- A billed order keeps its table until it is paid (Sprint 8) or the bill is cancelled.
ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('open','billed','cancelled','merged','closed'));
DROP INDEX orders_one_open_per_table;
CREATE UNIQUE INDEX orders_one_open_per_table ON orders (tenant_id, table_id) WHERE status IN ('open','billed') AND table_id IS NOT NULL;

-- One invoice series per hotel (one GSTIN) per financial year, so numbers are unique across outlets.
CREATE TABLE invoice_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id), fy text NOT NULL, last int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, fy)
);

CREATE TABLE bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  invoice_no text NOT NULL,
  fy text NOT NULL,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','paid','cancelled')),
  issued_at timestamptz NOT NULL DEFAULT now(),
  price_includes_tax boolean NOT NULL,
  composition boolean NOT NULL,
  subtotal_paise int NOT NULL, discount_paise int NOT NULL DEFAULT 0,
  discount_kind text, discount_value numeric, discount_reason text, discount_approved_by uuid,
  service_charge_percent numeric NOT NULL DEFAULT 0, service_charge_paise int NOT NULL DEFAULT 0,
  packaging_paise int NOT NULL DEFAULT 0, delivery_paise int NOT NULL DEFAULT 0,
  taxable_paise int NOT NULL, cgst_paise int NOT NULL, sgst_paise int NOT NULL,
  round_off_paise int NOT NULL, total_paise int NOT NULL,
  seller jsonb NOT NULL,                 -- snapshot of name, GSTIN, FSSAI, address at the time of billing
  customer jsonb,                        -- optional name and GSTIN (B2B invoice)
  print_count int NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  cancelled_by uuid, cancel_reason text, cancelled_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, invoice_no),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);
CREATE INDEX bills_order_idx ON bills (tenant_id, order_id);
CREATE INDEX bills_outlet_idx ON bills (tenant_id, outlet_id, issued_at);

CREATE TABLE bill_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bill_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  name text NOT NULL, variant_name text, addons text,
  qty int NOT NULL, unit_price_paise int NOT NULL,        -- unit price including add-ons
  tax_code text NOT NULL, rate_percent numeric NOT NULL,
  gross_paise int NOT NULL, discount_paise int NOT NULL, taxable_paise int NOT NULL,
  FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id)
);
CREATE INDEX bill_lines_bill_idx ON bill_lines (tenant_id, bill_id);

CREATE TABLE bill_taxes (                  -- the tax summary, one row per rate
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bill_id uuid NOT NULL,
  rate_percent numeric NOT NULL,
  taxable_paise int NOT NULL, cgst_paise int NOT NULL, sgst_paise int NOT NULL,
  PRIMARY KEY (tenant_id, bill_id, rate_percent),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id)
);

ALTER TABLE order_items ADD COLUMN bill_id uuid, ADD FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['invoice_counters','bills','bill_lines','bill_taxes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON invoice_counters, bills TO hb_app;
GRANT SELECT, INSERT ON bill_lines, bill_taxes TO hb_app;      -- bill contents can never be changed or deleted by the app
