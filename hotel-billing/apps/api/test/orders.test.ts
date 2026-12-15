import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant, getOwnerPool } from "../src/db.js";
import { buildServer } from "../src/server.js";

const app = buildServer();
let A: { id: string }, tokA: string, tokB: string, outletA: string, outletB: string;
let secId: string, t1: string, t2: string, t3: string;
let tikka: string, coffee: string, soldOut: string, thali: string;
let tikkaFull: string, tikkaHalf: string, cheese: string, chutney: string, spicy: string;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", host: string, url: string, token: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...authed(host, token), ...extra }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number }>(r: T, code = 200) => { expect(r.statusCode, JSON.stringify((r as unknown as { body: string }).body)).toBe(code); return r; };

beforeAll(async () => {
  await setupDb();
  ({ a: A } = await twoTenants());
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outletA = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  outletB = (await call("GET", HOST_B, "/api/v1/outlets", tokB)).json()[0].id;

  secId = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/sections`, tokA, { name: "AC Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, tokA, { sectionId: secId, prefix: "T", from: 1, to: 3, capacity: 4 }), 201);
  const floor = ok(await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json();
  [t1, t2, t3] = floor.sections[0].tables.map((t: { id: string }) => t.id);

  // menu
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "Menu" }), 201).json().id;
  const ks = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json()[0].id;
  const grp = ok(await call("POST", HOST_A, "/api/v1/addon-groups", tokA, { name: "Extras", minSelect: 0, maxSelect: 1, addons: [{ name: "Extra cheese", pricePaise: 2000 }, { name: "Chutney", pricePaise: 500 }] }), 201).json().id;
  const spicyGrp = ok(await call("POST", HOST_A, "/api/v1/addon-groups", tokA, { name: "Spice level", minSelect: 1, maxSelect: 1, addons: [{ name: "Mild", pricePaise: 0 }, { name: "Hot", pricePaise: 0 }] }), 201).json().id;
  const mk = async (name: string, price: number, extra: object = {}) =>
    ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name, foodType: "veg", taxCode: "FOOD_5", kitchenSectionId: ks, pricePaise: price, ...extra }), 201).json().id as string;
  tikka = await mk("Paneer Tikka", 28000, { variants: [{ name: "Half", pricePaise: 16000 }, { name: "Full", pricePaise: 28000 }], addonGroupIds: [grp] });
  coffee = await mk("Cold Coffee", 12000);
  soldOut = await mk("Fish Fry", 30000);
  thali = await mk("Thali", 25000, { addonGroupIds: [spicyGrp] });
  await call("PATCH", HOST_A, `/api/v1/items/${soldOut}/availability`, tokA, { available: false });
  const detail = (await call("GET", HOST_A, "/api/v1/items", tokA)).json().find((i: { id: string }) => i.id === tikka);
  const menu = (await call("GET", HOST_A, "/api/v1/menu", tokA)).json().categories[0].items;
  const tk = menu.find((i: { name: string }) => i.name === "Paneer Tikka");
  tikkaFull = tk.variants.find((v: { name: string }) => v.name === "Full").id; tikkaHalf = tk.variants.find((v: { name: string }) => v.name === "Half").id;
  cheese = tk.addonGroups[0].addons.find((a: { name: string }) => a.name === "Extra cheese").id;
  chutney = tk.addonGroups[0].addons.find((a: { name: string }) => a.name === "Chutney").id;
  spicy = menu.find((i: { name: string }) => i.name === "Thali").addonGroups[0].addons[0].id;
  void detail;
});
afterAll(closePools);

const open = (table: string, pax = 2, extra: Record<string, string> = {}) =>
  call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "dine_in", tableId: table, pax }, extra);
const add = (orderId: string, body: object, extra: Record<string, string> = {}) => call("POST", HOST_A, `/api/v1/orders/${orderId}/items`, tokA, body, extra);

describe("floor setup", () => {
  it("shows sections and tables, all vacant", async () => {
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json();
    expect(f.sections[0].name).toBe("AC Hall");
    expect(f.sections[0].tables.map((t: { number: string; status: string }) => `${t.number}:${t.status}`)).toEqual(["T1:vacant", "T2:vacant", "T3:vacant"]);
  });
  it("rejects duplicate table numbers and bad ranges; needs tables.manage", async () => {
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, tokA, { sectionId: secId, number: "T1" })).statusCode).toBe(409);
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, tokA, { sectionId: secId, from: 5, to: 2 })).statusCode).toBe(400);
    await call("POST", HOST_A, "/api/v1/users", tokA, { email: "w@grand.test", fullName: "W", role: "waiter", password: "waiter-pass-1" });
    const w = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, w, { sectionId: secId, number: "X9" })).statusCode).toBe(403);
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, w)).statusCode).toBe(200);
  });
});

describe("opening orders", () => {
  it("dine-in needs a table and guests; table turns running", async () => {
    expect((await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "dine_in", pax: 2 })).statusCode).toBe(400);
    expect((await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "dine_in", tableId: t1 })).statusCode).toBe(400);
    const o = ok(await open(t1, 3), 201).json();
    expect(o).toMatchObject({ type: "dine_in", status: "open", pax: 3, tableNumber: "T1", subtotalPaise: 0 });
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json();
    expect(f.sections[0].tables[0]).toMatchObject({ status: "running", order: { id: o.id, pax: 3 } });
  });

  it("a second order on the same table is refused and points to the existing one", async () => {
    const r = await open(t1);
    expect(r.statusCode).toBe(409);
    expect(r.json().orderId).toBeTruthy();
  });

  it("two waiters opening the same table at the same instant: exactly one wins", async () => {
    const results = await Promise.all([open(t3), open(t3), open(t3), open(t3)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
  });

  it("takeaway and delivery get tokens that increase per outlet per day, even under concurrency", async () => {
    const mk = () => call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "takeaway" });
    const rs = await Promise.all([mk(), mk(), mk(), mk(), mk()]);
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    expect(rs.map((r) => r.json().tokenNo).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect((await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "delivery" })).statusCode).toBe(400);
    const d = await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "delivery", customerPhone: "+919800000000", deliveryAddress: "12 MG Road" });
    expect(d.json().tokenNo).toBe(6);
  });

  it("a retried request with the same Idempotency-Key does not create a second order", async () => {
    const key = "retry-key-0001";
    const a = await open(t2, 2, { "idempotency-key": key });
    const b = await open(t2, 2, { "idempotency-key": key });
    expect(a.statusCode).toBe(201); expect(b.statusCode).toBe(201);
    expect(b.json().id).toBe(a.json().id);
    const n = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM orders WHERE table_id=$1", [t2]));
    expect(n.rows[0].n).toBe(1);
    await call("POST", HOST_A, `/api/v1/orders/${a.json().id}/cancel`, tokA, { reason: "test cleanup" });
  });
});

describe("adding items", () => {
  let orderId: string;
  beforeAll(async () => { orderId = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables[0].order.id; });

  it("snapshots name and price; variant price and add-ons are included in the total", async () => {
    const o = ok(await add(orderId, { itemId: tikka, variantId: tikkaFull, qty: 2, addonIds: [cheese], note: "less oil" }), 201).json();
    expect(o.lines[0]).toMatchObject({ name: "Paneer Tikka", variantName: "Full", unitPricePaise: 28000, qty: 2, note: "less oil", status: "pending", lineTotalPaise: 60000 });
    expect(o.lines[0].addons).toEqual([{ name: "Extra cheese", pricePaise: 2000 }]);
    expect(o.subtotalPaise).toBe(60000);
  });

  it("enforces variants, add-on rules, availability and quantity", async () => {
    expect((await add(orderId, { itemId: tikka })).statusCode).toBe(400);                                         // variant required
    expect((await add(orderId, { itemId: coffee, variantId: tikkaHalf })).statusCode).toBe(400);                   // item has no variants
    expect((await add(orderId, { itemId: tikka, variantId: tikkaHalf, addonIds: [cheese, chutney] })).statusCode).toBe(400);   // max 1
    expect((await add(orderId, { itemId: thali })).statusCode).toBe(400);                                         // must pick spice level
    expect((await add(orderId, { itemId: thali, addonIds: [spicy] })).statusCode).toBe(201);
    expect((await add(orderId, { itemId: soldOut })).statusCode).toBe(409);                                       // out of stock
    expect((await add(orderId, { itemId: coffee, qty: 0 })).statusCode).toBe(400);
    expect((await add(orderId, { itemId: tikka, variantId: tikkaHalf, addonIds: [spicy] })).statusCode).toBe(400);   // add-on from another item
  });

  it("outlet price override applies to the order price", async () => {
    await call("PUT", HOST_A, `/api/v1/outlets/${outletA}/items/${coffee}`, tokA, { pricePaise: 15000, available: null });
    const o = ok(await add(orderId, { itemId: coffee }), 201).json();
    expect(o.lines.at(-1).unitPricePaise).toBe(15000);
  });

  it("later menu edits do not change a line already on the order", async () => {
    await call("PATCH", HOST_A, `/api/v1/items/${coffee}`, tokA, { name: "Iced Coffee", pricePaise: 99900 });
    const o = (await call("GET", HOST_A, `/api/v1/orders/${orderId}`, tokA)).json();
    const line = o.lines.find((l: { name: string }) => l.name === "Cold Coffee");
    expect(line.unitPricePaise).toBe(15000);
  });

  it("pending lines can be edited and removed (kept as cancelled, excluded from the total)", async () => {
    const o = (await call("GET", HOST_A, `/api/v1/orders/${orderId}`, tokA)).json();
    const line = o.lines.find((l: { name: string }) => l.name === "Thali");
    const before = o.subtotalPaise;
    const up = ok(await call("PATCH", HOST_A, `/api/v1/orders/${orderId}/items/${line.id}`, tokA, { qty: 3 })).json();
    expect(up.subtotalPaise).toBe(before + 2 * 25000);
    const del = ok(await call("DELETE", HOST_A, `/api/v1/orders/${orderId}/items/${line.id}`, tokA)).json();
    expect(del.subtotalPaise).toBe(before - 25000);
    expect(del.lines.find((l: { id: string }) => l.id === line.id).status).toBe("cancelled");
  });

  it("lines already sent to the kitchen cannot be edited or removed here", async () => {
    const o = (await call("GET", HOST_A, `/api/v1/orders/${orderId}`, tokA)).json();
    const line = o.lines.find((l: { status: string }) => l.status === "pending");
    await withTenant(A.id, (q) => q.query("UPDATE order_items SET status='sent' WHERE id=$1", [line.id]));   // Sprint 6 does this via KOT
    expect((await call("PATCH", HOST_A, `/api/v1/orders/${orderId}/items/${line.id}`, tokA, { qty: 1 })).statusCode).toBe(409);
    expect((await call("DELETE", HOST_A, `/api/v1/orders/${orderId}/items/${line.id}`, tokA)).statusCode).toBe(409);
    const waiter = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    expect((await call("POST", HOST_A, `/api/v1/orders/${orderId}/cancel`, waiter, { reason: "changed mind" })).statusCode).toBe(403);   // needs a manager once sent
    await withTenant(A.id, (q) => q.query("UPDATE order_items SET status='pending' WHERE id=$1", [line.id]));
  });

  it("retrying the same add (same key) does not add the item twice", async () => {
    const before = (await call("GET", HOST_A, `/api/v1/orders/${orderId}`, tokA)).json().lines.length;
    const hdr = { "idempotency-key": "add-key-00001" };
    await add(orderId, { itemId: coffee }, hdr); await add(orderId, { itemId: coffee }, hdr);
    expect((await call("GET", HOST_A, `/api/v1/orders/${orderId}`, tokA)).json().lines.length).toBe(before + 1);
  });
});

describe("transfer, merge, cancel", () => {
  it("transfer moves the order to a vacant table only", async () => {
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables;
    const o1 = f[0].order.id, o3 = f[2].order.id;
    expect((await call("POST", HOST_A, `/api/v1/orders/${o1}/transfer`, tokA, { toTableId: t3 })).statusCode).toBe(409);   // T3 is running
    ok(await call("POST", HOST_A, `/api/v1/orders/${o1}/transfer`, tokA, { toTableId: t2 }));
    const f2 = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables;
    expect(f2.map((t: { number: string; status: string }) => `${t.number}:${t.status}`)).toEqual(["T1:vacant", "T2:running", "T3:running"]);
    ok(await call("POST", HOST_A, `/api/v1/orders/${o1}/transfer`, tokA, { toTableId: t1 }));   // back
    void o3;
  });

  it("merge moves all lines and guests into one order and frees the other table", async () => {
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables;
    const o1 = f[0].order.id, o3 = f[2].order.id;
    ok(await add(o3, { itemId: coffee, qty: 2 }), 201);
    const before1 = (await call("GET", HOST_A, `/api/v1/orders/${o1}`, tokA)).json(), before3 = (await call("GET", HOST_A, `/api/v1/orders/${o3}`, tokA)).json();
    const merged = ok(await call("POST", HOST_A, `/api/v1/orders/${o1}/merge`, tokA, { fromOrderId: o3 })).json();
    expect(merged.subtotalPaise).toBe(before1.subtotalPaise + before3.subtotalPaise);
    expect(merged.pax).toBe(before1.pax + before3.pax);
    const f2 = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables;
    expect(f2[2].status).toBe("vacant");
    expect((await call("POST", HOST_A, `/api/v1/orders/${o1}/merge`, tokA, { fromOrderId: o3 })).statusCode).toBe(409);   // already merged
    expect((await call("POST", HOST_A, `/api/v1/orders/${o1}/merge`, tokA, { fromOrderId: o1 })).statusCode).toBe(400);
  });

  it("cancelling frees the table and keeps the order for the record", async () => {
    const id = ok(await open(t3, 1), 201).json().id;
    expect((await call("POST", HOST_A, `/api/v1/orders/${id}/cancel`, tokA, { reason: "x" })).statusCode).toBe(400);   // reason too short
    ok(await call("POST", HOST_A, `/api/v1/orders/${id}/cancel`, tokA, { reason: "Guests left" }));
    expect((await call("GET", HOST_A, `/api/v1/orders/${id}`, tokA)).json().status).toBe("cancelled");
    expect((await add(id, { itemId: coffee })).statusCode).toBe(409);   // cannot add to a cancelled order
    expect((await open(t3, 1)).statusCode).toBe(201);
    const log = await withTenant(A.id, (q) => q.query("SELECT 1 FROM audit_logs WHERE action IN ('order.merged','order.transferred','order.cancelled')"));
    expect(log.rowCount).toBeGreaterThanOrEqual(3);
  });

  it("the app cannot delete orders or lines at all", async () => {
    await expect(withTenant(A.id, (q) => q.query("DELETE FROM orders"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(A.id, (q) => q.query("DELETE FROM order_items"))).rejects.toThrow(/permission denied/);
  });
});

describe("hotel isolation for orders", () => {
  it("hotel B cannot see, change or use hotel A's orders and tables", async () => {
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables;
    const orderA = f.find((t: { order: unknown }) => t.order).order.id;
    expect((await call("GET", HOST_B, `/api/v1/orders/${orderA}`, tokB)).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/orders/${orderA}/items`, tokB, { itemId: coffee })).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/orders/${orderA}/cancel`, tokB, { reason: "sabotage" })).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/outlets/${outletA}/floor`, tokB)).json().sections).toEqual([]);
    const r = await call("POST", HOST_B, "/api/v1/orders", tokB, { outletId: outletB, type: "dine_in", tableId: t2, pax: 2 });   // A's table
    expect(r.statusCode).toBe(400);
    expect((await call("POST", HOST_B, "/api/v1/orders", tokB, { outletId: outletA, type: "takeaway" })).statusCode).toBe(400);   // A's outlet
  });
  it("an idempotency key from hotel A means nothing to hotel B", async () => {
    const key = "shared-key-0001";
    await call("POST", HOST_B, `/api/v1/outlets/${outletB}/sections`, tokB, { name: "Main" });
    const a = await call("POST", HOST_B, "/api/v1/orders", tokB, { outletId: outletB, type: "takeaway" }, { "idempotency-key": key });
    const keys = await getOwnerPool().query("SELECT count(*)::int n FROM idempotency_keys WHERE key LIKE '%shared-key-0001'");
    expect(a.statusCode).toBe(201); expect(keys.rows[0].n).toBe(1);
  });
});

