import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { authenticator } from "otplib";
import { setupDb, loginAs, authed } from "./helpers.js";
import { closePools, getOwnerPool, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { createPlatformUser } from "../src/platformAuth.js";

const app = buildServer();
const ADMIN = "admin.localhost";
let superToken: string, supportToken: string, financeToken: string;
let secrets: Record<string, string> = {};

const call = (method: "GET" | "POST" | "PATCH" | "PUT", host: string, url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, headers: token ? authed(host, token) : { host }, ...(payload !== undefined ? { payload: payload as object } : {}) });

async function platformLogin(email: string, password: string, code?: string) {
  const r = await call("POST", ADMIN, "/platform/v1/auth/login", undefined, { email, password, code: code ?? authenticator.generate(secrets[email]!) });
  return { status: r.statusCode, token: r.json().token as string };
}

beforeAll(async () => {
  await setupDb();
  await getOwnerPool().query("DELETE FROM gst_rates WHERE effective_from > current_date");
  for (const [email, role] of [["root@co.test", "super_admin"], ["help@co.test", "support"], ["fin@co.test", "finance"]] as const) {
    secrets[email] = (await createPlatformUser({ email, fullName: role, role, password: "a-long-password-1" })).totpSecret;
  }
  superToken = (await platformLogin("root@co.test", "a-long-password-1")).token;
  supportToken = (await platformLogin("help@co.test", "a-long-password-1")).token;
  financeToken = (await platformLogin("fin@co.test", "a-long-password-1")).token;
});
afterAll(closePools);

const newTenant = (over: object = {}) => ({
  slug: "royal-inn", name: "Royal Inn", plan: "pro", ownerEmail: "boss@royal.test", ownerName: "Boss", ownerPassword: "royal-pass-123",
  config: { "billing.service_charge_percent": 10 }, ...over,
});

describe("platform login and 2FA", () => {
  it("needs the correct password AND a valid 2FA code", async () => {
    expect((await platformLogin("root@co.test", "wrong-password-xx")).status).toBe(401);
    expect((await platformLogin("root@co.test", "a-long-password-1", "000000")).status).toBe(401);
    expect((await platformLogin("root@co.test", "a-long-password-1")).status).toBe(200);
  });

  it("login is refused without a code", async () => {
    const r = await call("POST", ADMIN, "/platform/v1/auth/login", undefined, { email: "root@co.test", password: "a-long-password-1" });
    expect(r.statusCode).toBe(400);
  });

  it("platform accounts cannot be created with a short password", async () => {
    await expect(createPlatformUser({ email: "x@co.test", fullName: "x", role: "support", password: "short" })).rejects.toThrow(/12 characters/);
  });
});

describe("host separation", () => {
  it("platform routes do not exist on a hotel host, and hotel API does not exist on the admin host", async () => {
    expect((await call("GET", "grand.localhost", "/platform/v1/tenants", superToken)).statusCode).toBe(404);
    expect((await call("GET", ADMIN, "/api/v1/me", superToken)).statusCode).toBe(404);
  });

  it("a platform token is useless on a hotel and a hotel token is useless on the platform", async () => {
    const t = await call("POST", ADMIN, "/platform/v1/tenants", superToken, newTenant());
    expect(t.statusCode).toBe(201);
    const hotelHost = "royal-inn.localhost";
    expect((await call("GET", hotelHost, "/api/v1/me", superToken)).statusCode).toBe(401);
    const owner = await loginAs(app, hotelHost, "boss@royal.test", "royal-pass-123");
    expect((await call("GET", ADMIN, "/platform/v1/tenants", owner.accessToken)).statusCode).toBe(401);
  });
});

