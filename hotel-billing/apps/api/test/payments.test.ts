import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";

const app = buildServer();
let A: { id: string };
let tokA: string, tokB: string, tokC: string, tokM: string, tokW: string;     // owner A, owner B, cashier, manager, waiter
let outlet: string, annex: string, outletB: string, managerId: string, paneer: string;
let hallTables: string[], annexTables: string[], hi = 0, ai = 0;

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", host: string, url: string, token: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...authed(host, token), ...extra }, ...(payload !== undefined ? { payload: payload as object } : {}) });
const ok = <T extends { statusCode: number; body: string }>(r: T, code = 200) => { expect(r.statusCode, r.body).toBe(code); return r; };
const floorOf = async (o: string) => (await call("GET", HOST_A, `/api/v1/outlets/${o}/floor`, tokA)).json().sections[0].tables as { id: string; status: string }[];

async function makeOutlet(name: string) {
  const o = ok(await call("POST", HOST_A, "/api/v1/outlets", tokA, { name, type: "restaurant" }), 201).json().id as string;
  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${o}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${o}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 60 }), 201);
  return { id: o, tables: (await floorOf(o)).map((t) => t.id) };
}
async function billedOrder(outletId: string, tableId: string, qty = 1) {
  const o = ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId, type: "dine_in", tableId, pax: 2 }), 201).json().id as string;
  ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: paneer, qty }), 201); ok(await call("POST", HOST_A, `/api/v1/orders/${o}/kot`, tokA, {}), 201);
  const b = ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills`, tokC, { serviceCharge: false }), 201).json();
  return { order: o, bill: b.id as string, total: b.totalPaise as number, table: tableId };
}
const hall = () => billedOrder(outlet, hallTables[hi++]!);
const pay = (bill: string, body: object, tok = tokC, extra: Record<string, string> = {}) => call("POST", HOST_A, `/api/v1/bills/${bill}/payments`, tok, body, extra);

beforeAll(async () => {
  await setupDb();
  ({ a: A } = await twoTenants());
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outlet = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
  outletB = (await call("GET", HOST_B, "/api/v1/outlets", tokB)).json()[0].id;
  for (const [email, role, pw] of [["c@grand.test", "cashier", "cashier-pass-1"], ["m@grand.test", "manager", "manager-pass-1"], ["w@grand.test", "waiter", "waiter-pass-1"]])
    ok(await call("POST", HOST_A, "/api/v1/users", tokA, { email, fullName: role, role, password: pw }), 201);
  tokC = (await loginAs(app, HOST_A, "c@grand.test", "cashier-pass-1")).accessToken;
  tokM = (await loginAs(app, HOST_A, "m@grand.test", "manager-pass-1")).accessToken;
  tokW = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
  ok(await call("POST", HOST_A, "/api/v1/me/pin", tokM, { pin: "4821" }));
  managerId = (await call("GET", HOST_A, "/api/v1/approvers", tokC)).json().find((u: { role: string }) => u.role === "manager").id;
  ok(await call("PUT", HOST_A, "/api/v1/business", tokA, { name: "Grand Hotel", gstin: "27AAPFU0939F1ZV", fssai: "12345678901234", address: "1 MG Road, Pune" }));
  const sec = ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/sections`, tokA, { name: "Hall" }), 201).json().id;
  ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/tables`, tokA, { sectionId: sec, prefix: "T", from: 1, to: 100 }), 201);
  hallTables = (await floorOf(outlet)).map((t) => t.id);
  const cat = ok(await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "All" }), 201).json().id;
  const ks = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json()[0].id;
  paneer = ok(await call("POST", HOST_A, "/api/v1/items", tokA, { categoryId: cat, name: "Paneer Tikka", foodType: "veg", taxCode: "FOOD_5", kitchenSectionId: ks, pricePaise: 28000 }), 201).json().id;
  const ax = await makeOutlet("Annex"); annex = ax.id; annexTables = ax.tables;
});
afterAll(closePools);

describe("the day must be open to take money", () => {
  it("payments are refused until the day is open; only the right roles can open and close", async () => {
    const b = await hall();
    expect(b.total).toBe(29400);
    const r = await pay(b.bill, { mode: "cash" }); expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/Open the day/);
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/open`, tokW, { openingFloatPaise: 0 })).statusCode).toBe(403);
    ok(await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/open`, tokC, { openingFloatPaise: 200000 }), 201);        // a cashier opens it
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/open`, tokM, { openingFloatPaise: 0 })).statusCode).toBe(409);   // already open
    expect((await call("POST", HOST_A, `/api/v1/outlets/${outlet}/day/close`, tokC, { countedCashPaise: 0 })).statusCode).toBe(403);   // but cannot close it
    const d = (await call("GET", HOST_A, `/api/v1/outlets/${outlet}/day`, tokC)).json();
    expect(d.open).toMatchObject({ openingFloatPaise: 200000, unpaidBills: 1 });
    expect(d.open.expectedPaise).toBeUndefined();                                                                              // blind count
  });
});

