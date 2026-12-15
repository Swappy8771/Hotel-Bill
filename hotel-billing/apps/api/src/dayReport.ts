import type pg from "pg";
import { Receipt } from "./escpos.js";
import { money } from "./billRender.js";

type Slab = { ratePercent: number; taxablePaise: number; cgstPaise: number; sgstPaise: number };
export type DayReport = {
  outletName: string; openedAt: string; closedAt: string | null; openedBy: string; closedBy: string | null; openingFloatPaise: number;
  sales: { bills: number; subtotalPaise: number; discountPaise: number; discountCount: number; serviceChargePaise: number; packagingPaise: number; deliveryPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; roundOffPaise: number; totalPaise: number };
  creditNotes: { count: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number };
  net: { taxablePaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number };
  taxes: Slab[];
  collected: Record<"cash" | "card" | "upi", number>; refunded: Record<"cash" | "card" | "upi", number>;
  cash: { expectedPaise: number; countedPaise: number | null; variancePaise: number | null };
  cancelledBills: number; cancelledOrders: number; voidedLines: number; firstInvoice: string | null; lastInvoice: string | null; note: string | null;
};

/** Builds the day-end report from the records of one business day. Read-only. */
export async function buildDayReport(q: pg.PoolClient, dayId: string, counted?: { cashPaise: number; note?: string | null }, closing?: { at: Date; byName: string }): Promise<DayReport> {
  const d = (await q.query(
    `SELECT d.*, o.name AS outlet_name, ou.full_name AS opened_name, cu.full_name AS closed_name FROM business_days d JOIN outlets o ON o.id=d.outlet_id
     JOIN users ou ON ou.id=d.opened_by LEFT JOIN users cu ON cu.id=d.closed_by WHERE d.id=$1`, [dayId])).rows[0];
  const until = closing?.at ?? d.closed_at ?? new Date();
  const range = [d.outlet_id, d.opened_at, until];
  const bills = (await q.query(
    `SELECT count(*)::int n, COALESCE(sum(subtotal_paise),0)::int subtotal, COALESCE(sum(discount_paise),0)::int discount, count(*) FILTER (WHERE discount_paise>0)::int discount_n,
       COALESCE(sum(service_charge_paise),0)::int sc, COALESCE(sum(packaging_paise),0)::int pk, COALESCE(sum(delivery_paise),0)::int dl, COALESCE(sum(taxable_paise),0)::int taxable,
       COALESCE(sum(cgst_paise),0)::int cgst, COALESCE(sum(sgst_paise),0)::int sgst, COALESCE(sum(round_off_paise),0)::int ro, COALESCE(sum(total_paise),0)::int total,
       min(invoice_no) first_no, max(invoice_no) last_no
     FROM bills WHERE outlet_id=$1 AND issued_at >= $2 AND issued_at <= $3 AND status <> 'cancelled'`, range)).rows[0];
  const cancelledBills = (await q.query("SELECT count(*)::int n FROM bills WHERE outlet_id=$1 AND issued_at >= $2 AND issued_at <= $3 AND status='cancelled'", range)).rows[0].n;
  const cn = (await q.query(
    `SELECT count(*)::int n, COALESCE(sum(taxable_paise),0)::int taxable, COALESCE(sum(cgst_paise),0)::int cgst, COALESCE(sum(sgst_paise),0)::int sgst, COALESCE(sum(total_paise),0)::int total
     FROM credit_notes WHERE business_day_id=$1`, [dayId])).rows[0];

  // Net tax by rate: bills in the day minus credit notes in the day.
  const slabs = new Map<number, Slab>();
  const add = (r: number, t: number, c: number, s: number) => { const x = slabs.get(r) ?? { ratePercent: r, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0 }; x.taxablePaise += t; x.cgstPaise += c; x.sgstPaise += s; slabs.set(r, x); };
  for (const r of (await q.query(
    `SELECT t.rate_percent, sum(t.taxable_paise)::int tx, sum(t.cgst_paise)::int c, sum(t.sgst_paise)::int s FROM bill_taxes t JOIN bills b ON b.id=t.bill_id
     WHERE b.outlet_id=$1 AND b.issued_at >= $2 AND b.issued_at <= $3 AND b.status <> 'cancelled' GROUP BY t.rate_percent`, range)).rows) add(Number(r.rate_percent), r.tx, r.c, r.s);
  for (const n of (await q.query("SELECT taxes FROM credit_notes WHERE business_day_id=$1", [dayId])).rows)
    for (const t of n.taxes as Slab[]) add(t.ratePercent, -t.taxablePaise, -t.cgstPaise, -t.sgstPaise);

  const collected = { cash: 0, card: 0, upi: 0 }, refunded = { cash: 0, card: 0, upi: 0 };
  for (const r of (await q.query("SELECT kind, mode, sum(amount_paise)::int amt FROM payments WHERE business_day_id=$1 GROUP BY kind, mode", [dayId])).rows)
    (r.kind === "payment" ? collected : refunded)[r.mode as "cash" | "card" | "upi"] = r.amt;
  const voidedLines = (await q.query("SELECT count(*)::int n FROM audit_logs WHERE action='order.line_voided' AND created_at >= $1 AND created_at <= $2", [d.opened_at, until])).rows[0].n;
  const cancelledOrders = (await q.query("SELECT count(*)::int n FROM orders WHERE outlet_id=$1 AND status='cancelled' AND closed_at >= $2 AND closed_at <= $3", range)).rows[0].n;

  const expected = d.opening_float_paise + collected.cash - refunded.cash;
  const countedPaise = counted ? counted.cashPaise : d.counted_cash_paise;
  return {
    outletName: d.outlet_name, openedAt: d.opened_at, closedAt: closing ? closing.at.toISOString() : d.closed_at, openedBy: d.opened_name, closedBy: closing?.byName ?? d.closed_name, openingFloatPaise: d.opening_float_paise,
    sales: { bills: bills.n, subtotalPaise: bills.subtotal, discountPaise: bills.discount, discountCount: bills.discount_n, serviceChargePaise: bills.sc, packagingPaise: bills.pk, deliveryPaise: bills.dl,
      taxablePaise: bills.taxable, cgstPaise: bills.cgst, sgstPaise: bills.sgst, roundOffPaise: bills.ro, totalPaise: bills.total },
    creditNotes: { count: cn.n, taxablePaise: cn.taxable, cgstPaise: cn.cgst, sgstPaise: cn.sgst, totalPaise: cn.total },
    net: { taxablePaise: bills.taxable - cn.taxable, cgstPaise: bills.cgst - cn.cgst, sgstPaise: bills.sgst - cn.sgst, totalPaise: bills.total - cn.total },
    taxes: [...slabs.values()].sort((a, b) => a.ratePercent - b.ratePercent),
    collected, refunded,
    cash: { expectedPaise: expected, countedPaise: countedPaise ?? null, variancePaise: countedPaise == null ? null : countedPaise - expected },
    cancelledBills, cancelledOrders, voidedLines, firstInvoice: bills.first_no, lastInvoice: bills.last_no, note: counted?.note ?? d.note ?? null,
  };
}

