import { describe, it, expect, beforeAll, afterAll } from "vitest";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { Receipt, renderKot } from "../src/escpos.js";
import { sweepPrintJobs } from "../src/printing.js";
import { runAgent } from "../../print-agent/src/agent.js";

const app = buildServer(), live = buildServer();
let A: { id: string }, tokA: string, tokB: string, tokW: string, tokM: string, tokK: string;
let outletA: string, outletB: string, t1: string, t2: string, t3: string, pasta: string, beer: string, managerId: string;
let ksKitchen: string, ksBar: string;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", host: string, url: string, token: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...authed(host, token), ...extra }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const until = async (fn: () => Promise<boolean>, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

// A fake network printer: collects the bytes each connection sends.
function fakePrinter() {
  const received: Buffer[] = [];
  const server = net.createServer((s) => { const chunks: Buffer[] = []; s.on("data", (d) => chunks.push(d)); s.on("end", () => received.push(Buffer.concat(chunks))); });
  return new Promise<{ port: number; received: Buffer[]; close: () => void }>((res) => server.listen(0, "127.0.0.1", () => res({ port: (server.address() as AddressInfo).port, received, close: () => server.close() })));
}
const openOrder = async (table: string, tok = tokA) => ok(await call("POST", HOST_A, "/api/v1/orders", tok, { outletId: outletA, type: "dine_in", tableId: table, pax: 2 }), 201).json().id as string;
const addItem = async (order: string, itemId: string, extra: object = {}, tok = tokA) => ok(await call("POST", HOST_A, `/api/v1/orders/${order}/items`, tok, { itemId, ...extra }), 201).json();
const jobs = async (status?: string) => (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs${status ? `?status=${status}` : ""}`, tokA)).json().jobs as { id: string; status: string; title: string; printer: string; last_error: string | null; attempts: number }[];

beforeAll(async () => {
  await setupDb();
  ({ a: A } = await twoTenants());
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outletA = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  outletB = (await call("GET", HOST_B, "/api/v1/outlets", tokB)).json()[0].id;
  for (const [email, role, pw] of [["w@grand.test", "waiter", "waiter-pass-1"], ["m@grand.test", "manager", "manager-pass-1"], ["k@grand.test", "kitchen", "kitchen-pass-1"]])
    ok(await call("POST", HOST_A, "/api/v1/users", tokA, { email, fullName: role, role, password: pw }), 201);
  tokW = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
  tokM = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken;
  tokK = (await loginAs(app, HOST_A, "k@grand.test", "kitchen-pass-1")).accessToken;
  ok(await call("POST", HOST_A, "/api/v1/me/pin", tokM, { pin: "4821" }));
  managerId = (await call("GET", HOST_A, "/api/v1/approvers", tokW)).json().find((u: { role: string }) => u.role === "manager").id;

  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 3 }), 201);
  [t1, t2, t3] = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.map((t: { id: string }) => t.id);
  const ks = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json();
  ksKitchen = ks.find((x: { name: string }) => x.name === "Kitchen").id; ksBar = ks.find((x: { name: string }) => x.name === "Bar").id;
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "All" }), 201).json().id;
  const mk = async (name: string, kitchenSectionId: string, price: number) => ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name, foodType: "veg", taxCode: "FOOD_5", kitchenSectionId, pricePaise: price }), 201).json().id as string;
  pasta = await mk("Pasta Alfredo", ksKitchen, 32000); beer = await mk("Craft Beer", ksBar, 40000);
});
afterAll(async () => { await live.close(); await closePools(); });

describe("ticket layout (ESC/POS)", () => {
  it("wraps to the paper width and never exceeds it", () => {
    for (const mm of [58, 80] as const) {
      const r = new Receipt(mm); r.wrap("1 x " + "Very long dish name ".repeat(6));
      const text = r.build().subarray(2).toString("latin1").split("\n").map((l) => l.replace(/[\x00-\x1f]/g, ""));
      expect(Math.max(...text.map((l) => l.length))).toBeLessThanOrEqual(mm === 58 ? 32 : 48);
    }
  });
  it("prints non-ASCII as ? instead of garbage, and ends with a cut command", () => {
    const b = renderKot({ kotNo: 7, kind: "order", section: "Kitchen", outlet: "X", where: "TABLE T1", at: new Date(), lines: [{ qty: 1, name: "Paneer पनीर", addons: [] }] }, 80);
    expect(b.toString("latin1")).toContain("Paneer ???");
    expect(b.subarray(-4).equals(Buffer.from([0x1d, 0x56, 0x42, 0x00]))).toBe(true);
  });
  it("a void ticket is unmistakable", () => {
    const b = renderKot({ kotNo: 9, kind: "void", section: "Bar", outlet: "X", where: "TABLE T2", at: new Date(), lines: [{ qty: 2, name: "Beer", addons: [] }], reason: "Guest left" }, 58).toString("latin1");
    expect(b).toContain("*** CANCEL ***"); expect(b).toContain("STOP PREPARING"); expect(b).toContain("Reason: Guest left");
  });
});

describe("sending to the kitchen", () => {
  let order: string;
  it("makes one ticket per kitchen section with increasing numbers, and marks lines sent", async () => {
    order = await openOrder(t1);
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {})).statusCode).toBe(409);   // nothing to send
    await addItem(order, pasta, { qty: 2, note: "no garlic" }); await addItem(order, beer);
    const r = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201).json();
    expect(r.kots.map((k: { section: string; kotNo: number }) => `${k.section}#${k.kotNo}`).sort()).toEqual(["Bar#2", "Kitchen#1"]);
    expect(r.order.lines.every((l: { status: string; kotNo: number }) => l.status === "sent" && l.kotNo > 0)).toBe(true);
    expect(r.warnings).toHaveLength(2);                                  // no printers set up yet: tickets are on screen only
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {})).statusCode).toBe(409);   // already sent
  });
  it("only new items go on the next ticket", async () => {
    await addItem(order, pasta);
    const r = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201).json();
    expect(r.kots).toHaveLength(1);
    expect(r.kots[0].kotNo).toBe(3);
  });
  it("a retried send (same key) makes no second ticket", async () => {
    await addItem(order, beer);
    const hdr = { "idempotency-key": "kot-retry-0001" };
    const a = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}, hdr), 201).json();
    const b = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}, hdr), 201).json();
    expect(b.kots[0].id).toBe(a.kots[0].id);
    const n = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM kots WHERE order_id=$1", [order]));
    expect(n.rows[0].n).toBe(4);
  });
  it("sent items are locked against casual edits", async () => {
    const o = (await call("GET", HOST_A, `/api/v1/orders/${order}`, tokA)).json();
    const line = o.lines.find((l: { status: string }) => l.status === "sent");
    expect((await call("DELETE", HOST_A, `/api/v1/orders/${order}/items/${line.id}`, tokA)).statusCode).toBe(409);
  });
});