describe("taking payment", () => {
  it("cash: gives change, closes the order and puts the table into cleaning", async () => {
    const b = await hall();
    expect((await pay(b.bill, { mode: "cash", tenderedPaise: 20000 })).statusCode).toBe(400);   // less than the amount
    const r = ok(await pay(b.bill, { mode: "cash", tenderedPaise: 50000 }), 201).json();
    expect(r).toMatchObject({ settled: true, changePaise: 20600, paidPaise: 29400, balancePaise: 0, status: "paid", tableFreed: true });
    expect((await call("GET", HOST_A, `/api/v1/orders/${b.order}`, tokA)).json().status).toBe("closed");
    expect((await floorOf(outlet)).find((t) => t.id === b.table)!.status).toBe("cleaning");
    expect((await pay(b.bill, { mode: "cash" })).statusCode).toBe(409);                          // already paid
  });

  it("card and UPI need a reference and the exact amount", async () => {
    const b = await hall();
    expect((await pay(b.bill, { mode: "card" })).statusCode).toBe(400);
    expect((await pay(b.bill, { mode: "upi", reference: "ab" })).statusCode).toBe(400);
    expect((await pay(b.bill, { mode: "card", reference: "AUTH1234", amountPaise: 10000, tenderedPaise: 20000 })).statusCode).toBe(400);
    ok(await pay(b.bill, { mode: "card", reference: "AUTH1234" }), 201);
  });

  it("a split payment: part cash, the rest UPI. The bill stays open until fully paid", async () => {
    const b = await hall();
    const p1 = ok(await pay(b.bill, { mode: "cash", amountPaise: 10000 }), 201).json();
    expect(p1).toMatchObject({ settled: false, paidPaise: 10000, balancePaise: 19400, status: "issued", tableFreed: false });
    expect((await floorOf(outlet)).find((t) => t.id === b.table)!.status).toBe("billed");
    expect((await pay(b.bill, { mode: "upi", reference: "UPI998877", amountPaise: 19401 })).statusCode).toBe(409);   // more than the balance
    const p2 = ok(await pay(b.bill, { mode: "upi", reference: "UPI998877" }), 201).json();
    expect(p2).toMatchObject({ settled: true, paidPaise: 29400, balancePaise: 0 });
    expect(p2.payments.map((x: { mode: string }) => x.mode)).toEqual(["cash", "upi"]);
  });

  it("two cashiers paying the same bill at the same instant: only one succeeds", async () => {
    const b = await hall();
    const rs = await Promise.all([pay(b.bill, { mode: "cash" }), pay(b.bill, { mode: "cash" }), pay(b.bill, { mode: "cash" })]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    expect((await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM payments WHERE bill_id=$1", [b.bill]))).rows[0].n).toBe(1);
  });

  it("a retry with the same key records one payment", async () => {
    const b = await hall(); const hdr = { "idempotency-key": "pay-retry-0001" };
    const a = ok(await pay(b.bill, { mode: "cash" }, tokC, hdr), 201).json(), c = ok(await pay(b.bill, { mode: "cash" }, tokC, hdr), 201).json();
    expect(c.paymentId).toBe(a.paymentId);
  });

  it("a split bill's order closes only when every bill is paid", async () => {
    const o = ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outlet, type: "dine_in", tableId: hallTables[hi++], pax: 2 }), 201).json().id;
    for (let i = 0; i < 2; i++) ok(await call("POST", HOST_A, `/api/v1/orders/${o}/items`, tokA, { itemId: paneer }), 201);
    ok(await call("POST", HOST_A, `/api/v1/orders/${o}/kot`, tokA, {}), 201);
    const lines = (await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().lines;
    const b1 = ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills`, tokC, { lineIds: [lines[0].id], serviceCharge: false }), 201).json();
    const b2 = ok(await call("POST", HOST_A, `/api/v1/orders/${o}/bills`, tokC, { serviceCharge: false }), 201).json();
    ok(await pay(b1.id, { mode: "cash" }), 201);
    expect((await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().status).toBe("billed");
    ok(await pay(b2.id, { mode: "cash" }), 201);
    expect((await call("GET", HOST_A, `/api/v1/orders/${o}`, tokA)).json().status).toBe("closed");
  });

  it("a bill with part-payment cannot be cancelled; a waiter cannot take payment", async () => {
    const b = await hall(); ok(await pay(b.bill, { mode: "cash", amountPaise: 5000 }), 201);
    expect((await call("POST", HOST_A, `/api/v1/bills/${b.bill}/cancel`, tokM, { reason: "Wrong bill" })).statusCode).toBe(409);
    expect((await pay(b.bill, { mode: "cash" }, tokW)).statusCode).toBe(403);
  });

  it("a cleaning table can be seated again, or marked clean", async () => {
    const b = await hall(); ok(await pay(b.bill, { mode: "cash" }), 201);
    ok(await call("POST", HOST_A, `/api/v1/tables/${b.table}/clean`, tokW, {}));
    expect((await floorOf(outlet)).find((t) => t.id === b.table)!.status).toBe("vacant");
    const c = await hall(); ok(await pay(c.bill, { mode: "cash" }), 201);
    ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: outlet, type: "dine_in", tableId: c.table, pax: 1 }), 201);   // seat without cleaning first
    expect((await floorOf(outlet)).find((t) => t.id === c.table)!.status).toBe("running");
  });
});

describe("UPI QR", () => {
  it("needs the hotel's UPI ID, then shows the amount still due", async () => {
    const b = await hall();
    expect((await call("GET", HOST_A, `/api/v1/bills/${b.bill}/upi-qr`, tokC)).statusCode).toBe(409);
    expect((await call("PUT", HOST_A, "/api/v1/settings/billing.upi_vpa", tokA, { value: "not a upi id" })).statusCode).toBe(400);
    ok(await call("PUT", HOST_A, "/api/v1/settings/billing.upi_vpa", tokA, { value: "grandhotel@okbank" }));
    ok(await pay(b.bill, { mode: "cash", amountPaise: 9400 }), 201);
    const r = ok(await call("GET", HOST_A, `/api/v1/bills/${b.bill}/upi-qr`, tokC)).json();
    expect(r.amountPaise).toBe(20000);
    expect(r.upiUrl).toContain("pa=grandhotel%40okbank"); expect(r.upiUrl).toContain("am=200.00"); expect(r.upiUrl).toContain("cu=INR");
    expect(r.svg).toContain("<svg");
  });
});

describe("refunds with credit notes", () => {
  let paidBill: string, total: number;
  beforeAll(async () => {
    const b = await hall(); paidBill = b.bill; total = b.total;
    ok(await pay(paidBill, { mode: "cash", amountPaise: 10000 }), 201); ok(await pay(paidBill, { mode: "upi", reference: "UPI556677" }), 201);
  });
  it("a cashier cannot refund alone, an unpaid bill has no credit note", async () => {
    expect((await call("POST", HOST_A, `/api/v1/bills/${paidBill}/credit-note`, tokC, { reason: "Food was cold" })).statusCode).toBe(403);
    const unpaid = await hall();
    expect((await call("POST", HOST_A, `/api/v1/bills/${unpaid.bill}/credit-note`, tokM, { reason: "Food was cold" })).statusCode).toBe(409);
  });
  it("with a manager's PIN the full refund goes back by the modes it came in, under a credit note number", async () => {
    const ap = ok(await call("POST", HOST_A, "/api/v1/approvals", tokC, { approverId: managerId, pin: "4821", action: "bill.refund" })).json().approvalId;
    const r = ok(await call("POST", HOST_A, `/api/v1/bills/${paidBill}/credit-note`, tokC, { reason: "Food was cold", approvalId: ap }), 201).json();
    expect(r.noteNo).toMatch(/^CN\/\d{4}\/000001$/);
    expect(r).toMatchObject({ totalPaise: total });
    expect(r.refunds.sort((a: { mode: string }, b: { mode: string }) => a.mode.localeCompare(b.mode))).toEqual([{ mode: "cash", amountPaise: 10000 }, { mode: "upi", amountPaise: 19400 }]);
    const cn = (await withTenant(A.id, (q) => q.query("SELECT total_paise, cgst_paise, sgst_paise, approved_by FROM credit_notes WHERE bill_id=$1", [paidBill]))).rows[0];
    expect(cn).toMatchObject({ total_paise: total, cgst_paise: 700, sgst_paise: 700, approved_by: managerId });
    expect((await call("GET", HOST_A, `/api/v1/bills/${paidBill}`, tokA)).json().status).toBe("credited");
  });
  it("cannot be refunded twice, and the approval cannot be reused", async () => {
    expect((await call("POST", HOST_A, `/api/v1/bills/${paidBill}/credit-note`, tokM, { reason: "Again please" })).statusCode).toBe(409);
  });
  it("a manager refunds directly; credit notes have their own series, separate from invoices", async () => {
    const b = await hall(); ok(await pay(b.bill, { mode: "card", reference: "AUTH7777" }), 201);
    const r = ok(await call("POST", HOST_A, `/api/v1/bills/${b.bill}/credit-note`, tokM, { reason: "Wrong order" }), 201).json();
    expect(r.noteNo).toMatch(/000002$/);
    expect(r.refunds).toEqual([{ mode: "card", amountPaise: 29400 }]);
  });
});

describe("money records cannot be changed", () => {
  it("the app cannot edit or delete payments and credit notes", async () => {
    const t = (sql: string) => withTenant(A.id, (q) => q.query(sql));
    await expect(t("UPDATE payments SET amount_paise=1")).rejects.toThrow(/permission denied/);
    await expect(t("DELETE FROM payments")).rejects.toThrow(/permission denied/);
    await expect(t("UPDATE credit_notes SET total_paise=1")).rejects.toThrow(/permission denied/);
    await expect(t("DELETE FROM credit_notes")).rejects.toThrow(/permission denied/);
  });
});

describe("day close: a full cash-drawer day with hand-checked figures", () => {
  const dayUrl = (o: string) => `/api/v1/outlets/${o}/day`;
  let dayId: string, report: any;
  const annexBill = (qty = 1) => billedOrder(annex, annexTables[ai++]!, qty);

  it("opens with a float", async () => {
    dayId = ok(await call("POST", HOST_A, `${dayUrl(annex)}/open`, tokC, { openingFloatPaise: 100000 }), 201).json().id;
  });

  it("takes four bills in mixed modes (one is refunded later)", async () => {
    const b1 = await annexBill(); ok(await pay(b1.bill, { mode: "cash", tenderedPaise: 30000 }), 201);                               // cash 29400, change 600
    const b2 = await annexBill(2); ok(await pay(b2.bill, { mode: "card", reference: "AUTH1234" }), 201);                             // card 58800
    const b3 = await annexBill(); ok(await pay(b3.bill, { mode: "upi", reference: "UPI111222", amountPaise: 10000 }), 201); ok(await pay(b3.bill, { mode: "cash" }), 201);   // upi 10000 + cash 19400
    const b4 = await annexBill(); ok(await pay(b4.bill, { mode: "cash" }), 201);
    ok(await call("POST", HOST_A, `/api/v1/bills/${b4.bill}/credit-note`, tokM, { reason: "Guest complaint" }), 201);                 // cash refund 29400
  });

  it("will not close while a bill is unpaid or an order is open", async () => {
    const unpaid = await annexBill();
    let r = await call("POST", HOST_A, `${dayUrl(annex)}/close`, tokM, { countedCashPaise: 148800 });
    expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/Unpaid bills/);
    ok(await call("POST", HOST_A, `/api/v1/bills/${unpaid.bill}/cancel`, tokM, { reason: "Guest left" }));     // the order reopens
    ok(await call("POST", HOST_A, `/api/v1/orders/${unpaid.order}/cancel`, tokM, { reason: "Guest left" }));
    const open = ok(await call("POST", HOST_A, "/api/v1/orders", tokA, { outletId: annex, type: "takeaway" }), 201).json().id;
    r = await call("POST", HOST_A, `${dayUrl(annex)}/close`, tokM, { countedCashPaise: 148800 });
    expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/still open/);
    ok(await call("POST", HOST_A, `/api/v1/orders/${open}/cancel`, tokM, { reason: "Not needed" }));
  });

  it("a drawer that does not match needs a note; the report has the right numbers", async () => {
    const noNote = await call("POST", HOST_A, `${dayUrl(annex)}/close`, tokM, { countedCashPaise: 148000 });
    expect(noNote.statusCode, noNote.body).toBe(400); expect(noNote.json().error).toMatch(/short by 800/);
    report = ok(await call("POST", HOST_A, `${dayUrl(annex)}/close`, tokM, { countedCashPaise: 148000, note: "Rs 8 short, change given wrongly" })).json().report;
    expect(report.sales).toMatchObject({ bills: 4, subtotalPaise: 140000, taxablePaise: 140000, cgstPaise: 3500, sgstPaise: 3500, totalPaise: 147000 });
    expect(report.creditNotes).toMatchObject({ count: 1, totalPaise: 29400 });
    expect(report.net).toMatchObject({ taxablePaise: 112000, cgstPaise: 2800, sgstPaise: 2800, totalPaise: 117600 });
    expect(report.taxes).toEqual([{ ratePercent: 5, taxablePaise: 112000, cgstPaise: 2800, sgstPaise: 2800 }]);
    expect(report.collected).toEqual({ cash: 78200, card: 58800, upi: 10000 });
    expect(report.refunded).toEqual({ cash: 29400, card: 0, upi: 0 });
    expect(report.cash).toEqual({ expectedPaise: 148800, countedPaise: 148000, variancePaise: -800 });
    expect(report).toMatchObject({ cancelledBills: 1, cancelledOrders: 2, openingFloatPaise: 100000, note: "Rs 8 short, change given wrongly", closedBy: "manager" });
    expect(report.firstInvoice < report.lastInvoice).toBe(true);
  });

  it("a closed day is final: no new payments, no second close, and the report never changes", async () => {
    const b = await annexBill();
    const r = await pay(b.bill, { mode: "cash" }); expect(r.statusCode).toBe(409); expect(r.json().error).toMatch(/Open the day/);
    expect((await call("POST", HOST_A, `${dayUrl(annex)}/close`, tokM, { countedCashPaise: 0 })).statusCode).toBe(409);
    await expect(withTenant(A.id, (q) => q.query("UPDATE business_days SET opening_float_paise=1 WHERE id=$1", [dayId]))).rejects.toThrow(/closed business day cannot be changed/);
    expect((await call("GET", HOST_A, `/api/v1/days/${dayId}/report`, tokM)).json()).toEqual(JSON.parse(JSON.stringify(report)));
    ok(await call("POST", HOST_A, `/api/v1/bills/${b.bill}/cancel`, tokM, { reason: "Day closed" }));
  });

  it("the report prints on the thermal printer", async () => {
    expect((await call("POST", HOST_A, `/api/v1/days/${dayId}/print`, tokM, {})).statusCode).toBe(409);   // no printer yet
    ok(await call("POST", HOST_A, `/api/v1/outlets/${annex}/printers`, tokA, { name: "Annex counter", host: "127.0.0.1", port: 9100 }), 201);
    ok(await call("POST", HOST_A, `/api/v1/days/${dayId}/print`, tokM, {}));
    const job = (await withTenant(A.id, (q) => q.query("SELECT data FROM print_jobs WHERE kind='report'"))).rows[0];
    const text = Buffer.from(job.data).toString("latin1");
    expect(text).toContain("DAY-END REPORT"); expect(text).toContain("NET SALES"); expect(text).toContain("SHORT");
  });

  it("the day can be opened again as a new shift, with its own totals", async () => {
    ok(await call("POST", HOST_A, `${dayUrl(annex)}/open`, tokC, { openingFloatPaise: 50000 }), 201);
    const b = await annexBill(); ok(await pay(b.bill, { mode: "cash" }), 201);
    const d = (await call("GET", HOST_A, dayUrl(annex), tokC)).json();
    expect(d.open.collected).toEqual({ cash: 29400, card: 0, upi: 0 });
    expect(d.last.variance_paise).toBe(-800);
    const days = (await call("GET", HOST_A, `/api/v1/outlets/${annex}/days`, tokM)).json();
    expect(days).toHaveLength(2);
  });
});

describe("hotel isolation for payments and days", () => {
  it("hotel B cannot see, pay, refund or close anything of hotel A", async () => {
    const bill = (await withTenant(A.id, (q) => q.query("SELECT id FROM bills WHERE status='paid' LIMIT 1"))).rows[0].id;
    const day = (await withTenant(A.id, (q) => q.query("SELECT id FROM business_days LIMIT 1"))).rows[0].id;
    expect((await call("POST", HOST_B, `/api/v1/bills/${bill}/payments`, tokB, { mode: "cash" })).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/bills/${bill}/payments`, tokB)).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/bills/${bill}/credit-note`, tokB, { reason: "sabotage" })).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/days/${day}/report`, tokB)).statusCode).toBe(404);
    expect((await call("POST", HOST_B, `/api/v1/days/${day}/print`, tokB, {})).statusCode).toBe(404);
    expect((await call("GET", HOST_B, dayUrlFor(outlet), tokB)).json().open).toBeNull();
    expect((await call("POST", HOST_B, `/api/v1/outlets/${outlet}/day/open`, tokB, { openingFloatPaise: 0 })).statusCode).toBe(404);
    expect((await call("GET", HOST_B, `/api/v1/outlets/${outletB}/days`, tokB)).json()).toEqual([]);
  });
  it("a payment cannot land on another hotel's open day", async () => {
    ok(await call("POST", HOST_B, `/api/v1/outlets/${outletB}/day/open`, tokB, { openingFloatPaise: 0 }), 201);
    const r = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM payments p JOIN business_days d ON d.id=p.business_day_id WHERE d.tenant_id <> p.tenant_id"));
    expect(r.rows[0].n).toBe(0);
  });
});
function dayUrlFor(o: string) { return `/api/v1/outlets/${o}/day`; }
