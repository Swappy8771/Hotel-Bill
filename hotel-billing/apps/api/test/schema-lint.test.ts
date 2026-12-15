import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { migrate } from "../src/migrate.js";
import { getOwnerPool, closePools } from "../src/db.js";

// Platform tables that intentionally have no tenant_id. Adding to this list needs review.
const PLATFORM_TABLES = new Set(["tenants", "gst_rates", "feature_flags", "platform_users", "platform_audit_logs", "schema_migrations"]);

beforeAll(migrate);
afterAll(closePools);

describe("schema lint (blocking)", () => {
  it("every table has tenant_id or is a reviewed platform table", async () => {
    const r = await getOwnerPool().query(`
      SELECT c.relname AS tbl,
             EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema='public' AND table_name=c.relname AND column_name='tenant_id') AS has_tenant
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r'`);
    const bad = r.rows.filter((x) => !x.has_tenant && !PLATFORM_TABLES.has(x.tbl)).map((x) => x.tbl);
    expect(bad, `Tables without tenant_id: ${bad.join(", ")}`).toEqual([]);
  });

  it("every table with tenant_id has RLS enabled, forced, and a policy", async () => {
    const r = await getOwnerPool().query(`
      SELECT c.relname AS tbl, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid)::int AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r'
        AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name=c.relname AND column_name='tenant_id')`);
    const bad = r.rows.filter((x) => !PLATFORM_TABLES.has(x.tbl) && (!x.rls || !x.forced || x.policies < 1)).map((x) => x.tbl);
    expect(bad, `Tables missing RLS: ${bad.join(", ")}`).toEqual([]);
  });

  it("the app role has no access at all to platform-only tables", async () => {
    const secret = ["platform_users", "platform_audit_logs"];
    for (const t of secret) {
      const r = await getOwnerPool().query("SELECT has_table_privilege('hb_app', $1, 'SELECT,INSERT,UPDATE,DELETE') AS any_priv", [t]);
      const cols = await getOwnerPool().query(
        "SELECT count(*)::int n FROM information_schema.column_privileges WHERE grantee='hb_app' AND table_name=$1", [t]);
      expect(cols.rows[0].n, `hb_app has privileges on ${t}`).toBe(0);
      expect(r.rows[0].any_priv).toBe(false);
    }
  });

  it("app role cannot bypass row level security", async () => {
    const r = await getOwnerPool().query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='hb_app'");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});