describe("tenant management", () => {
  let id: string;
  it("onboarding creates tenant, owner, outlet and starting config in one step", async () => {
    const list = (await call("GET", ADMIN, "/platform/v1/tenants", superToken)).json();
    const t = list.find((x: { slug: string }) => x.slug === "royal-inn");
    id = t.id;
    expect(t).toMatchObject({ plan: "pro", outlets: 1, users: 1 });
    const cfg = await withTenant(id, (q) => q.query("SELECT value FROM tenant_config WHERE key='billing.service_charge_percent'"));
    expect(cfg.rows[0].value).toBe(10);
    const owner = await loginAs(app, "royal-inn.localhost", "boss@royal.test", "royal-pass-123");
    expect(owner.status).toBe(200);
  });

  it("rejects duplicate, reserved, invalid GSTIN and unknown config", async () => {
    expect((await call("POST", ADMIN, "/platform/v1/tenants", superToken, newTenant())).statusCode).toBe(409);
    expect((await call("POST", ADMIN, "/platform/v1/tenants", superToken, newTenant({ slug: "admin", ownerEmail: "a@a.test" }))).statusCode).toBe(400);
    expect((await call("POST", ADMIN, "/platform/v1/tenants", superToken, newTenant({ slug: "ok-one", gstin: "BAD" }))).statusCode).toBe(400);
    expect((await call("POST", ADMIN, "/platform/v1/tenants", superToken, newTenant({ slug: "ok-two", config: { "custom.hack": 1 } }))).statusCode).toBe(400);
  });

  it("only super admin can create or change tenants; support and finance can read", async () => {
    expect((await call("POST", ADMIN, "/platform/v1/tenants", supportToken, newTenant({ slug: "x-one" }))).statusCode).toBe(403);
    expect((await call("PATCH", ADMIN, `/platform/v1/tenants/${id}`, financeToken, { plan: "basic" })).statusCode).toBe(403);
    expect((await call("GET", ADMIN, "/platform/v1/tenants", financeToken)).statusCode).toBe(200);
  });

  it("suspending a hotel logs everyone out and blocks the address; reactivating restores it", async () => {
    const owner = await loginAs(app, "royal-inn.localhost", "boss@royal.test", "royal-pass-123");
    expect((await call("PATCH", ADMIN, `/platform/v1/tenants/${id}`, superToken, { status: "suspended" })).statusCode).toBe(200);
    expect((await call("GET", "royal-inn.localhost", "/api/v1/me", owner.accessToken)).statusCode).toBe(404);
    expect((await call("PATCH", ADMIN, `/platform/v1/tenants/${id}`, superToken, { status: "active" })).statusCode).toBe(200);
    expect((await call("GET", "royal-inn.localhost", "/api/v1/me", owner.accessToken)).statusCode).toBe(401);   // old sessions stay revoked
    expect((await loginAs(app, "royal-inn.localhost", "boss@royal.test", "royal-pass-123")).status).toBe(200);
  });

  it("flag override from the panel takes effect for that hotel only", async () => {
    expect((await call("PUT", ADMIN, `/platform/v1/tenants/${id}/flags/module.rooms`, superToken, { enabled: true })).statusCode).toBe(200);
    const owner = await loginAs(app, "royal-inn.localhost", "boss@royal.test", "royal-pass-123");
    expect((await call("GET", "royal-inn.localhost", "/api/v1/tenant/flags", owner.accessToken)).json()["module.rooms"]).toBe(true);
    expect((await call("PUT", ADMIN, `/platform/v1/tenants/${id}/flags/module.rooms`, superToken, { enabled: null })).statusCode).toBe(200);
    expect((await call("GET", "royal-inn.localhost", "/api/v1/tenant/flags", owner.accessToken)).json()["module.rooms"]).toBe(false);
    expect((await call("PUT", ADMIN, `/platform/v1/tenants/${id}/flags/nope`, superToken, { enabled: true })).statusCode).toBe(404);
    expect((await call("PUT", ADMIN, `/platform/v1/tenants/${id}/flags/module.rooms`, supportToken, { enabled: true })).statusCode).toBe(403);
  });
});

