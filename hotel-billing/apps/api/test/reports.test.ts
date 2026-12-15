import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant, getOwnerPool } from "../src/db.js";
import { buildServer } from "../src/server.js";

const app = buildServer();
let A: { id: string };
let tokA: string, tokB: string, tokC: string, tokM: string, tokW: string;
let outlet: string, managerId: string, paneer: string, coffee: string, hi = 0, hallTables: string[];
let yesterday: string, today: string;

const call = (method: "GET" | "POST" | "PUT" | "PATCH", host: string, url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, headers: authed(host, token), ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const get = async (path: string, tok = tokM, host = HOST_A) => (await call("GET", host, path, tok)).json();
const Q = () => `from=${yesterday}&to=${today}`;

async function order(items: [string, number][], captain = tokW, table = hallTables[hi++]!) {
  const o = ok(await call("POST", HOST_A, "/api/v1/orders", captain, { outletId: outlet, type: "dine_in", tableId: table, pax: 2 }), 201).json().id as string;
  for (const [it, qty] of items) ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, captain, { itemId: it, qty }), 201);
  ok(await call("POST", HOST_A, `/api/v1/orders/${o}/kot`, captain, {}), 201);
  return o;
}
const bill = async (o: string, body: object = {}, tok = tokC) => ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills`, tok, { serviceCharge: false, ...body }), 201).json();
const pay = async (b: string, body: object) => ok(await call("POST", HOST_A, `/api/v1/bills/${b}/payments`, tokC, body), 201).json();

beforeAll(async () => {
  await setupDb();
  ({ a: A } = await twoTenants());
  const d = (await getOwnerPool().query("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text t, ((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::text y")).rows[0];
  today = d.t; yesterday = d.y;
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outlet = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  for (const [email, role, pw] of [["c@grand.test", "cashier", "cashier-pass-1"], ["m@grand.test", "manager", "manager-pass-1"], ["w@grand.test", "waiter", "waiter-pass-1"]])
    ok(await call("POST", HOST_A, "/api/v1/users", tokA, { email, fullName: role, role, password: pw }), 201);
  tokC = (await loginAs(app, HOST_A, "c@grand.test", "cashier-pass-1")).accessToken; tokM = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken; tokW = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
  managerId = (await call("GET", HOST_A, "/api/v1/approvers", tokC)).json().find((u: { role: string }) => u.role === "manager").id;
  ok(await call("PUT", HOST_A, "/api/v1/business", tokA, { name: "Grand Hotel", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234", address: "1 MG Road, Pune" }));
  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 40 }), 201);
  hallTables = (await call("GET", HOST_A, `/api/v1/outlets/${outlet}/floor`, tokA)).json().sections[0].tables.map((t: { id: string }) => t.id);
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "Mains" }), 201).json().id;
  const ks = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json()[0].id;
  const mk = async (name: string, price: number, taxCode: string) => ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name, foodType: "veg", taxCode, kitchenSectionId: ks, pricePaise: price }), 201).json().id as string;
  paneer = await mk("Paneer Tikka", 28000, "FOOD_5"); coffee = await mk("Cold Coffee", 12000, "FOOD_18");
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/open`, tokC, { openingFloatPaise: 100000 }), 201);

  // B1 yesterday: 2 x paneer, cash.   B2 today: paneer + coffee, card.   B3 today: paneer, 10% discount by manager, business customer, UPI.
  // B4 cancelled.   B5 paid then refunded (credit note).   A void by the manager.
  const b1 = await bill(await order([[paneer, 2]])); await pay(b1.id, { mode: "cash" });
  await getOwnerPool().query("UPDATE bills SET issued_at = issued_at - interval '1 day' WHERE id=$1", [b1.id]);
  const b2 = await bill(await order([[paneer, 1], [coffee, 1]])); await pay(b2.id, { mode: "card", reference: "AUTH4455" });
  const b3 = await bill(await order([[paneer, 1]]), { discount: { kind: "percent", value: 10, reason: "Regular guest" }, customer: { name: "Acme Pvt Ltd", gstin: "29AAACA1234A1Z5" } }, tokM); await pay(b3.id, { mode: "upi", reference: "UPI778899" });
  const o4 = await order([[paneer, 1]]); const b4 = await bill(o4); ok(await call("POST", HOST_A, `/api/v1/bills/${b4.id}/cancel`, tokM, { reason: "Wrong table" }));
  ok(await call("POST", HOST_A, `/api/v1/orders/${o4}/cancel`, tokM, { reason: "Wrong table" }));
  const b5 = await bill(await order([[paneer, 1]])); await pay(b5.id, { mode: "cash" });
  ok(await call("POST", HOST_A, `/api/v1/bills/${b5.id}/credit-note`, tokM, { reason: "Cold food" }), 201);
  const ov = await order([[coffee, 1]]); const line = (await call("GET", HOST_A, `/api/v1/orders/${ov}`, tokA)).json().lines[0].id;
  ok(await call("POST", HOST_A, `/api/v1/orders/${ov}/items/${line}/void`, tokM, { reason: "Spilled by waiter" })); ok(await call("POST", HOST_A, `/api/v1/orders/${ov}/cancel`, tokM, { reason: "Spilled" }));
});
afterAll(closePools);

