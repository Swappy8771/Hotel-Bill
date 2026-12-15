-- Sprint 8: payments, refunds with credit notes, business day (cash drawer) and the day-end report.

-- Credit notes get their own number series next to invoices.
ALTER TABLE invoice_counters ADD COLUMN series text NOT NULL DEFAULT 'INV';
ALTER TABLE invoice_counters DROP CONSTRAINT invoice_counters_pkey;
ALTER TABLE invoice_counters ADD PRIMARY KEY (tenant_id, series, fy);

ALTER TABLE bills DROP CONSTRAINT bills_status_check;
ALTER TABLE bills ADD CONSTRAINT bills_status_check CHECK (status IN ('issued','paid','cancelled','credited'));
ALTER TABLE bills ADD COLUMN paid_at timestamptz;
GRANT UPDATE (paid_at) ON bills TO hb_app;

ALTER TABLE dining_tables ADD COLUMN cleaning boolean NOT NULL DEFAULT false;    -- set when a table's bill is paid, cleared when staff mark it clean

ALTER TABLE print_jobs DROP CONSTRAINT print_jobs_kind_check;
ALTER TABLE print_jobs ADD CONSTRAINT print_jobs_kind_check CHECK (kind IN ('kot','bill','test','report'));

CREATE TABLE business_days (                       -- one open day per outlet = one cash drawer
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  opened_at timestamptz NOT NULL DEFAULT now(), opened_by uuid NOT NULL,
  opening_float_paise int NOT NULL CHECK (opening_float_paise >= 0),
  closed_at timestamptz, closed_by uuid,
  counted_cash_paise int, expected_cash_paise int, variance_paise int, note text,
  report jsonb,                                    -- frozen at close, so the day-end report never changes
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id)
);
CREATE UNIQUE INDEX one_open_day_per_outlet ON business_days (tenant_id, outlet_id) WHERE status = 'open';
CREATE INDEX business_days_idx ON business_days (tenant_id, outlet_id, opened_at DESC);

CREATE FUNCTION forbid_closed_day_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'closed' THEN RAISE EXCEPTION 'A closed business day cannot be changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closed_day_is_final BEFORE UPDATE ON business_days FOR EACH ROW EXECUTE FUNCTION forbid_closed_day_change();

CREATE TABLE credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL, bill_id uuid NOT NULL,
  note_no text NOT NULL, fy text NOT NULL,
  reason text NOT NULL,
  subtotal_paise int NOT NULL, discount_paise int NOT NULL, service_charge_paise int NOT NULL, packaging_paise int NOT NULL, delivery_paise int NOT NULL,
  taxable_paise int NOT NULL, cgst_paise int NOT NULL, sgst_paise int NOT NULL, round_off_paise int NOT NULL, total_paise int NOT NULL,
  taxes jsonb NOT NULL,
  created_by uuid NOT NULL, approved_by uuid,
  business_day_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, note_no), UNIQUE (tenant_id, bill_id),   -- one credit note per bill (full refunds only for now)
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id),
  FOREIGN KEY (tenant_id, business_day_id) REFERENCES business_days (tenant_id, id)
);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL, bill_id uuid NOT NULL, business_day_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','refund')),
  mode text NOT NULL CHECK (mode IN ('cash','card','upi')),
  amount_paise int NOT NULL CHECK (amount_paise > 0),        -- the amount applied to the bill
  tendered_paise int NOT NULL, change_paise int NOT NULL DEFAULT 0,   -- cash handed over and change given back
  reference text,
  credit_note_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES bills (tenant_id, id),
  FOREIGN KEY (tenant_id, business_day_id) REFERENCES business_days (tenant_id, id),
  FOREIGN KEY (tenant_id, credit_note_id) REFERENCES credit_notes (tenant_id, id),
  CHECK (tendered_paise - change_paise = amount_paise OR kind = 'refund')
);
CREATE INDEX payments_bill_idx ON payments (tenant_id, bill_id);
CREATE INDEX payments_day_idx ON payments (tenant_id, business_day_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_days','credit_notes','payments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON payments, credit_notes TO hb_app;       -- money records can never be changed or deleted
GRANT SELECT, INSERT, UPDATE ON business_days TO hb_app;        -- update only closes an open day (trigger enforces)

-- New permissions. Cashiers open the day, managers and owners also close it.
INSERT INTO role_permissions (tenant_id, role, permission)
SELECT t.id, r.role, r.perm FROM tenants t CROSS JOIN (VALUES
  ('owner','day.open'),('manager','day.open'),('cashier','day.open'),('owner','day.close'),('manager','day.close')) AS r(role, perm)
ON CONFLICT DO NOTHING;