describe("GST rate table", () => {
  const future = new Date(Date.now() + 40 * 86400_000).toISOString().slice(0, 10);
  it("adds future-dated rates only, never edits the past, and hotels see the rate in force today", async () => {
    expect((await call("POST", ADMIN, "/platform/v1/gst-rates", superToken, { code: "FOOD_5", ratePercent: 6, effectiveFrom: "2020-01-01" })).statusCode).toBe(400);
    expect((await call("POST", ADMIN, "/platform/v1/gst-rates", superToken, { code: "FOOD_5", ratePercent: 6, effectiveFrom: future })).statusCode).toBe(201);
    expect((await call("POST", ADMIN, "/platform/v1/gst-rates", superToken, { code: "FOOD_5", ratePercent: 6, effectiveFrom: future })).statusCode).toBe(409);
    expect((await call("POST", ADMIN, "/platform/v1/gst-rates", supportToken, { code: "FOOD_5", ratePercent: 7, effectiveFrom: future })).statusCode).toBe(403);
    const owner = await loginAs(app, "royal-inn.localhost", "boss@royal.test", "royal-pass-123");
    const rates = (await call("GET", "royal-inn.localhost", "/api/v1/gst-rates", owner.accessToken)).json();
    expect(rates.find((r: { code: string }) => r.code === "FOOD_5").rate_percent).toBe("5.00");   // today's rate, not the future one
  });
  afterAll(async () => { await getOwnerPool().query("DELETE FROM gst_rates WHERE effective_from > current_date"); });
});

describe("impersonation", () => {
  const host = "royal-inn.localhost";
  let tid: string;
  it("needs a real reason, is audited on both sides, and is time-limited", async () => {
    tid = (await call("GET", ADMIN, "/platform/v1/tenants", superToken)).json().find((x: { slug: string }) => x.slug === "royal-inn").id;
    expect((await call("POST", ADMIN, `/platform/v1/tenants/${tid}/impersonate`, supportToken, { reason: "help" })).statusCode).toBe(400);
    expect((await call("POST", ADMIN, `/platform/v1/tenants/${tid}/impersonate`, financeToken, { reason: "looking at their menu issue" })).statusCode).toBe(403);
    const r = await call("POST", ADMIN, `/platform/v1/tenants/${tid}/impersonate`, supportToken, { reason: "Ticket 1042: bill totals look wrong" });
    expect(r.statusCode).toBe(200);
    const { token, expiresInMinutes } = r.json();
    expect(expiresInMinutes).toBe(30);
    expect((await call("GET", host, "/api/v1/me", token)).statusCode).toBe(200);
    const tenantLog = await withTenant(tid, (q) => q.query("SELECT details FROM audit_logs WHERE action='support.impersonation'"));
    expect(tenantLog.rows[0].details.reason).toMatch(/Ticket 1042/);
    const platLog = await getOwnerPool().query("SELECT 1 FROM platform_audit_logs WHERE action='impersonation.started' AND tenant_id=$1", [tid]);
    expect(platLog.rowCount).toBe(1);
  });

  it("an impersonating session cannot set a PIN or request approvals", async () => {
    const { token } = (await call("POST", ADMIN, `/platform/v1/tenants/${tid}/impersonate`, supportToken, { reason: "Ticket 1043: checking approvals flow" })).json();
    expect((await call("POST", host, "/api/v1/me/pin", token, { pin: "1234" })).statusCode).toBe(403);
    expect((await call("POST", host, "/api/v1/approvals", token, { approverId: "00000000-0000-4000-8000-000000000000", pin: "1234", action: "order.void" })).statusCode).toBe(403);
  });
});

