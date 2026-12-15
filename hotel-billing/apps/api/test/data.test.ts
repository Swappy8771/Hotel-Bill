import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { authenticator } from "otplib";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant, getOwnerPool } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { backupTenant, restoreTenant, type Snapshot } from "../src/tenantData.js";
import { createPlatformUser } from "../src/platformAuth.js";

const app = buildServer();
let A: { id: string }, B: { id: string };
let tokA: string, tokB: string, tokC: string, tokM: string, outlet: string, paneer: string, tables: string[], ti = 0;

const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", host: string, url: string, token: string, payload?: unknown, a = app) =>
  a.inject({ method, url, headers: authed(host, token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const strip = (s: Snapshot) => JSON.stringify({ t: s.tenant, tables: s.tables });      // ignores the time it was taken

async function sale() {
  const t = tables[ti++]!;
  const o = ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outlet, type: "dine_in", tableId: t, pax: 2 }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: paneer }), 201); ok(await call("POST", HOST_A, `/api/v1/orders/${o}/kot`, tokA, {}), 201);
  const b = ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills`, tokC, { serviceCharge: false }), 201).json();
  ok(await call("POST", HOST_A, `/api/v1/bills/${b.id}/payments`, tokC, { mode: "cash" }), 201);
  return b.id as string;
}

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken; tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outlet = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  for (const [email, role, pw] of [["c@grand.test", "cashier", "cashier-pass-1"], ["m@grand.test", "manager", "manager-pass-1"]]) ok(await call("POST", HOST_A, "/api/v1/users", tokA, { email, fullName: role, role, password: pw }), 201);
  tokC = (await loginAs(app, HOST_A, "c@grand.test", "cashier-pass-1")).accessToken; tokM = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken;
  ok(await call("PUT", HOST_A, "/api/v1/business", tokA, { name: "Grand Hotel", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234", address: "1 MG Road" }));
  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 20 }), 201);
  tables = (await call("GET", HOST_A, `/api/v1/outlets/${outlet}/floor`, tokA)).json().sections[0].tables.map((t: { id: string }) => t.id);
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "Mains" }), 201).json().id;
  paneer = ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name: "Paneer Tikka", foodType: "veg", taxCode: "FOOD_5", pricePaise: 28000 }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/open`, tokC, { openingFloatPaise: 0 }), 201);
  await sale(); await sale();
  // hotel B has some data too
  const cb = ok(await call("POST", HOST_B, "/api/v1/categories", tokB, { name: "Sea food" }), 201).json().id;
  ok(await call("POST", HOST_B, "/api/v1/items", tokB, { categoryId: cb, name: "Fish Curry", foodType: "non_veg", taxCode: "FOOD_5", pricePaise: 35000 }), 201);
});
afterAll(closePools);

describe("hotel data export", () => {
  it("the owner gets all the hotel's records, without any secrets, and nothing of another hotel", async () => {
    const res = ok(await call("GET", HOST_A, "/api/v1/export", tokA));
    expect(res.headers["content-disposition"]).toContain("hotel-data-");
    const d = JSON.parse(res.body);
    expect(d.format).toBe("hotel-billing-export-1");
    expect(d.hotel).toMatchObject({ slug: "grand-hotel", gstin: "27AAPFU0939F1ZV" });
    expect(d.bills).toHaveLength(2); expect(d.payments).toHaveLength(2); expect(d.items).toHaveLength(1); expect(d.users.map((u: { email: string }) => u.email).sort()).toEqual(["c@grand.test", "m@grand.test", "owner@grand.test"]);
    for (const secret of ["password_hash", "pin_hash", "refresh_hash", "token_hash", "owner-pass", "sea.test", "Fish Curry"]) expect(res.body, secret).not.toContain(secret);
    const log = await withTenant(A.id, (q) => q.query("SELECT 1 FROM audit_logs WHERE action='data.exported'"));
    expect(log.rowCount).toBe(1);
  });
  it("a manager cannot export", async () => {
    expect((await call("GET", HOST_A, "/api/v1/export", tokM)).statusCode).toBe(403);
    expect((await call("GET", HOST_A, "/api/v1/export", tokC)).statusCode).toBe(403);
  });
});

