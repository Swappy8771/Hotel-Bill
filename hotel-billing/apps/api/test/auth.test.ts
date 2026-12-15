import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { consumeApproval } from "../src/approvals.js";

const app = buildServer();
let A: { id: string }, B: { id: string };
let ownerA: string;           // access token, owner of hotel A

const post = (host: string, url: string, payload: unknown, token?: string) =>
  app.inject({ method: "POST", url, payload: payload as object, headers: token ? authed(host, token) : { host } });

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
  ownerA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
});
afterAll(closePools);

describe("login", () => {
  it("rejects wrong password and unknown user with the same message", async () => {
    const wrong = await post(HOST_A, "/api/v1/auth/login", { email: "owner@grand.test", password: "nope" });
    const none = await post(HOST_A, "/api/v1/auth/login", { email: "ghost@grand.test", password: "nope" });
    expect(wrong.statusCode).toBe(401);
    expect(none.statusCode).toBe(401);
    expect(wrong.json()).toEqual(none.json());
  });

  it("cannot log in to hotel B with hotel A credentials", async () => {
    expect((await loginAs(app, HOST_B, "owner@grand.test", "owner-pass-A1")).status).toBe(401);
  });

  it("locks the account after 5 failures, even with the right password", async () => {
    await post(HOST_B, "/api/v1/auth/login", { email: "owner@sea.test", password: "bad" });
    for (let i = 0; i < 4; i++) await post(HOST_B, "/api/v1/auth/login", { email: "owner@sea.test", password: "bad" });
    const locked = await post(HOST_B, "/api/v1/auth/login", { email: "owner@sea.test", password: "owner-pass-B1" });
    expect(locked.statusCode).toBe(429);
    await withTenant(B.id, (q) => q.query("UPDATE users SET locked_until=NULL, failed_attempts=0"));
    expect((await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).status).toBe(200);
  });
});

describe("tokens", () => {
  it("a token from hotel A is rejected on hotel B's subdomain", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_B, ownerA) });
    expect(r.statusCode).toBe(401);
  });

  it("no token and garbage token are rejected", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: { host: HOST_A } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_A, "abc.def.ghi") })).statusCode).toBe(401);
  });

  it("refresh rotates the token and the old one stops working; logout ends the session", async () => {
    const t = await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1");
    const r1 = await post(HOST_A, "/api/v1/auth/refresh", { refreshToken: t.refreshToken });
    expect(r1.statusCode).toBe(200);
    expect((await post(HOST_A, "/api/v1/auth/refresh", { refreshToken: t.refreshToken })).statusCode).toBe(401);
    const { accessToken } = r1.json();
    expect((await post(HOST_A, "/api/v1/auth/logout", {}, accessToken)).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_A, accessToken) })).statusCode).toBe(401);
  });
});

