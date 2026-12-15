-- Sprint 6: kitchen tickets (KOT), voids, printers, print agents and the print job queue.

CREATE TABLE kot_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id), outlet_id uuid NOT NULL, day date NOT NULL, last int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, outlet_id, day),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id)
);

CREATE TABLE kots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  kot_no int NOT NULL,
  kind text NOT NULL DEFAULT 'order' CHECK (kind IN ('order','void')),   -- a void ticket tells the kitchen to stop
  section text NOT NULL,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','preparing','ready','served')),
  lines jsonb NOT NULL,                                                   -- snapshot of what was sent
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);
CREATE INDEX kots_active_idx ON kots (tenant_id, outlet_id, status, created_at);

ALTER TABLE order_items
  ADD COLUMN kot_id uuid, ADD COLUMN void_reason text, ADD COLUMN voided_by uuid, ADD COLUMN approved_by uuid,
  ADD FOREIGN KEY (tenant_id, kot_id) REFERENCES kots (tenant_id, id);

CREATE TABLE printers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  name text NOT NULL,
  kitchen_section_id uuid,                       -- KOT routing. null = default printer for this outlet
  host text NOT NULL, port int NOT NULL DEFAULT 9100,
  paper_mm int NOT NULL DEFAULT 80 CHECK (paper_mm IN (58, 80)),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, outlet_id, name),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, kitchen_section_id) REFERENCES kitchen_sections (tenant_id, id)
);

CREATE TABLE agent_tokens (                      -- one per print agent computer. Only the hash is stored.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  revoked_at timestamptz,
  last_seen timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id)
);

CREATE TABLE print_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL,
  printer_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('kot','bill','test')),
  ref_id uuid,
  title text NOT NULL,
  data bytea NOT NULL,                           -- ready-to-print ESC/POS bytes
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','printed','failed')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  sent_at timestamptz, printed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, id),
  FOREIGN KEY (tenant_id, printer_id) REFERENCES printers (tenant_id, id)
);
CREATE INDEX print_jobs_queue_idx ON print_jobs (tenant_id, outlet_id, status, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kot_counters','kots','printers','agent_tokens','print_jobs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hb_app', t);
  END LOOP;
END $$;
REVOKE DELETE ON kots, print_jobs FROM hb_app;   -- tickets and print history are never deleted

-- New permission for the kitchen screen. Existing hotels get it for owner, manager and kitchen.
INSERT INTO role_permissions (tenant_id, role, permission)
SELECT t.id, r.role, 'kitchen.update' FROM tenants t CROSS JOIN (VALUES ('owner'),('manager'),('kitchen')) AS r(role)
ON CONFLICT DO NOTHING;