export function renderDayReport(r: DayReport, paperMm: 58 | 80): Buffer {
  const t = (d: string | null) => (d ? new Date(d).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "open");
  const p = new Receipt(paperMm);
  p.align("center").bold(true).size(true).line("DAY-END REPORT").size(false).line(r.outletName).bold(false).align("left").rule("=");
  p.line(`Opened: ${t(r.openedAt)} by ${r.openedBy}`).line(`Closed: ${t(r.closedAt)}${r.closedBy ? ` by ${r.closedBy}` : ""}`);
  if (r.firstInvoice) p.line(`Invoices: ${r.firstInvoice}`).line(`      to: ${r.lastInvoice}`);
  p.rule().bold(true).line("SALES").bold(false);
  p.twoCol(`Bills (${r.sales.bills})`, money(r.sales.subtotalPaise));
  if (r.sales.discountPaise) p.twoCol(`Discounts (${r.sales.discountCount})`, `-${money(r.sales.discountPaise)}`);
  if (r.sales.serviceChargePaise) p.twoCol("Service charge", money(r.sales.serviceChargePaise));
  if (r.sales.packagingPaise + r.sales.deliveryPaise) p.twoCol("Packaging and delivery", money(r.sales.packagingPaise + r.sales.deliveryPaise));
  p.twoCol("CGST", money(r.sales.cgstPaise)).twoCol("SGST", money(r.sales.sgstPaise));
  if (r.sales.roundOffPaise) p.twoCol("Round off", money(r.sales.roundOffPaise));
  p.bold(true).twoCol("Gross total", money(r.sales.totalPaise)).bold(false);
  if (r.creditNotes.count) p.twoCol(`Credit notes (${r.creditNotes.count})`, `-${money(r.creditNotes.totalPaise)}`);
  p.bold(true).twoCol("NET SALES", money(r.net.totalPaise)).bold(false);
  p.rule().bold(true).line("TAX (NET)").bold(false);
  for (const s of r.taxes.filter((x) => x.ratePercent > 0)) p.twoCol(`@${s.ratePercent}% taxable`, money(s.taxablePaise)).twoCol(`  CGST + SGST`, money(s.cgstPaise + s.sgstPaise));
  p.rule().bold(true).line("PAYMENTS COLLECTED").bold(false);
  for (const m of ["cash", "card", "upi"] as const) p.twoCol(m.toUpperCase(), money(r.collected[m]));
  const refunds = r.refunded.cash + r.refunded.card + r.refunded.upi;
  if (refunds) p.twoCol("Refunds paid", `-${money(refunds)}`);
  p.rule().bold(true).line("CASH DRAWER").bold(false);
  p.twoCol("Opening float", money(r.openingFloatPaise)).twoCol("Cash in", money(r.collected.cash)).twoCol("Cash refunds", `-${money(r.refunded.cash)}`).twoCol("Expected", money(r.cash.expectedPaise));
  if (r.cash.countedPaise != null) p.twoCol("Counted", money(r.cash.countedPaise)).bold(true).twoCol(r.cash.variancePaise! < 0 ? "SHORT" : r.cash.variancePaise! > 0 ? "OVER" : "Difference", money(Math.abs(r.cash.variancePaise!))).bold(false);
  p.rule().line(`Cancelled bills: ${r.cancelledBills}`).line(`Cancelled orders: ${r.cancelledOrders}`).line(`Voided items: ${r.voidedLines}`);
  if (r.note) p.rule().wrap(`Note: ${r.note}`);
  return p.cut().build();
}
