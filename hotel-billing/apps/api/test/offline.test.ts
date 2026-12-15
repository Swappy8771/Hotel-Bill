import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";
// @ts-ignore: the offline module is plain JavaScript shared with the browser
import { NetworkError, memoryStore, idbStore, createOutbox, flush, ops, priceSelection, newLocalOrder, addLocalLine, editLocalLine, markKotQueued, cache, localOrders } from "../../web/public/offline.js";

const app = buildServer();
let A: { id: string }, B: { id: string };
let tok: string, tokB: string, refresh: string, outlet: string, tables: string[], ti = 0;
let tikka: string, coffee: string, soldOut: string, tikkaFull: string, tikkaHalf: string, cheese: string, chutney: string;
let menuItems: any[];

// A pretend network between the device and the server. It can be down, or lose the reply after the server has already done the work.
const net = { down: false, loseReply: false, expire: false, fiveHundred: false };
let currentToken = () => tok;
function makeSend(host = HOST_A, token: () => string = () => tok) {
  return async (op: any) => {
    if (net.down) throw new NetworkError();
    if (net.fiveHundred) return { status: 503, body: { error: "busy" } };
    const bearer = net.expire ? "expired.token.value" : token();
    const r = await app.inject({ method: op.method, url: op.url, headers: { ...authed(host, bearer), "idempotency-key": op.id, "x-queued-at": op.queuedAt }, payload: op.body });
    if (net.loseReply) throw new NetworkError();
    return { status: r.statusCode, body: r.json() };
  };
}
const refreshAuth = async () => {
  const r = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", headers: { host: HOST_A }, payload: { refreshToken: refresh } });
  if (r.statusCode !== 200) return false;
  tok = r.json().accessToken; refresh = r.json().refreshToken; net.expire = false; return true;
};
const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, host = HOST_A, t = () => tok) =>
  app.inject({ method, url, headers: authed(host, t()), ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const uuid = () => crypto.randomUUID();
const serverOrder = async (id: string) => (await call("GET", `/api/v1/orders/${id}`)).json();
const reset = () => { net.down = net.loseReply = net.expire = net.fiveHundred = false; };

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
  const login = await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1"); tok = login.accessToken; refresh = login.refreshToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outlet = (await call("GET", "/api/v1/outlets")).json()[0].id;
  const sec = ok(await call("POST", `/api/v1/outlets/${outlet}/sections`, { name: "Hall" }), 201).json().id;
  ok(await call("POST", `/api/v1/outlets/${outlet}/tables`, { sectionId: sec, prefix: "T", from: 1, to: 40 }), 201);
  tables = (await call("GET", `/api/v1/outlets/${outlet}/floor`)).json().sections[0].tables.map((t: { id: string }) => t.id);
  const cat = ok(await call("POST", "/api/v1/categories", { name: "Menu" }), 201).json().id;
  const grp = ok(await call("POST", "/api/v1/addon-groups", { name: "Extras", minSelect: 0, maxSelect: 2, addons: [{ name: "Extra cheese", pricePaise: 2000 }, { name: "Chutney", pricePaise: 500 }] }), 201).json().id;
  const mk = async (name: string, price: number, extra: object = {}) => ok(await call("POST", "/api/v1/items", { categoryId: cat, name, foodType: "veg", taxCode: "FOOD_5", pricePaise: price, ...extra }), 201).json().id as string;
  tikka = await mk("Paneer Tikka", 28000, { variants: [{ name: "Half", pricePaise: 16000 }, { name: "Full", pricePaise: 28000 }], addonGroupIds: [grp] });
  coffee = await mk("Cold Coffee", 12000); soldOut = await mk("Fish Fry", 30000);
  menuItems = (await call("GET", `/api/v1/menu?outletId=${outlet}`)).json().categories[0].items;     // what the device keeps for offline use
  const tk = menuItems.find((i) => i.name === "Paneer Tikka");
  tikkaFull = tk.variants.find((v: any) => v.name === "Full").id; tikkaHalf = tk.variants.find((v: any) => v.name === "Half").id;
  cheese = tk.addonGroups[0].addons.find((a: any) => a.name === "Extra cheese").id; chutney = tk.addonGroups[0].addons.find((a: any) => a.name === "Chutney").id;
  ok(await call("PATCH", `/api/v1/items/${soldOut}/availability`, { available: false }));
});
afterAll(closePools);

