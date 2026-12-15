import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant, getOwnerPool } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { financialYear } from "../src/gst.js";

const app = buildServer();
let A: { id: string }, B: { id: string };
let tokA: string, tokB: string, tokC: string, tokM: string, tokW: string;       // owner A, owner B, cashier, manager, waiter
let outletA: string, outletB: string, managerId: string;
let tables: string[], paneer: string, coffee: string, tricky: string;
let FY: string;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", host: string, url: string, token: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...authed(host, token), ...extra }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const setting = async (key: string, value: unknown) => ok(await call("PUT", HOST_A, `/api/v1/settings/${key}`, tokA, { value }));

let tableIdx = 0;
async function sentOrder(items: [string, number?][], tok = tokA, table?: string) {
  const t = table ?? tables[tableIdx++]!;
  const order = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.find((x: { id: string }) => x.id === t).order?.id
    ?? ok(await call("POST", HOST_A, "/api/v1/orders", tok, { outletId: outletA, type: "dine_in", tableId: t, pax: 2 }), 201).json().id;
  for (const [item, qty] of items) ok(await call("POST", HOST_A, `/api/v1/orders/${order}/items`, tok, { itemId: item, qty: qty ?? 1 }), 201);
  ok(await call("POST", HOST_A, `/api/v1/orders/${order}/kot`, tok, {}), 201);
  return order as string;
}
const issue = (order: string, body: object = {}, tok = tokC, extra: Record<string, string> = {}) => call("POST", HOST_A, `/api/v1/orders/${order}/bills`, tok, body, extra);

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
  FY = financialYear((await getOwnerPool().query("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text d")).rows[0].d);
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outletA = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  outletB = (await call("GET", HOST_B, "/api/v1/outlets", tokB)).json()[0].id;
  for (const [email, role, pw] of [["c@grand.test", "cashier", "cashier-pass-1"], ["m@grand.test", "manager", "manager-pass-1"], ["w@grand.test", "waiter", "waiter-pass-1"]])
    ok(await call("POST", HOST_A, "/api/v1/users", tokA, { email, fullName: role, role, password: pw }), 201);
  tokC = (await loginAs(app, HOST_A, "c@grand.test", "cashier-pass-1")).accessToken;
  tokM = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken;
  tokW = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
  ok(await call("POST", HOST_A, "/api/v1/me/pin", tokM, { pin: "4821" }));
  managerId = (await call("GET", HOST_A, "/api/v1/approvers", tokC)).json().find((u: { role: string }) => u.role === "manager").id;
  ok(await call("PUT", HOST_A, "/api/v1/business", tokA, { name: "Grand Hotel", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234", address: "1 MG Road, Pune" }));
  await setting("billing.service_charge_percent", 10); await setting("billing.service_charge_default_on", true);

  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 100 }), 201);
  tables = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.map((t: { id: string }) => t.id);
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "All" }), 201).json().id;
  const ks = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json()[0].id;
  const mk = async (name: string, price: number, taxCode: string) => ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name, foodType: "veg", taxCode, kitchenSectionId: ks, pricePaise: price }), 201).json().id as string;
  paneer = await mk("Paneer Tikka", 28000, "FOOD_5"); coffee = await mk("Cold Coffee", 12000, "FOOD_18"); tricky = await mk("<img src=x onerror=alert(1)>", 10000, "FOOD_5");
});
afterAll(closePools);