describe("staff and permissions", () => {
  let waiterToken: string, waiterId: string, managerId: string, managerToken: string;

  it("owner creates staff; duplicate email is rejected", async () => {
    const w = await post(HOST_A, "/api/v1/users", { email: "w@grand.test", fullName: "Waiter", role: "waiter", password: "waiter-pass-1" }, ownerA);
    expect(w.statusCode).toBe(201);
    waiterId = w.json().id;
    const m = await post(HOST_A, "/api/v1/users", { email: "m@grand.test", fullName: "Manager", role: "manager", password: "manager-pass-1" }, ownerA);
    managerId = m.json().id;
    expect((await post(HOST_A, "/api/v1/users", { email: "w@grand.test", fullName: "Dup", role: "waiter", password: "waiter-pass-1" }, ownerA)).statusCode).toBe(409);
    waiterToken = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    managerToken = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken;
  });

  it("server enforces permissions, not just the UI", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/users", headers: authed(HOST_A, waiterToken) })).statusCode).toBe(403);
    expect((await post(HOST_A, "/api/v1/users", { email: "x@grand.test", fullName: "X", role: "waiter", password: "xxxxxxxx1" }, waiterToken)).statusCode).toBe(403);
  });

  it("hotel A staff list does not contain hotel B users", async () => {
    const list = (await app.inject({ method: "GET", url: "/api/v1/users", headers: authed(HOST_A, ownerA) })).json();
    expect(list.map((u: { email: string }) => u.email)).not.toContain("owner@sea.test");
  });

  it("a manager cannot create an owner; the last owner cannot be demoted", async () => {
    expect((await post(HOST_A, "/api/v1/users", { email: "o2@grand.test", fullName: "O2", role: "owner", password: "ownerpass12" }, managerToken)).statusCode).toBe(403);
    const me = (await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_A, ownerA) })).json();
    const r = await app.inject({ method: "PATCH", url: `/api/v1/users/${me.user.id}`, payload: { role: "manager" }, headers: authed(HOST_A, ownerA) });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/last active owner/);
  });

  it("changing a role's permissions takes effect immediately and is audited", async () => {
    const put = (perms: string[]) => app.inject({ method: "PUT", url: "/api/v1/roles/waiter/permissions", payload: { permissions: perms }, headers: authed(HOST_A, ownerA) });
    expect((await put(["orders.create", "reports.view"])).statusCode).toBe(200);
    const me = (await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_A, waiterToken) })).json();
    expect(me.permissions).toContain("reports.view");
    const log = await withTenant(A.id, (q) => q.query("SELECT 1 FROM audit_logs WHERE action='role.permissions_changed'"));
    expect(log.rowCount).toBeGreaterThan(0);
  });

  it("owner cannot remove its own user and role management", async () => {
    const r = await app.inject({ method: "PUT", url: "/api/v1/roles/owner/permissions", payload: { permissions: ["orders.create"] }, headers: authed(HOST_A, ownerA) });
    expect(r.statusCode).toBe(400);
  });

  it("deactivating a user ends their sessions immediately", async () => {
    await app.inject({ method: "PATCH", url: `/api/v1/users/${waiterId}`, payload: { active: false }, headers: authed(HOST_A, ownerA) });
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: authed(HOST_A, waiterToken) })).statusCode).toBe(401);
    expect((await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).status).toBe(401);
  });

  describe("manager PIN approvals", () => {
    let cashierToken: string, cashierId: string;
    it("setup: manager sets a PIN, cashier exists", async () => {
      expect((await post(HOST_A, "/api/v1/me/pin", { pin: "12" }, managerToken)).statusCode).toBe(400);
      expect((await post(HOST_A, "/api/v1/me/pin", { pin: "4821" }, managerToken)).statusCode).toBe(200);
      const c = await post(HOST_A, "/api/v1/users", { email: "c@grand.test", fullName: "Cashier", role: "cashier", password: "cashier-pass-1" }, ownerA);
      cashierId = c.json().id;
      cashierToken = (await loginAs(app, HOST_A, "c@grand.test", "cashier-pass-1")).accessToken;
    });

    it("wrong PIN is denied; right PIN gives a single-use approval", async () => {
      const bad = await post(HOST_A, "/api/v1/approvals", { approverId: managerId, pin: "0000", action: "order.void" }, cashierToken);
      expect(bad.statusCode).toBe(403);
      const ok = await post(HOST_A, "/api/v1/approvals", { approverId: managerId, pin: "4821", action: "order.void" }, cashierToken);
      expect(ok.statusCode).toBe(200);
      const id = ok.json().approvalId;
      expect(await withTenant(A.id, (q) => consumeApproval(q, id, "bill.refund", cashierId))).toBe(false);  // wrong action
      expect(await withTenant(A.id, (q) => consumeApproval(q, id, "order.void", managerId))).toBe(false);   // wrong requester
      expect(await withTenant(A.id, (q) => consumeApproval(q, id, "order.void", cashierId))).toBe(true);
      expect(await withTenant(A.id, (q) => consumeApproval(q, id, "order.void", cashierId))).toBe(false);   // already used
    });

    it("a user without approvals.grant cannot approve, even with a correct PIN", async () => {
      await post(HOST_A, "/api/v1/me/pin", { pin: "1111" }, cashierToken);
      const r = await post(HOST_A, "/api/v1/approvals", { approverId: cashierId, pin: "1111", action: "order.void" }, cashierToken);
      expect(r.statusCode).toBe(403);
    });

    it("PIN locks after 5 wrong tries", async () => {
      for (let i = 0; i < 5; i++) await post(HOST_A, "/api/v1/approvals", { approverId: managerId, pin: "9999", action: "order.void" }, cashierToken);
      const r = await post(HOST_A, "/api/v1/approvals", { approverId: managerId, pin: "4821", action: "order.void" }, cashierToken);
      expect(r.statusCode).toBe(429);
    });

    it("approver from another hotel cannot be used", async () => {
      const bOwner = await withTenant(B.id, (q) => q.query("SELECT id FROM users LIMIT 1"));
      const r = await post(HOST_A, "/api/v1/approvals", { approverId: bOwner.rows[0].id, pin: "4821", action: "order.void" }, cashierToken);
      expect(r.statusCode).toBe(403);
    });
  });
});