const device = () => { const store = memoryStore(); return { store, outbox: createOutbox(store) }; };
const open = (o: any, tableId = tables[ti++]!, pax = 2) => ops.open({ id: uuid(), outletId: outlet, type: "dine_in", tableId, pax, ...o });

describe("working with no connection, then syncing", () => {
  it("a whole service queued offline reaches the server in order, once the network is back", async () => {
    reset(); const { outbox } = device();
    const order = uuid(), l1 = uuid(), l2 = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 3 }));
    await outbox.enqueue(ops.add(order, l1, tikka, { variantId: tikkaFull, qty: 2, addonIds: [cheese], note: "less oil" }));
    await outbox.enqueue(ops.add(order, l2, coffee, { qty: 1 }));
    await outbox.enqueue(ops.kot(order));
    net.down = true;
    const r1 = await flush(outbox, { send: makeSend() });
    expect(r1.stopped).toBe("offline"); expect((await outbox.counts()).queued).toBe(4);
    expect((await call("GET", `/api/v1/orders/${order}`)).statusCode).toBe(404);                      // the server has heard nothing

    net.down = false;
    const r2 = await flush(outbox, { send: makeSend() });
    expect(r2).toMatchObject({ stopped: null, conflicts: [] }); expect(r2.synced).toHaveLength(4);
    expect((await outbox.counts()).total).toBe(0);
    const o = await serverOrder(order);
    expect(o).toMatchObject({ id: order, status: "open", pax: 3 });                                     // the order kept the id the device chose
    expect(o.lines.map((l: any) => [l.id, l.name, l.qty, l.status])).toEqual([[l1, "Paneer Tikka", 2, "sent"], [l2, "Cold Coffee", 1, "sent"]]);
    expect(o.lines[0]).toMatchObject({ variantName: "Full", note: "less oil", lineTotalPaise: 60000 });
    const kot = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM kots WHERE order_id=$1", [order]));
    expect(kot.rows[0].n).toBeGreaterThan(0);
    const log = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='order.opened' AND entity_id=$1", [order]));
    expect(Date.parse(log.rows[0].details.queuedAt)).toBeLessThanOrEqual(Date.now());                    // the audit trail records when it was really taken
  });

  it("a reply lost on the way back causes no duplicates when the device tries again", async () => {
    reset(); const { outbox } = device();
    const order = uuid(), l1 = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 }));
    await outbox.enqueue(ops.add(order, l1, coffee, { qty: 2 })); await outbox.enqueue(ops.kot(order));
    net.loseReply = true;
    expect((await flush(outbox, { send: makeSend() })).stopped).toBe("offline");                         // the server did the work, the device never heard
    expect((await serverOrder(order)).lines).toHaveLength(0);                                            // (only the open went through before the first lost reply)
    for (let i = 0; i < 3; i++) await flush(outbox, { send: makeSend() });                               // each retry makes the server work, then loses the reply
    net.loseReply = false;
    await flush(outbox, { send: makeSend() });
    const o = await serverOrder(order);
    expect(o.lines).toHaveLength(1); expect(o.lines[0]).toMatchObject({ qty: 2, status: "sent" });
    expect((await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM orders WHERE id=$1", [order]))).rows[0].n).toBe(1);
    expect((await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM kots WHERE order_id=$1", [order]))).rows[0].n).toBe(1);
    expect((await outbox.counts()).total).toBe(0);
  });

  it("two devices open the same table offline: the second one's items join the first one's order", async () => {
    reset(); const t = tables[ti++]!;
    const d1 = device(), d2 = device();
    const o1 = uuid(), o2 = uuid();
    await d1.outbox.enqueue(ops.open({ id: o1, outletId: outlet, type: "dine_in", tableId: t, pax: 2 })); await d1.outbox.enqueue(ops.add(o1, uuid(), coffee, { qty: 1 }));
    await d2.outbox.enqueue(ops.open({ id: o2, outletId: outlet, type: "dine_in", tableId: t, pax: 4 })); await d2.outbox.enqueue(ops.add(o2, uuid(), tikka, { variantId: tikkaHalf })); await d2.outbox.enqueue(ops.kot(o2));
    await flush(d1.outbox, { send: makeSend() });
    const events: any[] = [];
    const r = await flush(d2.outbox, { send: makeSend(), onEvent: (e: any) => events.push(e) });
    expect(r.merged).toEqual([{ from: o2, to: o1 }]); expect(events.map((e) => e.type)).toContain("merged");
    expect((await call("GET", `/api/v1/orders/${o2}`)).statusCode).toBe(404);                            // the second order never existed
    const merged = await serverOrder(o1);
    expect(merged.lines.map((l: any) => l.name).sort()).toEqual(["Cold Coffee", "Paneer Tikka"]);
    expect(merged.lines.find((l: any) => l.name === "Paneer Tikka").status).toBe("sent");               // device 2's kitchen request went through
    expect((await d2.outbox.counts()).total).toBe(0);
  });

  it("an item that sold out meanwhile is reported, everything else still goes through, and it can be retried", async () => {
    reset(); const { outbox } = device();
    const order = uuid(), good = uuid(), bad = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 }));
    await outbox.enqueue(ops.add(order, good, coffee, {})); await outbox.enqueue(ops.add(order, bad, soldOut, {})); await outbox.enqueue(ops.kot(order));
    const r = await flush(outbox, { send: makeSend() });
    expect(r.conflicts).toHaveLength(1); expect(r.conflicts[0]).toMatchObject({ lineId: bad, error: expect.stringMatching(/not available/) });
    const o = await serverOrder(order);
    expect(o.lines.map((l: any) => l.name)).toEqual(["Cold Coffee"]); expect(o.lines[0].status).toBe("sent");   // the good item reached the kitchen
    const left = await outbox.list(); expect(left).toHaveLength(1); expect(left[0].status).toBe("conflict");
    await call("PATCH", `/api/v1/items/${soldOut}/availability`, { available: true });
    await outbox.retry(left[0].id);
    expect((await flush(outbox, { send: makeSend() })).synced).toHaveLength(1);
    expect((await serverOrder(order)).lines.map((l: any) => l.name)).toEqual(["Cold Coffee", "Fish Fry"]);
    await call("PATCH", `/api/v1/items/${soldOut}/availability`, { available: false });
  });

  it("if opening the table fails, nothing else for that order is sent, while other orders carry on", async () => {
    reset(); const { outbox } = device();
    const badOrder = uuid(), goodOrder = uuid();
    await outbox.enqueue(ops.open({ id: badOrder, outletId: outlet, type: "dine_in", tableId: uuid(), pax: 2 }));       // a table that does not exist
    await outbox.enqueue(ops.add(badOrder, uuid(), coffee, {})); await outbox.enqueue(ops.kot(badOrder));
    await outbox.enqueue(ops.open({ id: goodOrder, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 1 })); await outbox.enqueue(ops.add(goodOrder, uuid(), coffee, {}));
    const r = await flush(outbox, { send: makeSend() });
    expect(r.conflicts).toHaveLength(1); expect(r.conflicts[0].kind).toBe("open");
    expect(r.synced).toHaveLength(2); expect((await serverOrder(goodOrder)).lines).toHaveLength(1);
    const left = await outbox.list(); expect(left.map((o: any) => `${o.kind}:${o.status}`)).toEqual(["open:conflict", "add:queued", "kot:queued"]);   // held, never sent
    await outbox.discardOrder(badOrder); expect((await outbox.counts()).total).toBe(0);
  });

  it("items added and then changed or removed before syncing: the server only sees the final result", async () => {
    reset(); const { outbox } = device();
    const order = uuid(), a = uuid(), b = uuid(), c = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 }));
    await outbox.enqueue(ops.add(order, a, coffee, { qty: 1 })); await outbox.enqueue(ops.add(order, b, tikka, { variantId: tikkaHalf })); await outbox.enqueue(ops.add(order, c, coffee, { qty: 1 }));
    expect(await outbox.setQty(a, 3)).toBe(true); expect(await outbox.dropAdd(b)).toBe(true); expect(await outbox.setNote(c, "no ice")).toBe(true);
    expect(await outbox.dropAdd(uuid())).toBe(false);
    await flush(outbox, { send: makeSend() });
    const o = await serverOrder(order);
    expect(o.lines.map((l: any) => [l.name, l.qty, l.note])).toEqual([["Cold Coffee", 3, null], ["Cold Coffee", 1, "no ice"]]);
  });
});