describe("bill amounts", () => {
  it("a bill needs the hotel's GSTIN; hotel B has none so cannot bill", async () => {
    const cat = ok(await call("POST", HOST_B, "/api/v1/categories", tokB, { name: "X" }), 201).json().id;
    const it = ok(await call("POST", HOST_B, "/api/v1/items", tokB, { categoryId: cat, name: "Tea", foodType: "veg", taxCode: "FOOD_5", pricePaise: 1000 }), 201).json().id;
    const sec = ok(await call("POST", HOST_B, `/api/v1/outlets/${outletB}/sections`, tokB, { name: "S" }), 201).json().id;
    ok(await call("POST", HOST_B, `/api/v1/outlets/${outletB}/tables`, tokB, { sectionId: sec, number: "1" }), 201);
    const tb = (await call("GET", HOST_B, `/api/v1/outlets/${outletB}/floor`, tokB)).json().sections[0].tables[0].id;
    const o = ok(await call("POST", HOST_B, "/api/v1/orders", tokB, { outletId: outletB, type: "dine_in", tableId: tb, pax: 1 }), 201).json().id;
    ok(await call("POST", HOST_B, `/api/v1/orders/${o}/items`, tokB, { itemId: it }), 201); ok(await call("POST", HOST_B, `/api/v1/orders/${o}/kot`, tokB, {}), 201);
    const r = await call("POST", HOST_B, `/api/v1/orders/${o}/bills`, tokB, {});
    expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/GSTIN/);
  });

  it("unsent items block billing; only sent items are billed", async () => {
    const o = await sentOrder([[paneer]]);
    ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: coffee }), 201);
    const r = await issue(o); expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/Send the new items/);
    const lines = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().lines;
    const pending = lines.find((l: { status: string }) => l.status === "pending");
    ok(await call("DELETE", HOST_A, `/api/v1/orders/${o}/items/${pending.id}`, tokA));
    expect((await issue(o)).statusCode).toBe(201);
  });

  it("two tax rates with 10% service charge: exact amounts, preview equals the issued bill", async () => {
    const o = await sentOrder([[paneer], [coffee]]);
    const prev = ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills/preview`, tokC, {})).json();
    const b = ok(await issue(o), 201).json();
    expect(b).toMatchObject({ subtotalPaise: 40000, serviceChargePaise: 4000, taxablePaise: 44000, cgstPaise: 1958, sgstPaise: 1958, roundOffPaise: -16, totalPaise: 47900, status: "issued" });
    expect(b.taxes).toEqual([{ ratePercent: 5, taxablePaise: 30800, cgstPaise: 770, sgstPaise: 770 }, { ratePercent: 18, taxablePaise: 13200, cgstPaise: 1188, sgstPaise: 1188 }]);
    expect(prev).toMatchObject({ totalPaise: 47900, cgstPaise: 1958 });
    expect(b.seller).toMatchObject({ name: "Grand Hotel", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234" });
    expect(b.where).toMatch(/^Table T/);
  });

  it("the guest can ask for the service charge to be removed", async () => {
    const o = await sentOrder([[paneer]]);
    const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    expect(b).toMatchObject({ serviceChargePaise: 0, taxablePaise: 28000, cgstPaise: 700, sgstPaise: 700, totalPaise: 29400 });
  });

  it("tax-inclusive menu prices: the guest pays the menu price", async () => {
    await setting("billing.price_includes_tax", true);
    const o = await sentOrder([[paneer]]);
    const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    expect(b).toMatchObject({ totalPaise: 28000, taxablePaise: 26667, cgstPaise: 667, sgstPaise: 666, priceIncludesTax: true });
    await setting("billing.price_includes_tax", false);
  });

  it("composition scheme prints a Bill of Supply with no tax", async () => {
    await setting("billing.composition_scheme", true);
    const o = await sentOrder([[paneer]]);
    const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    expect(b).toMatchObject({ composition: true, cgstPaise: 0, sgstPaise: 0, totalPaise: 28000 });
    await setting("billing.composition_scheme", false);
  });

  it("uses the rate in force today: a future rate is ignored, a past change applies", async () => {
    const tomorrow = (await getOwnerPool().query("SELECT (current_date + 1)::text d")).rows[0].d;
    await getOwnerPool().query("INSERT INTO gst_rates (code, rate_percent, effective_from) VALUES ('FOOD_5', 6, $1)", [tomorrow]);
    const o1 = await sentOrder([[paneer]]);
    expect(ok(await issue(o1, { serviceCharge: false }), 201).json().taxes[0].ratePercent).toBe(5);
    await getOwnerPool().query("DELETE FROM gst_rates WHERE effective_from > current_date");
    await getOwnerPool().query("INSERT INTO gst_rates (code, rate_percent, effective_from) VALUES ('FOOD_18', 20, '2026-01-01')");
    const o2 = await sentOrder([[coffee]]);
    expect(ok(await issue(o2, { serviceCharge: false }), 201).json().taxes[0].ratePercent).toBe(20);
    await getOwnerPool().query("DELETE FROM gst_rates WHERE code='FOOD_18' AND rate_percent=20");
  });

  it("takeaway and delivery get packaging and delivery charges once, from settings", async () => {
    await setting("billing.packaging_charge_paise", 2000); await setting("billing.delivery_charge_paise", 3000);
    const mk = async (type: string, extra: object) => {
      const o = ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type, ...extra }), 201).json().id;
      ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: paneer }), 201); ok(await call("POST", HOST_A, `/api/v1/orders/${o}/kot`, tokA, {}), 201); return o as string;
    };
    const tk = ok(await issue(await mk("takeaway", {}), { serviceCharge: false }), 201).json();
    expect(tk).toMatchObject({ packagingPaise: 2000, deliveryPaise: 0, taxablePaise: 30000 });
    const dl = ok(await issue(await mk("delivery", { customerPhone: "+919800000000", deliveryAddress: "12 MG Road" }), { serviceCharge: false }), 201).json();
    expect(dl).toMatchObject({ packagingPaise: 2000, deliveryPaise: 3000, taxablePaise: 33000 });
    const dine = ok(await issue(await sentOrder([[paneer]]), { serviceCharge: false }), 201).json();
    expect(dine).toMatchObject({ packagingPaise: 0, deliveryPaise: 0 });
    await setting("billing.packaging_charge_paise", 0); await setting("billing.delivery_charge_paise", 0);
  });
});

describe("invoice numbers", () => {
  it("are sequential per hotel per financial year, with the prefix from settings", async () => {
    const first = (await withTenant(A.id, (q) => q.query("SELECT invoice_no FROM bills ORDER BY issued_at, invoice_no"))).rows.map((r) => r.invoice_no as string);
    expect(first[0]).toBe(`INV/${FY}/000001`);
    first.forEach((n, i) => expect(n).toBe(`INV/${FY}/${String(i + 1).padStart(6, "0")}`));
    expect(first.every((n) => n.length <= 16)).toBe(true);        // GST rule: at most 16 characters
  });

  it("stay unique and gap-free when several cashiers bill at the same instant", async () => {
    const orders = await Promise.all([1, 2, 3, 4, 5, 6].map(() => sentOrder([[paneer]])));
    const before = (await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM bills"))).rows[0].n;
    const rs = await Promise.all(orders.map((o) => issue(o, { serviceCharge: false })));
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    const nums = rs.map((r) => Number(r.json().invoiceNo.split("/")[2])).sort((a, b) => a - b);
    expect(nums).toEqual(Array.from({ length: 6 }, (_, i) => before + 1 + i));
  });

  it("a retried request returns the same bill and uses no new number", async () => {
    const o = await sentOrder([[paneer]]);
    const hdr = { "idempotency-key": "bill-retry-0001" };
    const a = ok(await issue(o, {}, tokC, hdr), 201).json(), b = ok(await issue(o, {}, tokC, hdr), 201).json();
    expect(b.id).toBe(a.id);
    expect((await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM bills WHERE order_id=$1", [o]))).rows[0].n).toBe(1);
  });

  it("each hotel has its own series", async () => {
    const r = await withTenant(B.id, (q) => q.query("SELECT count(*)::int n FROM bills"));
    expect(r.rows[0].n).toBe(0);
  });

  it("the prefix is validated", async () => {
    expect((await call("PUT", HOST_A, "/api/v1/settings/billing.invoice_prefix", tokA, { value: "TOOLONG" })).statusCode).toBe(400);
    expect((await call("PUT", HOST_A, "/api/v1/settings/billing.invoice_prefix", tokA, { value: "gh" })).statusCode).toBe(400);
  });
});

describe("discounts", () => {
  it("a cashier cannot give a discount alone; a manager's PIN approval allows it once", async () => {
    const o = await sentOrder([[paneer]]);
    const body = { serviceCharge: false, discount: { kind: "percent", value: 10, reason: "Regular customer" } };
    const r = await issue(o, body); expect(r.statusCode).toBe(403);
    const ap = ok(await call("POST", HOST_A, "/api/v1/approvals", tokC, { approverId: managerId, pin: "4821", action: "bill.discount" })).json().approvalId;
    const b = ok(await issue(o, { ...body, discount: { ...body.discount, approvalId: ap } }), 201).json();
    expect(b).toMatchObject({ subtotalPaise: 28000, discountPaise: 2800, taxablePaise: 25200, cgstPaise: 630, roundOffPaise: 40, totalPaise: 26500, discountReason: "Regular customer" });
    const row = await withTenant(A.id, (q) => q.query("SELECT discount_approved_by FROM bills WHERE id=$1", [b.id]));
    expect(row.rows[0].discount_approved_by).toBe(managerId);
    const o2 = await sentOrder([[paneer]]);
    expect((await issue(o2, { ...body, discount: { ...body.discount, approvalId: ap } })).statusCode).toBe(403);   // used already
  });
  it("a manager can discount directly; the discount cannot exceed the bill or lack a reason", async () => {
    const o = await sentOrder([[paneer]]);
    expect((await issue(o, { discount: { kind: "flat", value: 99999, reason: "Too much" } }, tokM)).statusCode).toBe(400);
    expect((await issue(o, { discount: { kind: "flat", value: 1000, reason: "x" } }, tokM)).statusCode).toBe(400);
    const b = ok(await issue(o, { serviceCharge: false, discount: { kind: "flat", value: 3000, reason: "Staff meal" } }, tokM), 201).json();
    expect(b).toMatchObject({ discountPaise: 3000, taxablePaise: 25000 });
    const log = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='bill.issued' AND entity_id=$1", [b.id]));
    expect(log.rows[0].details).toMatchObject({ discountPaise: 3000, approvedBy: null });
  });
  it("a waiter cannot bill at all", async () => {
    const o = await sentOrder([[paneer]]);
    expect((await issue(o, {}, tokW)).statusCode).toBe(403);
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/bills/preview`, tokW, {})).statusCode).toBe(403);
  });
});