describe("per-hotel backup and restore", () => {
  it("puts one hotel back exactly as it was, and leaves other hotels alone", async () => {
    const pool = getOwnerPool();
    const snap = await backupTenant(pool, A.id);
    const bBefore = strip(await backupTenant(pool, B.id));
    expect(Object.keys(snap.tables).length).toBeGreaterThan(30);
    expect(snap.tables.bills).toHaveLength(2);

    // Things go wrong: a new menu change, another sale, a deleted payment and a changed bill total (done as the database owner, since the app cannot).
    ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "Temp category" }), 201);
    await sale();
    await pool.query("DELETE FROM payments WHERE tenant_id=$1", [A.id]);
    await pool.query("UPDATE bills SET total_paise=1 WHERE tenant_id=$1", [A.id]);
    expect(strip(await backupTenant(pool, A.id))).not.toBe(strip(snap));

    const r = await restoreTenant(pool, A.id, snap);
    expect(r.rows).toBeGreaterThan(100);
    expect(strip(await backupTenant(pool, A.id))).toBe(strip(snap));                         // identical to the moment of the backup
    expect(strip(await backupTenant(pool, B.id))).toBe(bBefore);                              // hotel B untouched
    const bills = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n, sum(total_paise)::int t FROM bills"));
    expect(bills.rows[0]).toEqual({ n: 2, t: 58800 });
  });

  it("the system works normally after a restore (new records, counters and logs continue)", async () => {
    ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "After restore" }), 201);       // audit log identity continues without a clash
    const b = await sale();
    const inv = (await call("GET", HOST_A, `/api/v1/bills/${b}`, tokA)).json().invoiceNo as string;
    expect(inv.endsWith("000003")).toBe(true);                                                         // the invoice counter was restored, so numbers carry on
    expect((await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).status).toBe(200);       // passwords came back too
  });

  it("refuses a backup of another hotel, a different schema version, or an unknown table, and changes nothing", async () => {
    const pool = getOwnerPool();
    const snapA = await backupTenant(pool, A.id), before = strip(await backupTenant(pool, A.id));
    await expect(restoreTenant(pool, B.id, snapA)).rejects.toThrow(/different hotel/);
    await expect(restoreTenant(pool, A.id, { ...snapA, schemaVersion: "001_old.sql" })).rejects.toThrow(/schema/);
    await expect(restoreTenant(pool, A.id, { ...snapA, tables: { ...snapA.tables, not_a_table: [{ x: 1 }] } })).rejects.toThrow(/unknown table/);
    expect(strip(await backupTenant(pool, A.id))).toBe(before);
  });

  it("a restore that fails halfway is rolled back completely", async () => {
    const pool = getOwnerPool();
    const snap = await backupTenant(pool, A.id), before = strip(snap);
    const broken: Snapshot = JSON.parse(JSON.stringify(snap));
    broken.tables.items!.push({ ...(broken.tables.items![0] as object), id: undefined, tenant_id: A.id, price_paise: "not a number" } as never);     // bad row near the end of the reload
    await expect(restoreTenant(pool, A.id, broken)).rejects.toThrow();
    expect(strip(await backupTenant(pool, A.id))).toBe(before);
  });

  it("the Super Admin can download a backup; support staff cannot; it is audited", async () => {
    const secrets: Record<string, string> = {};
    for (const [email, role] of [["root@co.test", "super_admin"], ["help@co.test", "support"]] as const)
      secrets[email] = (await createPlatformUser({ email, fullName: role, role, password: "a-long-password-1" })).totpSecret;
    const login = async (email: string) => (await app.inject({ method: "POST", url: "/platform/v1/auth/login", headers: { host: "admin.localhost" }, payload: { email, password: "a-long-password-1", code: authenticator.generate(secrets[email]!) } })).json().token as string;
    const root = await login("root@co.test"), help = await login("help@co.test");
    const url = `/platform/v1/tenants/${A.id}/backup`;
    expect((await app.inject({ method: "POST", url, headers: authed("admin.localhost", help) })).statusCode).toBe(403);
    const res = ok(await app.inject({ method: "POST", url, headers: authed("admin.localhost", root) }));
    expect(JSON.parse(res.body)).toMatchObject({ format: 1, tenant: { id: A.id } });
    expect((await getOwnerPool().query("SELECT 1 FROM platform_audit_logs WHERE action='tenant.backup_downloaded'")).rowCount).toBe(1);
    expect((await app.inject({ method: "POST", url, headers: { host: "grand-hotel.localhost", authorization: `Bearer ${root}` } })).statusCode).toBe(404);   // not reachable from a hotel address
  });
});