describe("login and server trouble during a sync", () => {
  it("an expired login is renewed quietly and the queue carries on", async () => {
    reset(); const { outbox } = device();
    const order = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 })); await outbox.enqueue(ops.add(order, uuid(), coffee, {}));
    net.expire = true;
    const r = await flush(outbox, { send: makeSend(HOST_A, () => tok), refreshAuth });
    expect(r.stopped).toBeNull(); expect(r.synced).toHaveLength(2);
    expect((await serverOrder(order)).lines).toHaveLength(1);
  });
  it("if the login cannot be renewed the queue waits safely for the person to sign in again", async () => {
    reset(); const { outbox } = device();
    const order = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 }));
    net.expire = true;
    const r = await flush(outbox, { send: makeSend(), refreshAuth: async () => false });
    expect(r.stopped).toBe("auth"); expect((await outbox.counts()).queued).toBe(1);
    net.expire = false; expect((await flush(outbox, { send: makeSend() })).synced).toHaveLength(1);
  });
  it("a busy or failing server stops the sync without losing or duplicating anything", async () => {
    reset(); const { outbox } = device();
    await outbox.enqueue(ops.open({ id: uuid(), outletId: outlet, type: "takeaway" }));
    net.fiveHundred = true;
    expect((await flush(outbox, { send: makeSend() })).stopped).toBe("server");
    const [op] = await outbox.list(); expect(op).toMatchObject({ status: "queued", attempts: 1, error: expect.stringMatching(/busy/i) });
    net.fiveHundred = false; expect((await flush(outbox, { send: makeSend() })).synced).toHaveLength(1);
  });
  it("an order already sent to the kitchen from elsewhere is not an error", async () => {
    reset(); const { outbox } = device();
    const order = uuid();
    await outbox.enqueue(ops.open({ id: order, outletId: outlet, type: "dine_in", tableId: tables[ti++], pax: 2 })); await outbox.enqueue(ops.add(order, uuid(), coffee, {})); await outbox.enqueue(ops.kot(order));
    await flush(outbox, { send: makeSend() });
    await outbox.enqueue(ops.kot(order));                                              // a second "send to kitchen" with nothing new
    const r = await flush(outbox, { send: makeSend() });
    expect(r.conflicts).toEqual([]); expect((await outbox.counts()).total).toBe(0);
  });
});