describe("split bills and billed orders", () => {
  it("bill selected items now and the rest later; the table is held until everything is billed", async () => {
    const o = await sentOrder([[paneer, 2], [coffee]]);
    const lines = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().lines;
    const pLine = lines.find((l: { name: string }) => l.name === "Paneer Tikka").id, cLine = lines.find((l: { name: string }) => l.name === "Cold Coffee").id;
    const b1 = ok(await issue(o, { lineIds: [pLine], serviceCharge: false }), 201).json();
    expect(b1).toMatchObject({ subtotalPaise: 56000, orderBilled: false });
    expect((await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().status).toBe("open");
    expect((await issue(o, { lineIds: [pLine] })).statusCode).toBe(400);                         // already billed
    const b2 = ok(await issue(o, { serviceCharge: false }), 201).json();                          // the rest
    expect(b2).toMatchObject({ subtotalPaise: 12000, orderBilled: true });
    expect((await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().status).toBe("billed");
    expect((await call("GET", HOST_A, `/api/v1/orders/${o}/bills`, tokA)).json()).toHaveLength(2);
  });

  it("a billed order cannot take new items, be cancelled, merged or voided, and still holds its table", async () => {
    const o = await sentOrder([[paneer]]);
    const line = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().lines[0].id;
    const table = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().tableId;
    // before billing: a bill on part of the order blocks void/cancel/merge of what is on that bill
    ok(await issue(o, { serviceCharge: false }), 201);
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: coffee }))).toMatchObject({ statusCode: 409 });
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/cancel`, tokM, { reason: "Changed mind" })).statusCode).toBe(409);
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/items/${line}/void`, tokM, { reason: "Changed mind" })).statusCode).toBe(409);
    expect((await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outletA, type: "dine_in", tableId: table, pax: 1 })).statusCode).toBe(409);
    const t = (await call("GET", HOST_A, `/api/v1/outlets/${outletA}/floor`, tokA)).json().sections[0].tables.find((x: { id: string }) => x.id === table);
    expect(t.status).toBe("billed");
  });

  it("an order with a bill on part of it cannot be cancelled or merged", async () => {
    const o = await sentOrder([[paneer], [coffee]]);
    const lines = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().lines;
    ok(await issue(o, { lineIds: [lines[0].id], serviceCharge: false }), 201);
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/cancel`, tokM, { reason: "Changed mind" })).statusCode).toBe(409);
    const other = await sentOrder([[coffee]]);
    expect((await call("POST", HOST_A, `/api/v1/orders/${o}/merge`, tokA, { fromOrderId: other })).statusCode).toBe(409);
  });
});

describe("cancelling a bill", () => {
  let order: string, billId: string, invoiceNo: string;
  beforeAll(async () => { order = await sentOrder([[paneer]]); const b = ok(await issue(order, { serviceCharge: false }), 201).json(); billId = b.id; invoiceNo = b.invoiceNo; });

  it("needs a manager; a cashier is refused", async () => {
    expect((await call("POST", HOST_A, `/api/v1/bills/${billId}/cancel`, tokC, { reason: "Wrong item" })).statusCode).toBe(403);
    expect((await call("POST", HOST_A, `/api/v1/bills/${billId}/cancel`, tokW, { reason: "Wrong item" })).statusCode).toBe(403);
  });
  it("keeps the number as cancelled, reopens the order, and the items can be billed again under a new number", async () => {
    ok(await call("POST", HOST_A, `/api/v1/bills/${billId}/cancel`, tokM, { reason: "Wrong item" }));
    const v = (await call("GET", HOST_A, `/api/v1/bills/${billId}`, tokA)).json();
    expect(v).toMatchObject({ invoiceNo, status: "cancelled" });
    expect((await call("GET", HOST_A, `/api/v1/orders/${order}`, tokA)).json().status).toBe("open");
    expect((await call("POST", HOST_A, `/api/v1/bills/${billId}/cancel`, tokM, { reason: "Again please" })).statusCode).toBe(409);
    const again = ok(await issue(order, { serviceCharge: false }), 201).json();
    expect(again.invoiceNo).not.toBe(invoiceNo);
    const n = (s: string) => Number(s.split("/")[2]);
    expect(n(again.invoiceNo)).toBeGreaterThan(n(invoiceNo));
  });
  it("is audited", async () => {
    const log = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='bill.cancelled' AND entity_id=$1", [billId]));
    expect(log.rows[0].details.reason).toBe("Wrong item");
  });
});

describe("a bill cannot be altered after it is issued", () => {
  it("the app cannot change amounts or delete anything; it can only change status and print count", async () => {
    const o = await sentOrder([[paneer]]); const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    const t = (sql: string, params: unknown[] = []) => withTenant(A.id, (q) => q.query(sql, params));
    await expect(t("UPDATE bills SET total_paise=1 WHERE id=$1", [b.id])).rejects.toThrow(/permission denied/);
    await expect(t("UPDATE bills SET invoice_no='X' WHERE id=$1", [b.id])).rejects.toThrow(/permission denied/);
    await expect(t("DELETE FROM bills WHERE id=$1", [b.id])).rejects.toThrow(/permission denied/);
    await expect(t("UPDATE bill_lines SET gross_paise=1")).rejects.toThrow(/permission denied/);
    await expect(t("DELETE FROM bill_taxes")).rejects.toThrow(/permission denied/);
    await expect(t("UPDATE invoice_counters SET last=last")).resolves.toBeTruthy();   // the counter must stay writable, or no numbers could be issued
    expect((await t("UPDATE bills SET print_count=print_count WHERE id=$1", [b.id])).rowCount).toBe(1);
  });
  it("later menu or settings changes never change an issued bill", async () => {
    const o = await sentOrder([[paneer]]); const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    ok(await call("PATCH", HOST_A, `/api/v1/items/${paneer}`, tokA, { name: "Renamed", pricePaise: 99900, taxCode: "FOOD_18" }));
    const v = (await call("GET", HOST_A, `/api/v1/bills/${b.id}`, tokA)).json();
    expect(v.lines[0]).toMatchObject({ name: "Paneer Tikka", unitPricePaise: 28000, ratePercent: 5 });
    expect(v.totalPaise).toBe(b.totalPaise);
    ok(await call("PATCH", HOST_A, `/api/v1/items/${paneer}`, tokA, { name: "Paneer Tikka", pricePaise: 28000, taxCode: "FOOD_5" }));
  });
});

describe("customer details", () => {
  it("accepts a valid customer GSTIN for a business invoice and rejects a malformed one", async () => {
    const o = await sentOrder([[paneer]]);
    expect((await issue(o, { customer: { gstin: "BADGSTIN" } })).statusCode).toBe(400);
    const b = ok(await issue(o, { customer: { name: "Acme Pvt Ltd", gstin: "29AAACA1234A1Z5" } }), 201).json();
    expect(b.customer).toEqual({ name: "Acme Pvt Ltd", gstin: "29AAACA1234A1Z5" });
  });
});

describe("printing the bill", () => {
  it("the A4 page escapes item names and locks down the page", async () => {
    const o = await sentOrder([[tricky]]); const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    const res = await call("GET", HOST_A, `/api/v1/bills/${b.id}/html`, tokA);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("TAX INVOICE"); expect(res.body).toContain(b.invoiceNo); expect(res.body).toContain("FSSAI: 12345678901234"); expect(res.body).toContain("GSTIN: 27AAPFU0939F1ZV");
    expect(res.body).not.toContain("<img src=x"); expect(res.body).toContain("&lt;img src=x");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
  });
  it("thermal print needs a printer; the first copy is the original and later copies say DUPLICATE", async () => {
    const o = await sentOrder([[paneer]]); const b = ok(await issue(o, { serviceCharge: false }), 201).json();
    expect((await call("POST", HOST_A, `/api/v1/bills/${b.id}/print`, tokC, {})).statusCode).toBe(409);
    ok(await call("POST", HOST_A, `/api/v1/outlets/${outletA}/printers`, tokA, { name: "Counter", host: "127.0.0.1", port: 9100 }), 201);
    ok(await call("POST", HOST_A, `/api/v1/bills/${b.id}/print`, tokC, {})); ok(await call("POST", HOST_A, `/api/v1/bills/${b.id}/print`, tokC, {}));
    const jobs = (await withTenant(A.id, (q) => q.query("SELECT title, data FROM print_jobs WHERE kind='bill' AND ref_id=$1 ORDER BY created_at", [b.id]))).rows;
    expect(jobs).toHaveLength(2);
    const [first, second] = jobs.map((j) => Buffer.from(j.data).toString("latin1"));
    expect(first).toContain("TAX INVOICE"); expect(first).toContain(b.invoiceNo); expect(first).toContain("TOTAL"); expect(first).not.toContain("DUPLICATE");
    expect(second).toContain("DUPLICATE COPY 1");
  });
});

describe("hotel isolation for bills", () => {
  it("hotel B cannot read, print or cancel hotel A's bills, and bills do not leak into B's lists", async () => {
    const id = (await withTenant(A.id, (q) => q.query("SELECT id, order_id FROM bills WHERE status='issued' LIMIT 1"))).rows[0];
    expect((await call("GET", HOST_B, `/api/v1/bills/${id.id}`, tokB)).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/bills/${id.id}/html`, tokB)).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/bills/${id.id}/print`, tokB, {})).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/bills/${id.id}/cancel`, tokB, { reason: "sabotage" })).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/orders/${id.order_id}/bills`, tokB, {})).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/outlets/${outletA}/bills`, tokB)).json()).toEqual([]);
  });
});