describe("hotel admin APIs", () => {
  const host = "royal-inn.localhost";
  let owner: string;
  beforeAll(async () => { owner = (await loginAs(app, host, "boss@royal.test", "royal-pass-123")).accessToken; });

  it("dashboard shows counts and the modules on the plan", async () => {
    const d = (await call("GET", host, "/api/v1/dashboard", owner)).json();
    expect(d).toMatchObject({ name: "Royal Inn", plan: "pro", outlets: 1, staff: 1 });
    expect(d.modules).toContain("module.inventory");
  });

  it("business profile validates GSTIN and FSSAI and writes an audit entry", async () => {
    const put = (b: object) => call("PUT", host, "/api/v1/business", owner, b);
    expect((await put({ name: "Royal Inn", gstin: "NOT-A-GSTIN" })).statusCode).toBe(400);
    expect((await put({ name: "Royal Inn", fssai: "123" })).statusCode).toBe(400);
    expect((await put({ name: "Royal Inn Resort", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234", address: "Pune" })).statusCode).toBe(200);
    expect((await call("GET", host, "/api/v1/business", owner)).json().name).toBe("Royal Inn Resort");
    expect((await call("GET", host, "/api/v1/audit", owner)).json().some((a: { action: string }) => a.action === "business.updated")).toBe(true);
  });

  it("a hotel cannot edit another hotel's business profile", async () => {
    const before = await getOwnerPool().query("SELECT name FROM tenants WHERE slug='royal-inn'");
    expect(before.rows[0].name).toBe("Royal Inn Resort");
    const other = await getOwnerPool().query("SELECT id FROM tenants WHERE slug<>'royal-inn' LIMIT 1");
    if (other.rowCount) {
      const r = await withTenant(other.rows[0].id, (q) => q.query("UPDATE tenants SET name='hacked' WHERE slug='royal-inn'"));
      expect(r.rowCount).toBe(0);
    }
  });

  it("outlets: create, rename, and only with settings permission", async () => {
    const c = await call("POST", host, "/api/v1/outlets", owner, { name: "Rooftop Bar", type: "bar" });
    expect(c.statusCode).toBe(201);
    expect((await call("PATCH", host, `/api/v1/outlets/${c.json().id}`, owner, { name: "Sky Bar" })).statusCode).toBe(200);
    expect((await call("POST", host, "/api/v1/outlets", owner, { name: "Bad", type: "spaceship" })).statusCode).toBe(400);
    const w = await call("POST", host, "/api/v1/users", owner, { email: "cash@royal.test", fullName: "C", role: "cashier", password: "cashier-pass-1" });
    expect(w.statusCode).toBe(201);
    const cashier = (await loginAs(app, host, "cash@royal.test", "cashier-pass-1")).accessToken;
    expect((await call("POST", host, "/api/v1/outlets", cashier, { name: "Nope", type: "bar" })).statusCode).toBe(403);
    expect((await call("GET", host, "/api/v1/outlets", cashier)).statusCode).toBe(200);
  });

  it("settings: validated against the registry and audited", async () => {
    const put = (k: string, v: unknown) => call("PUT", host, `/api/v1/settings/${k}`, owner, { value: v });
    expect((await put("billing.service_charge_percent", 5)).statusCode).toBe(200);
    expect((await put("billing.service_charge_percent", "five")).statusCode).toBe(400);
    expect((await put("custom.anything", 1)).statusCode).toBe(400);
    expect((await call("GET", host, "/api/v1/settings", owner)).json().values["billing.service_charge_percent"]).toBe(5);
  });

  it("UI pages are served per host", async () => {
    const admin = await app.inject({ method: "GET", url: "/", headers: { host: ADMIN } });
    const hotel = await app.inject({ method: "GET", url: "/", headers: { host } });
    expect(admin.statusCode).toBe(200);
    expect(hotel.statusCode).toBe(200);
    expect(admin.body).toContain("Super Admin");
    expect(hotel.body).toContain("Hotel Admin");
    expect((await app.inject({ method: "GET", url: "/assets/..%2f..%2f.env", headers: { host } })).statusCode).toBe(404);
  });
});