describe("sales reports", () => {
  it("by day: net sales only (cancelled and refunded bills are left out)", async () => {
    const r = await get(`/api/v1/reports/sales?${Q()}&groupBy=day`);
    expect(r.rows).toEqual([
      { day: yesterday, bills: 1, subtotal: 56000, discount: 0, charges: 0, taxable: 56000, tax: 2800, total: 58800 },
      { day: today, bills: 2, subtotal: 68000, discount: 2800, charges: 0, taxable: 65200, tax: 4820, total: 70100 },
    ]);
    expect(r.totals).toEqual({ bills: 3, subtotal: 124000, discount: 2800, charges: 0, taxable: 121200, tax: 7620, total: 128900 });
  });
  it("by item and by category", async () => {
    const items = (await get(`/api/v1/reports/sales?${Q()}&groupBy=item`)).rows;
    expect(items.find((x: { name: string }) => x.name === "Paneer Tikka")).toMatchObject({ qty: 4, gross: 112000, discount: 2800, taxable: 109200, bills: 3 });
    expect(items.find((x: { name: string }) => x.name === "Cold Coffee")).toMatchObject({ qty: 1, gross: 12000, taxable: 12000 });
    expect((await get(`/api/v1/reports/sales?${Q()}&groupBy=category`)).rows).toEqual([expect.objectContaining({ name: "Mains", qty: 5, gross: 124000 })]);
  });
  it("by kitchen section, by captain and by payment mode", async () => {
    expect((await get(`/api/v1/reports/sales?${Q()}&groupBy=section`)).rows[0]).toMatchObject({ name: "Bar", qty: 5 });   // the first kitchen section alphabetically is Bar
    const w = (await get(`/api/v1/reports/sales?${Q()}&groupBy=waiter`)).rows;
    expect(w).toEqual([expect.objectContaining({ name: "waiter", bills: 3, total: 128900 })]);
    const p = (await get(`/api/v1/reports/sales?${Q()}&groupBy=payment`)).rows;
    expect(p).toEqual([{ mode: "card", collected: 43600, refunded: 0, payments: 1, net: 43600 }, { mode: "cash", collected: 58800 + 29400, refunded: 29400, payments: 2, net: 58800 }, { mode: "upi", collected: 26500, refunded: 0, payments: 1, net: 26500 }]);
  });
  it("only the chosen period and outlet", async () => {
    expect((await get(`/api/v1/reports/sales?from=${today}&to=${today}&groupBy=day`)).totals.bills).toBe(2);
    expect((await get(`/api/v1/reports/sales?from=${yesterday}&to=${yesterday}&groupBy=day`)).totals.bills).toBe(1);
    expect((await get(`/api/v1/reports/sales?${Q()}&groupBy=day&outletId=00000000-0000-4000-8000-000000000000`)).rows).toEqual([]);
  });
});