describe("onboarding checklist", () => {
  it("starts with what is missing and ticks things off as the hotel sets up", async () => {
    const fresh = (await call("GET", HOST_B, "/api/v1/onboarding", tokB)).json();
    const done = (k: string) => fresh.steps.find((s: { key: string }) => s.key === k).done;
    expect(done("business")).toBe(false); expect(done("menu")).toBe(true); expect(done("tables")).toBe(false); expect(done("bill")).toBe(false);
    expect(fresh.total).toBe(10);
    const a = (await call("GET", HOST_A, "/api/v1/onboarding", tokA)).json();
    const da = (k: string) => a.steps.find((s: { key: string }) => s.key === k).done;
    expect([da("business"), da("fssai"), da("tables"), da("menu"), da("staff"), da("day"), da("bill")]).toEqual([true, true, true, true, true, true, true]);
    expect([da("pin"), da("printer")]).toEqual([false, false]);
    ok(await call("POST", HOST_A, "/api/v1/me/pin", tokM, { pin: "4821" }));
    expect((await call("GET", HOST_A, "/api/v1/onboarding", tokA)).json().steps.find((s: { key: string }) => s.key === "pin").done).toBe(true);
  });
  it("only people who manage settings can see it", async () => {
    expect((await call("GET", HOST_A, "/api/v1/onboarding", tokC)).statusCode).toBe(403);
  });
  it("a sample menu fills an empty menu once and never touches an existing one", async () => {
    expect((await call("POST", HOST_A, "/api/v1/onboarding/sample-menu", tokA, {})).statusCode).toBe(409);       // hotel A has a menu
    const r = ok(await call("POST", HOST_B, "/api/v1/outlets", tokB, { name: "Second", type: "restaurant" }), 201);   // noise: unrelated
    void r;
    const cleanTenant = (await getOwnerPool().query("INSERT INTO tenants (slug, name) VALUES ('fresh-cafe','Fresh Cafe') RETURNING id")).rows[0].id;
    await getOwnerPool().query("INSERT INTO kitchen_sections (tenant_id, name) VALUES ($1,'Kitchen')", [cleanTenant]);
    await getOwnerPool().query("INSERT INTO users (tenant_id, email, full_name, role, password_hash) VALUES ($1,'o@fresh.test','O','owner',$2)", [cleanTenant, (await import("../src/crypto.js").then((m) => m.hashSecret("fresh-pass-123")))]);
    await getOwnerPool().query("INSERT INTO role_permissions (tenant_id, role, permission) SELECT $1,'owner',p FROM unnest(ARRAY['menu.manage','settings.manage','orders.create']) p", [cleanTenant]);
    const tok = (await loginAs(app, "fresh-cafe.localhost", "o@fresh.test", "fresh-pass-123")).accessToken;
    const s = ok(await call("POST", "fresh-cafe.localhost", "/api/v1/onboarding/sample-menu", tok, {}), 201).json();
    expect(s).toEqual({ categories: 4, items: 12 });
    const menu = (await call("GET", "fresh-cafe.localhost", "/api/v1/menu", tok)).json();
    expect(menu.categories.map((c: { name: string }) => c.name)).toEqual(["Starters", "Main Course", "Breads", "Beverages"]);
    expect((await call("POST", "fresh-cafe.localhost", "/api/v1/onboarding/sample-menu", tok, {})).statusCode).toBe(409);
  });
});

describe("fair use limits", () => {
  it("one hotel using up its allowance does not slow another hotel", async () => {
    const limited = buildServer({ rateLimit: { perTenantPerMinute: 6, loginPerMinute: 1000 } });
    await limited.ready();
    const hit = (host: string, tok: string) => call("GET", host, "/api/v1/outlets", tok, undefined, limited);
    const a = await Promise.all(Array.from({ length: 9 }, () => hit(HOST_A, tokA)));
    expect(a.filter((r) => r.statusCode === 200).length).toBe(6);
    const blocked = a.find((r) => r.statusCode === 429)!;
    expect(blocked.json().error).toMatch(/Too many requests/);
    expect((await hit(HOST_B, tokB)).statusCode).toBe(200);                                  // hotel B has its own budget
    expect((await limited.inject({ method: "GET", url: "/health", headers: { host: HOST_A } })).statusCode).toBe(200);   // health checks are never limited
    await limited.close();
  });
  it("login attempts are limited per hotel and address, to slow down password guessing", async () => {
    const limited = buildServer({ rateLimit: { perTenantPerMinute: 1000, loginPerMinute: 3 } });
    await limited.ready();
    const tryLogin = (host: string) => limited.inject({ method: "POST", url: "/api/v1/auth/login", headers: { host }, payload: { email: "owner@grand.test", password: "wrong" } });
    expect([(await tryLogin(HOST_A)).statusCode, (await tryLogin(HOST_A)).statusCode, (await tryLogin(HOST_A)).statusCode]).toEqual([401, 401, 401]);
    expect((await tryLogin(HOST_A)).statusCode).toBe(429);
    expect((await tryLogin(HOST_B)).statusCode).toBe(401);                                   // another hotel's login is separate
    await limited.close();
  });
});