describe("voids need a manager", () => {
  let order: string, lineA: string, lineB: string;
  beforeAll(async () => {
    order = await openOrder(t2); await addItem(order, pasta); await addItem(order, beer);
    ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201);
    const o = (await call("GET", HOST_A, `/api/v1/orders/${order}`, tokA)).json();
    [lineA, lineB] = o.lines.map((l: { id: string }) => l.id);
  });
  const approval = async (pin = "4821") => call("POST", HOST_A, "/api/v1/approvals", tokW, { approverId: managerId, pin, action: "order.void" });

  it("a waiter cannot void a sent item without approval", async () => {
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/items/${lineA}/void`, tokW, { reason: "Guest changed mind" })).statusCode).toBe(403);
    expect((await approval("0000")).statusCode).toBe(403);
  });
  it("with a manager's PIN approval the void works once, and the kitchen gets a CANCEL ticket", async () => {
    const id = (await approval()).json().approvalId;
    const o = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/items/${lineA}/void`, tokW, { reason: "Guest changed mind", approvalId: id })).json();
    const l = o.lines.find((x: { id: string }) => x.id === lineA);
    expect(l).toMatchObject({ status: "cancelled", voidReason: "Guest changed mind" });
    expect(o.subtotalPaise).toBe(40000);
    const kot = await withTenant(A.id, (q) => q.query("SELECT kind, section, lines FROM kots WHERE order_id=$1 AND kind='void'", [order]));
    expect(kot.rows[0]).toMatchObject({ kind: "void", section: "Kitchen" });
    expect(kot.rows[0].lines[0]).toMatchObject({ name: "Pasta Alfredo", qty: 1 });
    const stamped = await withTenant(A.id, (q) => q.query("SELECT approved_by, voided_by FROM order_items WHERE id=$1", [lineA]));
    expect(stamped.rows[0].approved_by).toBe(managerId);
    // the same approval cannot be reused for another void
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/items/${lineB}/void`, tokW, { reason: "Another one", approvalId: id })).statusCode).toBe(403);
  });
  it("a manager can void directly; pending and already-cancelled lines are refused", async () => {
    ok(await call("POST", HOST_A, `/api/v1/orders/${order}/items/${lineB}/void`, tokM, { reason: "Out of beer" }));
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/items/${lineB}/void`, tokM, { reason: "Again please" })).statusCode).toBe(409);
    await addItem(order, pasta);
    const o = (await call("GET", HOST_A, `/api/v1/orders/${order}`, tokA)).json();
    const pending = o.lines.find((l: { status: string }) => l.status === "pending");
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/items/${pending.id}/void`, tokM, { reason: "Not sent yet" })).statusCode).toBe(409);
  });
  it("voids are audited with who approved", async () => {
    const log = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='order.line_voided' ORDER BY id"));
    expect(log.rows.length).toBe(2);
    expect(log.rows[0].details.approvedBy).toBe(managerId);
    expect(log.rows[1].details.approvedBy).toBeNull();
  });
  it("cancelling an order with sent items: waiter refused, manager voids everything and frees the table", async () => {
    ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201);          // the pending pasta goes to the kitchen
    expect((await call("POST", HOST_A, `/api/v1/orders/${order}/cancel`, tokW, { reason: "Walked out" })).statusCode).toBe(403);
    ok(await call("POST", HOST_A, `/api/v1/orders/${order}/cancel`, tokM, { reason: "Walked out" }));
    expect((await call("GET", HOST_A, `/api/v1/orders/${order}`, tokA)).json().status).toBe("cancelled");
    expect(await openOrder(t2)).toBeTruthy();
  });
});

describe("kitchen screen", () => {
  let kotId: string;
  it("lists active tickets; the kitchen moves them forward in order only", async () => {
    const order = await openOrder(t3); await addItem(order, pasta);
    const r = ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201).json();
    kotId = r.kots[0].id;
    const list = ok(await call("GET", HOST_A, `/api/v1/kitchen?outletId=${outletA}&section=Kitchen`, tokK)).json();
    const t = list.find((x: { id: string }) => x.id === kotId);
    expect(t).toMatchObject({ status: "new", where: "Table T3", kind: "order" });
    expect(t.lines[0]).toMatchObject({ name: "Pasta Alfredo", qty: 1 });
    expect((await call("PATCH", HOST_A, `/api/v1/kots/${kotId}/status`, tokK, { status: "ready" })).statusCode).toBe(409);   // cannot skip
    ok(await call("PATCH", HOST_A, `/api/v1/kots/${kotId}/status`, tokK, { status: "preparing" }));
    ok(await call("PATCH", HOST_A, `/api/v1/kots/${kotId}/status`, tokK, { status: "ready" }));
  });
  it("a waiter can mark served but cannot cook; served tickets leave the screen", async () => {
    expect((await call("PATCH", HOST_A, `/api/v1/kots/${kotId}/status`, tokW, { status: "preparing" })).statusCode).toBe(403);
    ok(await call("PATCH", HOST_A, `/api/v1/kots/${kotId}/status`, tokW, { status: "served" }));
    const list = (await call("GET", HOST_A, `/api/v1/kitchen?outletId=${outletA}`, tokK)).json();
    expect(list.find((x: { id: string }) => x.id === kotId)).toBeUndefined();
  });
});

describe("printers and the print agent", () => {
  let printer: Awaited<ReturnType<typeof fakePrinter>>, agentToken: string, kitchenPrinter: string, barPrinter: string;
  let agent: ReturnType<typeof runAgent> | undefined, port: number;

  beforeAll(async () => {
    printer = await fakePrinter();
    kitchenPrinter = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Main kitchen", host: "127.0.0.1", port: printer.port, kitchenSectionId: ksKitchen }), 201).json().id;
    barPrinter = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Bar", host: "127.0.0.1", port: printer.port, paperMm: 58, kitchenSectionId: ksBar }), 201).json().id;
    agentToken = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/agent-tokens`, tokA, { name: "Front desk PC" }), 201).json().token;
    await live.listen({ port: 0, host: "127.0.0.1" }); port = (live.server.address() as AddressInfo).port;
  });
  afterAll(() => { agent?.stop(); printer.close(); });

  it("printer setup needs the settings permission and validates input", async () => {
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokW, { name: "x", host: "1.2.3.4" })).statusCode).toBe(403);
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Bad", host: "bad host!" })).statusCode).toBe(400);
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Bar", host: "1.2.3.4" })).statusCode).toBe(409);
  });

  let queuedOrder: string;
  it("queues jobs when the agent is offline, and says no printer is missing", async () => {
    await call("POST", HOST_A, `/api/v1/orders/${(await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.find((t: { id: string }) => t.id === t3).order.id}/cancel`, tokA, { reason: "reset table" });
    queuedOrder = await openOrder(t3);
    await addItem(queuedOrder, pasta, { qty: 2 }); await addItem(queuedOrder, beer);
    const r = ok(await call("POST", HOST_A, `/api/v1/orders/${queuedOrder}/kot`, tokA, {}), 201).json();
    expect(r.warnings).toEqual([]);
    const q = await jobs();
    expect(q.filter((j) => j.status === "queued" && !j.title.startsWith("CANCEL")).map((j) => j.printer).sort()).toEqual(["Bar", "Main kitchen"]);
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs`, tokA)).json().agentOnline).toBe(false);
  });

  it("an agent with a wrong token is turned away", async () => {
    const bad = runAgent({ serverUrl: `ws://127.0.0.1:${port}/agent/ws`, hostHeader: HOST_A, token: "hbagent_wrong" });
    await new Promise((r) => setTimeout(r, 400)); bad.stop();
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs`, tokA)).json().agentOnline).toBe(false);
  });

  it("when the agent connects the waiting tickets print on the right printers, with the right content", async () => {
    agent = runAgent({ serverUrl: `ws://127.0.0.1:${port}/agent/ws`, hostHeader: HOST_A, token: agentToken });
    await agent.ready;
    expect(await until(async () => (await jobs()).filter((j) => j.status === "printed").length >= 2)).toBe(true);
    const text = printer.received.map((b) => b.toString("latin1"));
    const kitchen = text.find((t) => t.includes("2 x Pasta Alfredo"))!, bar = text.find((t) => t.includes("Craft Beer"))!;
    expect(kitchen).toContain("2 x Pasta Alfredo"); expect(kitchen).toContain("TABLE T3"); expect(kitchen).not.toContain("Craft Beer");
    expect(bar).toContain("1 x Craft Beer"); expect(bar).not.toContain("Pasta");
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs`, tokA)).json().agentOnline).toBe(true);
  });

  it("a live send prints straight away; a test print works", async () => {
    printer.received.length = 0;
    await addItem(queuedOrder, pasta); ok(await call("POST", HOST_A, `/api/v1/orders/${queuedOrder}/kot`, tokA, {}), 201);
    expect(await until(async () => printer.received.some((b) => b.toString("latin1").includes("Pasta Alfredo")))).toBe(true);
    ok(await call("POST", HOST_A, `/api/v1/printers/${barPrinter}/test`, tokA));
    expect(await until(async () => printer.received.some((b) => b.toString("latin1").includes("TEST PRINT")))).toBe(true);
  });

  it("a printer that is switched off: the job goes back to the queue with the error, and can be reprinted", async () => {
    const dead = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Broken", host: "127.0.0.1", port: 1 }), 201).json().id;
    ok(await call("POST", HOST_A, `/api/v1/printers/${dead}/test`, tokA));
    expect(await until(async () => (await jobs()).some((j) => j.printer === "Broken" && j.last_error !== null))).toBe(true);
    const j = (await jobs()).find((x) => x.printer === "Broken")!;
    expect(j.status).toBe("queued"); expect(j.attempts).toBe(1); expect(j.last_error).toMatch(/Printer/);
    await call("PATCH", HOST_A, `/api/v1/printers/${dead}`, tokA, { active: false });
  });

  it("a job the agent never confirms is retried, and fails for good after 5 tries", async () => {
    const stuck = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Ghost", host: "127.0.0.1", port: printer.port }), 201).json().id;
    const id = await withTenant(A.id, async (q) => (await q.query(
      "INSERT INTO print_jobs (tenant_id, outlet_id, printer_id, kind, title, data, status, attempts, sent_at) VALUES ($1,$2,$3,'test','Ghost job','\\x00','sent',5, now() - interval '5 minutes') RETURNING id",
      [A.id, outletA, stuck])).rows[0].id);
    await sweepPrintJobs();
    expect((await jobs("failed")).some((j) => j.id === id)).toBe(true);
    ok(await call("POST", HOST_A, `/api/v1/print-jobs/${id}/reprint`, tokA, {}));
    expect((await jobs()).some((j) => j.title === "Ghost job (reprint)")).toBe(true);
  });

  it("a revoked token stops working at the next connection", async () => {
    const list = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/agent-tokens`, tokA)).json();
    ok(await call("DELETE", HOST_A, `/api/v1/agent-tokens/${list[0].id}`, tokA));
    agent?.stop(); agent = undefined;
    const again = runAgent({ serverUrl: `ws://127.0.0.1:${port}/agent/ws`, hostHeader: HOST_A, token: agentToken });
    await new Promise((r) => setTimeout(r, 500)); again.stop();
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs`, tokA)).json().agentOnline).toBe(false);
    void kitchenPrinter;
  });
});

describe("hotel isolation", () => {
  it("hotel B cannot see or act on hotel A's kitchen, printers, jobs or tokens", async () => {
    const jid = (await jobs())[0]!.id;
    expect((await call("GET", HOST_B, `/api/v1/kitchen?outletId=${outletA}`, tokB)).json()).toEqual([]);
    expect((await call("GET", HOST_B, `/api/v1/outlets/${outletA}/printers`, tokB)).json().printers).toEqual([]);
    expect((await call("GET", HOST_B, `/api/v1/outlets/${outletA}/print-jobs`, tokB)).json().jobs).toEqual([]);
    expect((await call("POST", HOST_B, `/api/v1/print-jobs/${jid}/reprint`, tokB, {})).statusCode).toBe(404);
    const kot = await withTenant(A.id, (q) => q.query("SELECT id FROM kots LIMIT 1"));
    expect((await call("PATCH", HOST_B, `/api/v1/kots/${kot.rows[0].id}/status`, tokB, { status: "preparing" })).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/outlets/${outletA}/printers`, tokB, { name: "Spy", host: "10.0.0.1" })).statusCode).toBe(400);
    const tk = ok(await call("POST", HOST_B, `/api/v1/outlets/${outletB}/agent-tokens`, tokB, { name: "B agent" }), 201).json().token;
    const port = (live.server.address() as AddressInfo).port;
    const wrongHotel = runAgent({ serverUrl: `ws://127.0.0.1:${port}/agent/ws`, hostHeader: HOST_A, token: tk });   // B's token on A's address
    await new Promise((r) => setTimeout(r, 400)); wrongHotel.stop();
    expect((await call("GET", HOST_A, `/api/v1/outlets/${outletA}/print-jobs`, tokA)).json().agentOnline).toBe(false);
  });
  it("kitchen events reach only the hotel that caused them", async () => {
    await app.ready();
    const wsA = await app.injectWS("/ws", { headers: { host: HOST_A } });
    const next = (ws: typeof wsA, ms = 600) => new Promise<string | null>((res) => { const t = setTimeout(() => res(null), ms); ws.on("message", function h(d: Buffer) { const m = d.toString(); if (m.includes("kitchen.changed")) { clearTimeout(t); ws.off("message", h); res(m); } }); });
    const ready = new Promise<void>((r) => wsA.once("message", () => r())); wsA.send(JSON.stringify({ type: "auth", token: tokA })); await ready;
    const got = next(wsA);
    const f = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.find((t: { id: string }) => t.id === t1);
    const order = f.order ? f.order.id : await openOrder(t1);
    await addItem(order, beer); ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tokA, {}), 201);
    expect(JSON.parse((await got)!)).toMatchObject({ type: "kitchen.changed", outletId: outletA });
    wsA.terminate();
  });
});
