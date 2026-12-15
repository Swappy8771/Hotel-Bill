import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A } from "./helpers.js";
import { withTenant, getAppPool, closePools } from "../src/db.js";
import { buildServer } from "../src/server.js";

let A: { id: string }, B: { id: string };

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
});
afterAll(closePools);

// Every tenant table must be covered here as new tables are added.
const TENANT_TABLES = ["outlets", "users", "tenant_config", "audit_logs", "tenant_feature_overrides", "role_permissions", "sessions", "approvals",
  "kitchen_sections", "categories", "items", "item_variants", "addon_groups", "addons", "item_addon_groups", "outlet_item_overrides",
  "table_sections", "dining_tables", "orders", "order_items", "order_item_addons", "token_counters", "idempotency_keys",
  "kot_counters", "kots", "printers", "agent_tokens", "print_jobs",
  "invoice_counters", "bills", "bill_lines", "bill_taxes",
  "business_days", "credit_notes", "payments"];

describe("tenant isolation (blocking)", () => {
  it.each(TENANT_TABLES)("%s: tenant A cannot read tenant B rows", async (table) => {
    const rows = await withTenant(A.id, (q) => q.query(`SELECT tenant_id FROM ${table}`));
    expect(rows.rows.every((r) => r.tenant_id === A.id)).toBe(true);
  });

  it("no tenant context returns zero rows (fails closed)", async () => {
    const c = await getAppPool().connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${t}`);
        expect(r.rows[0].n).toBe(0);
      }
    } finally { c.release(); }
  });

  it("tenant A cannot insert a row for tenant B", async () => {
    await expect(
      withTenant(A.id, (q) => q.query("INSERT INTO outlets (tenant_id, name) VALUES ($1,'Sneaky')", [B.id])),
    ).rejects.toThrow(/row-level security/);
  });

  it("tenant A cannot update or delete tenant B rows", async () => {
    const upd = await withTenant(A.id, (q) => q.query("UPDATE outlets SET name='hacked' WHERE tenant_id=$1", [B.id]));
    const del = await withTenant(A.id, (q) => q.query("DELETE FROM users WHERE tenant_id=$1", [B.id]));
    expect(upd.rowCount).toBe(0);
    expect(del.rowCount).toBe(0);
    const still = await withTenant(B.id, (q) => q.query("SELECT count(*)::int n FROM users"));
    expect(still.rows[0].n).toBe(1);
  });

  it("tenant A sees only its own row in tenants", async () => {
    const r = await withTenant(A.id, (q) => q.query("SELECT id FROM tenants"));
    expect(r.rows).toEqual([{ id: A.id }]);
  });

  it("tenant context does not leak between pooled connections", async () => {
    await withTenant(A.id, (q) => q.query("SELECT 1"));
    const c = await getAppPool().connect();
    try {
      const r = await c.query("SELECT count(*)::int n FROM outlets");
      expect(r.rows[0].n).toBe(0);
    } finally { c.release(); }
  });

  it("audit log is append-only for the app role", async () => {
    await withTenant(A.id, (q) => q.query("INSERT INTO audit_logs (tenant_id, action) VALUES ($1,'test')", [A.id]));
    await expect(withTenant(A.id, (q) => q.query("UPDATE audit_logs SET action='x'"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(A.id, (q) => q.query("DELETE FROM audit_logs"))).rejects.toThrow(/permission denied/);
  });

  it("rejects a malformed tenant id", async () => {
    await expect(withTenant("x'; DROP TABLE users;--", async () => 1)).rejects.toThrow("Invalid tenant id");
  });
});

describe("HTTP tenant resolution", () => {
  it("resolves tenant from subdomain and returns only its data", async () => {
    const app = buildServer();
    const { accessToken } = await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1");
    const res = await app.inject({ method: "GET", url: "/api/v1/tenant/me", headers: authed("grand-hotel.localhost:3000", accessToken) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tenant.id).toBe(A.id);
    expect(body.outlets).toHaveLength(1);
  });

  it("ignores a tenant id supplied by the client", async () => {
    const app = buildServer();
    const { accessToken } = await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1");
    const res = await app.inject({
      method: "GET", url: `/api/v1/tenant/me?tenant_id=${B.id}`,
      headers: { ...authed(HOST_A, accessToken), "x-tenant-id": B.id },
    });
    expect(res.json().tenant.id).toBe(A.id);
  });

  it("returns 404 for an unknown tenant", async () => {
    const res = await buildServer().inject({ method: "GET", url: "/api/v1/tenant/me", headers: { host: "nope.localhost" } });
    expect(res.statusCode).toBe(404);
  });
});