describe("GST reports", () => {
  it("summary by rate: supplies minus credit notes, and the invoice number range with cancellations", async () => {
    const r = await get(`/api/v1/reports/gst?${Q()}`);
    expect(r.rows).toEqual([
      { rate: "5%", taxable: 137200, cgst: 3430, sgst: 3430, cn_taxable: 28000, cn_tax: 1400, net_taxable: 109200, net_cgst: 2730, net_sgst: 2730 },
      { rate: "18%", taxable: 12000, cgst: 1080, sgst: 1080, cn_taxable: 0, cn_tax: 0, net_taxable: 12000, net_cgst: 1080, net_sgst: 1080 },
    ]);
    expect(r.totals.net_taxable).toBe(121200);                                  // equals taxable value in the sales report
    expect(r.documents).toMatchObject({ gstin: "27AAPFU0939F1ZV", sac: "996331", issued: 5, cancelled: 1, businessInvoices: 1 });
    expect(r.documents.firstInvoice < r.documents.lastInvoice).toBe(true);
  });
  it("invoice register lists every number, with cancelled ones marked and left out of the totals", async () => {
    const r = await get(`/api/v1/reports/gst?${Q()}&view=invoices`);
    expect(r.rows).toHaveLength(5);
    expect(r.rows.map((x: { status: string }) => x.status).sort()).toEqual(["cancelled", "credited", "paid", "paid", "paid"]);
    expect(r.rows.find((x: { customer_gstin: string }) => x.customer_gstin)).toMatchObject({ customer_gstin: "29AAACA1234A1Z5", customer_name: "Acme Pvt Ltd", taxable: 25200 });
    expect(r.totals.taxable).toBe(56000 + 40000 + 25200 + 28000);
    const nums = r.rows.map((x: { invoice_no: string }) => Number(x.invoice_no.split("/")[2]));
    expect(nums).toEqual([1, 2, 3, 4, 5]);                                      // no gaps
  });
  it("credit note register", async () => {
    const r = await get(`/api/v1/reports/gst?${Q()}&view=credit-notes`);
    expect(r.rows).toEqual([expect.objectContaining({ note_no: expect.stringMatching(/^CN\//), reason: "Cold food", taxable: 28000, cgst: 700, sgst: 700, total: 29400 })]);
  });
  it("csv download: rupees with two decimals, formula-safe, right headers", async () => {
    const res = await call("GET", HOST_A, `/api/v1/reports/gst?${Q()}&view=invoices&format=csv`, tokM);
    expect(res.headers["content-type"]).toContain("text/csv"); expect(res.headers["content-disposition"]).toContain("gst-invoices");
    const lines = res.body.trim().split("\n");
    expect(lines[0]).toBe("Invoice no,Date,Document,Status,Customer GSTIN,Customer,Taxable value,CGST,SGST,Round off,Invoice value");
    expect(res.body).toContain("56000".replace(/(\d+)(\d{2})$/, "$1.$2"));
    expect(lines.at(-1)!.startsWith("Total,")).toBe(true);
  });
});

describe("exception reports", () => {
  it("discounts show who gave and who approved", async () => {
    const r = await get(`/api/v1/reports/exceptions?${Q()}&type=discounts`);
    expect(r.rows).toEqual([expect.objectContaining({ given_by: "manager", approved_by: "(own authority)", reason: "Regular guest", discount: 2800, percent: "10.0" })]);
  });
  it("voids, cancelled bills", async () => {
    expect((await get(`/api/v1/reports/exceptions?${Q()}&type=voids`)).rows).toEqual([expect.objectContaining({ item: "Cold Coffee", reason: "Spilled by waiter", by: "manager" })]);
    expect((await get(`/api/v1/reports/exceptions?${Q()}&type=cancelled-bills`)).rows).toEqual([expect.objectContaining({ reason: "Wrong table", cancelled_by: "manager" })]);
  });
  it("cash differences from closed days", async () => {
    expect((await get(`/api/v1/reports/exceptions?${Q()}&type=cash-variance`)).rows).toEqual([]);
    // expected cash = float 100000 + cash 58800 + 29400 - refund 29400 = 158800. Count 100 paise short.
    ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/close`, tokM, { countedCashPaise: 158700, note: "Re 1 short" }));
    expect((await get(`/api/v1/reports/exceptions?${Q()}&type=cash-variance`)).rows).toEqual([expect.objectContaining({ expected: 158800, counted: 158700, variance: -100, note: "Re 1 short" })]);
  });
});

describe("access and input", () => {
  it("only roles with reports.view can open reports", async () => {
    for (const tok of [tokC, tokW]) expect((await call("GET", HOST_A, `/api/v1/reports/sales?${Q()}`, tok)).statusCode).toBe(403);
    expect((await call("GET", HOST_A, `/api/v1/reports/sales?${Q()}`, tokA)).statusCode).toBe(200);
  });
  it("rejects bad dates and periods over a year", async () => {
    expect((await call("GET", HOST_A, "/api/v1/reports/sales?from=2026-13-01&to=2026-12-31", tokM)).statusCode).toBe(400);
    expect((await call("GET", HOST_A, "/api/v1/reports/sales?from=12-01-2026&to=2026-12-31", tokM)).statusCode).toBe(400);
    expect((await call("GET", HOST_A, `/api/v1/reports/sales?from=${today}&to=${yesterday}`, tokM)).statusCode).toBe(400);
    expect((await call("GET", HOST_A, `/api/v1/reports/sales?from=2024-01-01&to=2026-12-31`, tokM)).statusCode).toBe(400);
  });
  it("viewing a report is recorded", async () => {
    const n = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM audit_logs WHERE action='report.viewed'"));
    expect(n.rows[0].n).toBeGreaterThan(5);
  });
  it("hotel B sees none of hotel A's figures", async () => {
    expect((await get(`/api/v1/reports/sales?${Q()}&groupBy=day`, tokB, HOST_B)).rows).toEqual([]);
    expect((await get(`/api/v1/reports/gst?${Q()}`, tokB, HOST_B)).rows).toEqual([]);
    expect((await get(`/api/v1/reports/gst?${Q()}&view=invoices`, tokB, HOST_B)).rows).toEqual([]);
    expect((await get(`/api/v1/reports/exceptions?${Q()}&type=voids`, tokB, HOST_B)).rows).toEqual([]);
  });
});