describe("the server accepts device-chosen ids safely", () => {
  it("the same device repeating an order gets it back; another user or hotel cannot take its id", async () => {
    reset(); const id = uuid(), t = tables[ti++];
    const body = { id, outletId: outlet, type: "dine_in", tableId: t, pax: 2 };
    expect(ok(await call("POST", "/api/v1/orders", body), 201).json().id).toBe(id);
    expect(ok(await call("POST", "/api/v1/orders", body), 201).json().id).toBe(id);                      // repeated without any key: no second order
    expect((await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM orders WHERE id=$1", [id]))).rows[0].n).toBe(1);
    ok(await call("POST", "/api/v1/users", { email: "w@grand.test", fullName: "W", role: "waiter", password: "waiter-pass-1" }), 201);
    const w = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    expect((await call("POST", "/api/v1/orders", body, HOST_A, () => w)).statusCode).toBe(409);        // someone else cannot reuse it
    const sec = ok(await call("POST", `/api/v1/outlets/${(await call("GET", "/api/v1/outlets", undefined, HOST_B, () => tokB)).json()[0].id}/sections`, { name: "S" }, HOST_B, () => tokB), 201).json().id;
    void sec;
    const ob = (await call("GET", "/api/v1/outlets", undefined, HOST_B, () => tokB)).json()[0].id;
    const r = await call("POST", "/api/v1/orders", { id, outletId: ob, type: "takeaway" }, HOST_B, () => tokB);   // hotel B picks A's id: refused, and nothing about A is revealed
    expect(r.statusCode).toBe(409); expect(r.json()).toEqual({ error: "That id is already in use" });
    const line = uuid();
    ok(await call("POST", `/api/v1/orders/${id}/items`, { lineId: line, itemId: coffee }), 201);
    ok(await call("POST", `/api/v1/orders/${id}/items`, { lineId: line, itemId: coffee }), 201);        // repeated line: still one
    expect((await serverOrder(id)).lines).toHaveLength(1);
    expect((await call("POST", `/api/v1/orders/${id}/items`, { lineId: line, itemId: coffee }, HOST_A, () => w)).statusCode).toBe(409);
  });
  it("a made-up queued time is ignored unless it is a believable time in the past", async () => {
    const id = uuid();
    for (const [h, expectSaved] of [["2020-01-01T00:00:00Z", false], ["2999-01-01T00:00:00Z", false], ["garbage", false], [new Date(Date.now() - 3600_000).toISOString(), true]] as const) {
      const oid = uuid();
      await app.inject({ method: "POST", url: "/api/v1/orders", headers: { ...authed(HOST_A, tok), "x-queued-at": h }, payload: { id: oid, outletId: outlet, type: "takeaway" } });
      const row = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='order.opened' AND entity_id=$1", [oid]));
      expect(row.rows[0].details.queuedAt !== undefined && row.rows[0].details.queuedAt !== null, h).toBe(expectSaved);
    }
    void id;
  });
});

describe("what the screen shows offline matches the server", () => {
  it("prices a selection exactly as the server does, and refuses the same mistakes", async () => {
    const tk = menuItems.find((i) => i.name === "Paneer Tikka");
    const cases: any[] = [{ variantId: tikkaFull, qty: 2, addonIds: [cheese] }, { variantId: tikkaHalf, qty: 1, addonIds: [cheese, chutney] }, { variantId: tikkaHalf, qty: 3 }];
    for (const sel of cases) {
      const local = priceSelection(tk, sel); expect(local.ok).toBe(true);
      const o = ok(await call("POST", "/api/v1/orders", { outletId: outlet, type: "takeaway" }), 201).json();
      const line = ok(await call("POST", `/api/v1/orders/${o.id}/items`, { itemId: tikka, ...sel }), 201).json().lines[0];
      expect(local.lineTotalPaise).toBe(line.lineTotalPaise); expect(local.unitPricePaise).toBe(line.unitPricePaise);
    }
    expect(priceSelection(tk, {}).errors[0]).toMatch(/Choose a variant/);
    expect(priceSelection(tk, { variantId: tikkaFull, addonIds: [cheese, chutney, "x"] }).ok).toBe(false);
    expect(priceSelection({ ...menuItems.find((i) => i.name === "Fish Fry"), available: false }, {}).errors[0]).toMatch(/not available/);
  });
  it("builds a local order, edits it before sync, and marks it as waiting for the kitchen", async () => {
    const coffeeItem = menuItems.find((i) => i.name === "Cold Coffee");
    let o = newLocalOrder({ id: uuid(), outletId: outlet, type: "dine_in", tableId: tables[0], tableNumber: "T1", pax: 2 });
    o = addLocalLine(o, coffeeItem, { qty: 2 }, "l1"); o = addLocalLine(o, coffeeItem, { qty: 1 }, "l2");
    expect(o.subtotalPaise).toBe(36000);
    o = editLocalLine(o, "l1", { qty: 1 }); expect(o.subtotalPaise).toBe(24000);
    o = editLocalLine(o, "l2", { remove: true }); expect(o.lines.map((l: any) => l.id)).toEqual(["l1"]);
    o = markKotQueued(o); expect(o.lines[0]).toMatchObject({ status: "sent", kotQueued: true });
    expect(() => editLocalLine(o, "l1", { qty: 5 })).toThrow(/already sent/);
  });
});

describe("storage", () => {
  it("the browser store (IndexedDB) keeps the queue in order and survives being reopened", async () => {
    const factory = new IDBFactory();
    const s1 = idbStore("test-db", factory, IDBKeyRange), ob1 = createOutbox(s1);
    for (const n of [1, 2, 3]) await ob1.enqueue(ops.add(uuid(), uuid(), coffee, { qty: n }));
    const s2 = idbStore("test-db", factory, IDBKeyRange);                                             // a new store object on the same database: like reopening the page
    const list = await createOutbox(s2).list();
    expect(list.map((o: any) => o.body.qty)).toEqual([1, 2, 3]); expect(list.map((o: any) => o.seq)).toEqual([1, 2, 3]);
    await s2.put("x:1", { a: 1 }); await s2.del("x:1"); expect(await s2.get("x:1")).toBeUndefined();
    await cache.put(s2, "menu:o1", { hello: "menu" }); expect((await cache.get(s2, "menu:o1")).value).toEqual({ hello: "menu" });
  });
  it("local orders are dropped once nothing is waiting for them", async () => {
    const { store, outbox } = device();
    const a = uuid(), b = uuid();
    await localOrders.save(store, newLocalOrder({ id: a, outletId: outlet, type: "takeaway" })); await localOrders.save(store, newLocalOrder({ id: b, outletId: outlet, type: "takeaway" }));
    await outbox.enqueue(ops.kot(b));
    await localOrders.prune(store, outbox);
    expect((await localOrders.list(store)).map((o: any) => o.id)).toEqual([b]);
  });
  it("two devices' queues are fully separate", async () => {
    const d1 = device(), d2 = device();
    await d1.outbox.enqueue(ops.kot(uuid()));
    expect((await d2.outbox.counts()).total).toBe(0);
  });
});
