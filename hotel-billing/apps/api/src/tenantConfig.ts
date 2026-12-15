import type pg from "pg";

// Registry of allowed tenant settings with defaults. Unknown keys are rejected,
// so config cannot become a dumping ground for per-customer code paths.
export const CONFIG_DEFAULTS = {
  "billing.service_charge_percent": 0,
  "billing.service_charge_default_on": false,
  "billing.price_includes_tax": false,
  "billing.round_off": "nearest_rupee",
  "billing.invoice_prefix": "INV",
  "billing.upi_vpa": "",
  "billing.packaging_charge_paise": 0,
  "billing.delivery_charge_paise": 0,
  "billing.composition_scheme": false,
  "locale.timezone": "Asia/Kolkata",
  "locale.language": "en",
} as const;

export type ConfigKey = keyof typeof CONFIG_DEFAULTS;
const isKey = (k: string): k is ConfigKey => k in CONFIG_DEFAULTS;

// Extra rules for values that feed into money or legal documents.
const VALIDATORS: Partial<Record<ConfigKey, (v: unknown) => string | null>> = {
  "billing.service_charge_percent": (v) => (Number(v) >= 0 && Number(v) <= 30 ? null : "Service charge must be between 0 and 30 percent"),
  "billing.round_off": (v) => (["nearest_rupee", "none", "up", "down"].includes(String(v)) ? null : "Round-off must be nearest_rupee, none, up or down"),
  "billing.invoice_prefix": (v) => (/^[A-Z0-9]{1,4}$/.test(String(v)) ? null : "Invoice prefix is 1 to 4 capital letters or digits (invoice numbers are limited to 16 characters)"),
  "billing.upi_vpa": (v) => (v === "" || /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/.test(String(v)) ? null : "UPI ID looks invalid (example: shop@okbank)"),
  "billing.packaging_charge_paise": (v) => (Number.isInteger(v) && Number(v) >= 0 && Number(v) <= 1_000_000 ? null : "Must be a whole number of paise"),
  "billing.delivery_charge_paise": (v) => (Number.isInteger(v) && Number(v) >= 0 && Number(v) <= 1_000_000 ? null : "Must be a whole number of paise"),
};

export async function getConfig(q: pg.PoolClient): Promise<Record<ConfigKey, unknown>> {
  const rows = (await q.query("SELECT key, value FROM tenant_config")).rows;
  const out: Record<string, unknown> = { ...CONFIG_DEFAULTS };
  for (const r of rows) if (isKey(r.key)) out[r.key] = r.value;
  return out as Record<ConfigKey, unknown>;
}

export async function setConfig(q: pg.PoolClient, tenantId: string, actorId: string | null, key: string, value: unknown) {
  if (!isKey(key)) throw new Error(`Unknown config key: ${key}`);
  const expected = typeof CONFIG_DEFAULTS[key];
  if (typeof value !== expected) throw new Error(`Config ${key} must be a ${expected}`);
  const bad = VALIDATORS[key]?.(value);
  if (bad) throw new Error(bad);
  if (key === "locale.timezone") {
    try { new Intl.DateTimeFormat("en", { timeZone: String(value) }); } catch { throw new Error("Unknown timezone"); }
  }
  await q.query(
    `INSERT INTO tenant_config (tenant_id, key, value) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [tenantId, key, JSON.stringify(value)],
  );
  await q.query(
    "INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'config.changed','tenant_config',$3,$4)",
    [tenantId, actorId, key, JSON.stringify({ value })],
  );
}
