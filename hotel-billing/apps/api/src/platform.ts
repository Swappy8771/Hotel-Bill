// Platform (Super Admin) operations. Uses the OWNER pool, which bypasses RLS.
// Never import this from tenant request handlers.
import { getOwnerPool } from "./db.js";
import { hashSecret, seedRolePermissions } from "./auth.js";
import { CONFIG_DEFAULTS } from "./tenantConfig.js";

export const RESERVED_SLUGS = new Set(["admin", "www", "api", "app", "static", "mail", "support"]);

export async function createTenant(input: { slug: string; name: string; gstin?: string; ownerEmail: string; ownerName: string; ownerPassword?: string; plan?: "basic" | "pro" | "enterprise"; config?: Record<string, unknown> }) {
  if (RESERVED_SLUGS.has(input.slug)) throw Object.assign(new Error("This address is reserved"), { statusCode: 400 });
  for (const [k, v] of Object.entries(input.config ?? {})) {
    if (!(k in CONFIG_DEFAULTS)) throw Object.assign(new Error(`Unknown config key: ${k}`), { statusCode: 400 });
    if (typeof v !== typeof CONFIG_DEFAULTS[k as keyof typeof CONFIG_DEFAULTS]) throw Object.assign(new Error(`Config ${k} has the wrong type`), { statusCode: 400 });
  }
  const client = await getOwnerPool().connect();
  try {
    await client.query("BEGIN");
    const t = await client.query(
      "INSERT INTO tenants (slug, name, gstin, plan) VALUES ($1,$2,$3,$4) RETURNING id, slug, name",
      [input.slug, input.name, input.gstin ?? null, input.plan ?? "basic"],
    );
    const tenant = t.rows[0];
    await client.query("INSERT INTO outlets (tenant_id, name) VALUES ($1,$2)", [tenant.id, input.name]);
    await client.query(
      "INSERT INTO users (tenant_id, email, full_name, role, password_hash) VALUES ($1,$2,$3,'owner',$4)",
      [tenant.id, input.ownerEmail.toLowerCase(), input.ownerName, input.ownerPassword ? await hashSecret(input.ownerPassword) : null],
    );
    await seedRolePermissions(client, tenant.id);
    for (const section of ["Kitchen", "Bar"])
      await client.query("INSERT INTO kitchen_sections (tenant_id, name) VALUES ($1,$2)", [tenant.id, section]);
    for (const [k, v] of Object.entries(input.config ?? {}))
      await client.query("INSERT INTO tenant_config (tenant_id, key, value) VALUES ($1,$2,$3)", [tenant.id, k, JSON.stringify(v)]);
    await client.query(
      "INSERT INTO audit_logs (tenant_id, action, entity, entity_id) VALUES ($1,'tenant.created','tenant',$2)",
      [tenant.id, tenant.id],
    );
    await client.query("COMMIT");
    return tenant as { id: string; slug: string; name: string };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function findTenantBySlug(slug: string) {
  const r = await getOwnerPool().query("SELECT id, slug, name, status FROM tenants WHERE slug = $1", [slug]);
  return r.rows[0] as { id: string; slug: string; name: string; status: string } | undefined;
}

/** Super Admin: force a flag on or off for one tenant. */
export async function setFlagOverride(tenantId: string, key: string, enabled: boolean) {
  const pool = getOwnerPool();
  await pool.query(
    `INSERT INTO tenant_feature_overrides (tenant_id, key, enabled) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [tenantId, key, enabled],
  );
  await pool.query(
    "INSERT INTO audit_logs (tenant_id, action, entity, entity_id, details) VALUES ($1,'flag.override','feature_flag',$2,$3)",
    [tenantId, key, JSON.stringify({ enabled })],
  );
}

export async function setPlan(tenantId: string, plan: "basic" | "pro" | "enterprise") {
  await getOwnerPool().query("UPDATE tenants SET plan = $2 WHERE id = $1", [tenantId, plan]);
}