describe("live updates (WebSocket)", () => {
  it("floor changes are pushed to the hotel's own connections only", async () => {
    await app.ready();
    const wsA = await app.injectWS("/ws", { headers: { host: HOST_A } });
    const wsB = await app.injectWS("/ws", { headers: { host: HOST_B } });
    const next = (ws: typeof wsA, ms = 800) => new Promise<string | null>((res) => { const t = setTimeout(() => res(null), ms); ws.once("message", (d: Buffer) => { clearTimeout(t); res(d.toString()); }); });
    const readyA = next(wsA), readyB = next(wsB);
    wsA.send(JSON.stringify({ type: "auth", token: tokA })); wsB.send(JSON.stringify({ type: "auth", token: tokB }));
    expect(JSON.parse((await readyA)!)).toEqual({ type: "ready" }); expect(JSON.parse((await readyB)!)).toEqual({ type: "ready" });
    const gotA = next(wsA), gotB = next(wsB);
    ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "takeaway" }), 201);
    expect(JSON.parse((await gotA)!)).toEqual({ type: "floor.changed", outletId: outletA });
    expect(await gotB).toBeNull();      // hotel B heard nothing
    wsA.terminate(); wsB.terminate();
  });

  it("rejects a socket that sends a token from another hotel, or no token", async () => {
    const closeCode = (ws: Awaited<ReturnType<typeof app.injectWS>>) => new Promise<number>((res) => ws.once("close", (c: number) => res(c)));
    const bad = await app.injectWS("/ws", { headers: { host: HOST_A } });
    const c1 = closeCode(bad); bad.send(JSON.stringify({ type: "auth", token: tokB }));
    expect(await c1).toBe(4401);
    const junk = await app.injectWS("/ws", { headers: { host: HOST_A } });
    const c2 = closeCode(junk); junk.send("not json");
    expect(await c2).toBe(4400);
  });
});
