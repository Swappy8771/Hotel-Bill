import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { getConfig } from "./tenantConfig.js";
import { toCsv } from "./csv.js";
import { money } from "./billRender.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use dates like 2026-12-31");
const range = z.object({ from: date, to: date, outletId: id.optional(), format: z.enum(["json", "csv"]).default("json") });

type Col = { key: string; label: string; money?: boolean };
type Table = { columns: Col[]; rows: Record<string, unknown>[]; totals?: Record<string, unknown> };

/** Sends a table as JSON, or as a spreadsheet file when ?format=csv. Money columns are written in rupees. */
function send(reply: FastifyReply, name: string, t: Table, format: string) {
  if (format !== "csv") return t;
  const fmt = (c: Col, v: unknown) => (v == null ? "" : c.money && typeof v === "number" ? money(v) : String(v));
  const lines = [t.columns.map((c) => c.label), ...t.rows.map((r) => t.columns.map((c) => fmt(c, r[c.key])))];
  if (t.totals) lines.push(t.columns.map((c, i) => (i === 0 ? "Total" : fmt(c, t.totals![c.key]))));
  return reply.type("text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}.csv"`).send(toCsv(lines));
}
const sum = (rows: Record<string, unknown>[], keys: string[]) => Object.fromEntries(keys.map((k) => [k, rows.reduce((a, r) => a + Number(r[k] ?? 0), 0)]));

/** The period as timestamps in the hotel's own timezone: from the start of `from` to the end of `to`. */
async function period(q: pg.PoolClient, from: string, to: string) {
  if (from > to) throw fail(400, "The start date is after the end date");
  const days = (new Date(to).getTime() - new Date(from).getTime()) / 86400000;
  if (days > 366) throw fail(400, "Choose a period of at most one year");
  const tz = String((await getConfig(q))["locale.timezone"]);
  return { tz, args: [from, to, tz] as const };
}
// $1 from, $2 to, $3 timezone. `col` is a timestamptz column.
const within = (col: string) => `${col} >= (($1::date)::timestamp AT TIME ZONE $3) AND ${col} < (($2::date + 1)::timestamp AT TIME ZONE $3)`;

export function registerReportRoutes(app: FastifyInstance) {
  const view = requireAuth("reports.view");
  // Reports are heavy, so each hotel gets a tighter limit on them than on the rest of the API.
  const limited = { config: { rateLimit: app.heavyLimit } };
  const audit = (q: pg.PoolClient, req: FastifyRequest, report: string, details: unknown) =>
    q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'report.viewed','report',$3,$4)", [req.tenantId, req.user!.id, report, JSON.stringify(details)]);

  // ---------- Sales ----------
  // Counts bills that are issued or paid. Cancelled bills and fully refunded (credited) bills are left out, so these are net sales.
  app.get("/api/v1/reports/sales", { preHandler: view, ...limited }, async (req, reply) => {
    const b = parse(range.extend({ groupBy: z.enum(["day", "item", "category", "section", "waiter", "payment"]).default("day") }), req.query);
    const t = await withTenant(req.tenantId!, async (q): Promise<Table> => {
      const { args } = await period(q, b.from, b.to);
      const outlet = b.outletId ?? null;
      const p = [...args, outlet];
      const billWhere = `b.status IN ('issued','paid') AND ${within("b.issued_at")} AND ($4::uuid IS NULL OR b.outlet_id=$4)`;
      let out: Table;
      if (b.groupBy === "day") {
        const rows = (await q.query(
          `SELECT (b.issued_at AT TIME ZONE $3)::date::text AS day, count(*)::int bills, sum(b.subtotal_paise)::int subtotal, sum(b.discount_paise)::int discount,
             sum(b.service_charge_paise + b.packaging_paise + b.delivery_paise)::int charges, sum(b.taxable_paise)::int taxable, sum(b.cgst_paise + b.sgst_paise)::int tax, sum(b.total_paise)::int total
           FROM bills b WHERE ${billWhere} GROUP BY 1 ORDER BY 1`, p)).rows;
        out = { columns: [{ key: "day", label: "Date" }, { key: "bills", label: "Bills" }, { key: "subtotal", label: "Items total", money: true }, { key: "discount", label: "Discounts", money: true },
          { key: "charges", label: "Service and other charges", money: true }, { key: "taxable", label: "Taxable value", money: true }, { key: "tax", label: "GST", money: true }, { key: "total", label: "Bill total", money: true }], rows, totals: sum(rows, ["bills", "subtotal", "discount", "charges", "taxable", "tax", "total"]) };
      } else if (b.groupBy === "payment") {
        const rows = (await q.query(
          `SELECT mode, COALESCE(sum(amount_paise) FILTER (WHERE kind='payment'),0)::int collected, COALESCE(sum(amount_paise) FILTER (WHERE kind='refund'),0)::int refunded,
             count(*) FILTER (WHERE kind='payment')::int payments
           FROM payments x WHERE ${within("x.created_at")} AND ($4::uuid IS NULL OR x.outlet_id=$4) GROUP BY mode ORDER BY mode`, p)).rows.map((r) => ({ ...r, net: r.collected - r.refunded }));
        out = { columns: [{ key: "mode", label: "Payment mode" }, { key: "payments", label: "Payments" }, { key: "collected", label: "Collected", money: true }, { key: "refunded", label: "Refunded", money: true }, { key: "net", label: "Net", money: true }], rows, totals: sum(rows, ["payments", "collected", "refunded", "net"]) };
      } else {
        const grp = { item: "l.name || COALESCE(' (' || l.variant_name || ')', '')", category: "COALESCE(c.name, 'Unknown')", section: "COALESCE(oi.kitchen_section, 'Unassigned')", waiter: "COALESCE(u.full_name, 'Unknown')" }[b.groupBy];
        const label = { item: "Item", category: "Category", section: "Kitchen section", waiter: "Captain" }[b.groupBy];
        const sql = b.groupBy === "waiter"
          ? `SELECT ${grp} AS name, count(*)::int bills, 0::int qty, sum(b.subtotal_paise)::int gross, sum(b.discount_paise)::int discount, sum(b.taxable_paise)::int taxable, sum(b.total_paise)::int total
             FROM bills b JOIN orders o ON o.id=b.order_id LEFT JOIN users u ON u.id=o.captain_id WHERE ${billWhere} GROUP BY 1 ORDER BY total DESC`
          : `SELECT ${grp} AS name, count(DISTINCT b.id)::int bills, sum(l.qty)::int qty, sum(l.gross_paise)::int gross, sum(l.discount_paise)::int discount, sum(l.taxable_paise)::int taxable, 0::int total
             FROM bill_lines l JOIN bills b ON b.id=l.bill_id JOIN order_items oi ON oi.id=l.order_item_id LEFT JOIN items i ON i.id=oi.item_id LEFT JOIN categories c ON c.id=i.category_id
             WHERE ${billWhere} GROUP BY 1 ORDER BY gross DESC, name`;
        const rows = (await q.query(sql, p)).rows;
        const isWaiter = b.groupBy === "waiter";
        out = { columns: [{ key: "name", label }, { key: "bills", label: "Bills" }, ...(isWaiter ? [] : [{ key: "qty", label: "Quantity" }]), { key: "gross", label: isWaiter ? "Items total" : "Sales (before discount)", money: true },
          { key: "discount", label: "Discounts", money: true }, { key: "taxable", label: "Taxable value", money: true }, ...(isWaiter ? [{ key: "total", label: "Bill total", money: true }] : [])], rows, totals: sum(rows, ["bills", "qty", "gross", "discount", "taxable", "total"]) };
        if (!isWaiter) delete (out.totals as Record<string, unknown>).total;
      }
      await audit(q, req, `sales:${b.groupBy}`, b);
      return out;
    });
    return send(reply, `sales-${b.groupBy}-${b.from}-to-${b.to}`, t, b.format);
  });

  // ---------- GST ----------
  // Outward supplies by tax rate for the period: every invoice issued (cancelled ones excluded), minus the credit notes issued in the same period.
  // `view` picks the table: summary by rate, the invoice register, or credit notes.
  app.get("/api/v1/reports/gst", { preHandler: view, ...limited }, async (req, reply) => {
    const b = parse(range.extend({ view: z.enum(["summary", "invoices", "credit-notes"]).default("summary") }), req.query);
    const out = await withTenant(req.tenantId!, async (q) => {
      const { args } = await period(q, b.from, b.to);
      const p = [...args, b.outletId ?? null];
      const where = `${within("b.issued_at")} AND ($4::uuid IS NULL OR b.outlet_id=$4)`;
      const seller = (await q.query("SELECT gstin FROM tenants")).rows[0];
      await audit(q, req, `gst:${b.view}`, b);

      if (b.view === "invoices") {
        const rows = (await q.query(
          `SELECT b.invoice_no, (b.issued_at AT TIME ZONE $3)::date::text AS date, b.status, COALESCE(b.customer->>'gstin','') AS customer_gstin, COALESCE(b.customer->>'name','') AS customer_name,
             CASE WHEN b.composition THEN 'Bill of Supply' ELSE 'Tax Invoice' END AS doc, b.taxable_paise taxable, b.cgst_paise cgst, b.sgst_paise sgst, b.round_off_paise round_off, b.total_paise total
           FROM bills b WHERE ${where} ORDER BY b.invoice_no`, p)).rows;
        const live = rows.filter((r) => r.status !== "cancelled");
        return { columns: [{ key: "invoice_no", label: "Invoice no" }, { key: "date", label: "Date" }, { key: "doc", label: "Document" }, { key: "status", label: "Status" }, { key: "customer_gstin", label: "Customer GSTIN" }, { key: "customer_name", label: "Customer" },
          { key: "taxable", label: "Taxable value", money: true }, { key: "cgst", label: "CGST", money: true }, { key: "sgst", label: "SGST", money: true }, { key: "round_off", label: "Round off", money: true }, { key: "total", label: "Invoice value", money: true }],
          rows, totals: sum(live, ["taxable", "cgst", "sgst", "round_off", "total"]) } satisfies Table;
      }
      if (b.view === "credit-notes") {
        const rows = (await q.query(
          `SELECT n.note_no, (n.created_at AT TIME ZONE $3)::date::text AS date, b.invoice_no AS against_invoice, n.reason, n.taxable_paise taxable, n.cgst_paise cgst, n.sgst_paise sgst, n.total_paise total
           FROM credit_notes n JOIN bills b ON b.id=n.bill_id WHERE ${within("n.created_at")} AND ($4::uuid IS NULL OR n.outlet_id=$4) ORDER BY n.note_no`, p)).rows;
        return { columns: [{ key: "note_no", label: "Credit note no" }, { key: "date", label: "Date" }, { key: "against_invoice", label: "Against invoice" }, { key: "reason", label: "Reason" },
          { key: "taxable", label: "Taxable value", money: true }, { key: "cgst", label: "CGST", money: true }, { key: "sgst", label: "SGST", money: true }, { key: "total", label: "Value", money: true }], rows, totals: sum(rows, ["taxable", "cgst", "sgst", "total"]) } satisfies Table;
      }
      // summary by rate
      const slab = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number; cnTaxable: number; cnCgst: number; cnSgst: number }>();
      const get = (r: number) => { if (!slab.has(r)) slab.set(r, { rate: r, taxable: 0, cgst: 0, sgst: 0, cnTaxable: 0, cnCgst: 0, cnSgst: 0 }); return slab.get(r)!; };
      for (const r of (await q.query(
        `SELECT t.rate_percent, sum(t.taxable_paise)::int tx, sum(t.cgst_paise)::int c, sum(t.sgst_paise)::int s FROM bill_taxes t JOIN bills b ON b.id=t.bill_id
         WHERE b.status <> 'cancelled' AND ${where} GROUP BY 1`, p)).rows) { const s = get(Number(r.rate_percent)); s.taxable = r.tx; s.cgst = r.c; s.sgst = r.s; }
      for (const n of (await q.query(`SELECT taxes FROM credit_notes n WHERE ${within("n.created_at")} AND ($4::uuid IS NULL OR n.outlet_id=$4)`, p)).rows)
        for (const t of n.taxes as { ratePercent: number; taxablePaise: number; cgstPaise: number; sgstPaise: number }[]) { const s = get(t.ratePercent); s.cnTaxable += t.taxablePaise; s.cnCgst += t.cgstPaise; s.cnSgst += t.sgstPaise; }
      const rows = [...slab.values()].sort((a, b) => a.rate - b.rate).map((s) => ({ rate: `${s.rate}%`, taxable: s.taxable, cgst: s.cgst, sgst: s.sgst,
        cn_taxable: s.cnTaxable, cn_tax: s.cnCgst + s.cnSgst, net_taxable: s.taxable - s.cnTaxable, net_cgst: s.cgst - s.cnCgst, net_sgst: s.sgst - s.cnSgst }));
      const docs = (await q.query(
        `SELECT min(b.invoice_no) first_no, max(b.invoice_no) last_no, count(*)::int total, count(*) FILTER (WHERE b.status='cancelled')::int cancelled,
           count(*) FILTER (WHERE b.customer->>'gstin' IS NOT NULL AND b.status<>'cancelled')::int b2b FROM bills b WHERE ${where}`, p)).rows[0];
      return { columns: [{ key: "rate", label: "GST rate" }, { key: "taxable", label: "Taxable value", money: true }, { key: "cgst", label: "CGST", money: true }, { key: "sgst", label: "SGST", money: true },
        { key: "cn_taxable", label: "Credit notes: taxable", money: true }, { key: "cn_tax", label: "Credit notes: tax", money: true }, { key: "net_taxable", label: "Net taxable", money: true }, { key: "net_cgst", label: "Net CGST", money: true }, { key: "net_sgst", label: "Net SGST", money: true }],
        rows, totals: sum(rows, ["taxable", "cgst", "sgst", "cn_taxable", "cn_tax", "net_taxable", "net_cgst", "net_sgst"]),
        documents: { gstin: seller.gstin, sac: "996331", firstInvoice: docs.first_no, lastInvoice: docs.last_no, issued: docs.total, cancelled: docs.cancelled, businessInvoices: docs.b2b } };
    });
    return send(reply, `gst-${b.view}-${b.from}-to-${b.to}`, out as Table, b.format);
  });

  // ---------- Exceptions: what a manager should look at ----------
  app.get("/api/v1/reports/exceptions", { preHandler: view, ...limited }, async (req, reply) => {
    const b = parse(range.extend({ type: z.enum(["discounts", "voids", "cancelled-bills", "cash-variance"]).default("discounts") }), req.query);
    const t = await withTenant(req.tenantId!, async (q): Promise<Table> => {
      const { args } = await period(q, b.from, b.to);
      const p = [...args, b.outletId ?? null];
      await audit(q, req, `exceptions:${b.type}`, b);
      if (b.type === "discounts") {
        const rows = (await q.query(
          `SELECT b.invoice_no, (b.issued_at AT TIME ZONE $3)::date::text AS date, cu.full_name AS given_by, COALESCE(au.full_name,'(own authority)') AS approved_by, b.discount_reason AS reason, b.subtotal_paise subtotal, b.discount_paise discount,
             round(b.discount_paise * 100.0 / NULLIF(b.subtotal_paise,0), 1)::text AS percent
           FROM bills b JOIN users cu ON cu.id=b.created_by LEFT JOIN users au ON au.id=b.discount_approved_by
           WHERE b.discount_paise > 0 AND b.status <> 'cancelled' AND ${within("b.issued_at")} AND ($4::uuid IS NULL OR b.outlet_id=$4) ORDER BY b.discount_paise DESC`, p)).rows;
        return { columns: [{ key: "invoice_no", label: "Invoice" }, { key: "date", label: "Date" }, { key: "given_by", label: "Given by" }, { key: "approved_by", label: "Approved by" }, { key: "reason", label: "Reason" },
          { key: "subtotal", label: "Bill before discount", money: true }, { key: "discount", label: "Discount", money: true }, { key: "percent", label: "%" }], rows, totals: sum(rows, ["subtotal", "discount"]) };
      }
      if (b.type === "voids") {
        const rows = (await q.query(
          `SELECT (a.created_at AT TIME ZONE $3)::text AS at, u.full_name AS by, a.details->>'name' AS item, a.details->>'reason' AS reason, COALESCE(m.full_name,'(own authority)') AS approved_by
           FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id LEFT JOIN users m ON m.id::text = a.details->>'approvedBy'
           WHERE a.action='order.line_voided' AND ${within("a.created_at")} ORDER BY a.created_at DESC`, [...args])).rows;
        return { columns: [{ key: "at", label: "When" }, { key: "by", label: "Voided by" }, { key: "item", label: "Item" }, { key: "reason", label: "Reason" }, { key: "approved_by", label: "Approved by" }], rows };
      }
      if (b.type === "cancelled-bills") {
        const rows = (await q.query(
          `SELECT b.invoice_no, (b.issued_at AT TIME ZONE $3)::date::text AS date, b.total_paise total, u.full_name AS cancelled_by, b.cancel_reason AS reason
           FROM bills b LEFT JOIN users u ON u.id=b.cancelled_by WHERE b.status='cancelled' AND ${within("b.issued_at")} AND ($4::uuid IS NULL OR b.outlet_id=$4) ORDER BY b.invoice_no`, p)).rows;
        return { columns: [{ key: "invoice_no", label: "Invoice" }, { key: "date", label: "Date" }, { key: "total", label: "Value", money: true }, { key: "cancelled_by", label: "Cancelled by" }, { key: "reason", label: "Reason" }], rows, totals: sum(rows, ["total"]) };
      }
      const rows = (await q.query(
        `SELECT (d.closed_at AT TIME ZONE $3)::date::text AS date, o.name AS outlet, cu.full_name AS closed_by, d.expected_cash_paise expected, d.counted_cash_paise counted, d.variance_paise variance, COALESCE(d.note,'') AS note
         FROM business_days d JOIN outlets o ON o.id=d.outlet_id LEFT JOIN users cu ON cu.id=d.closed_by
         WHERE d.status='closed' AND d.variance_paise <> 0 AND ${within("d.closed_at")} AND ($4::uuid IS NULL OR d.outlet_id=$4) ORDER BY d.closed_at DESC`, p)).rows;
      return { columns: [{ key: "date", label: "Date" }, { key: "outlet", label: "Outlet" }, { key: "closed_by", label: "Closed by" }, { key: "expected", label: "Expected cash", money: true }, { key: "counted", label: "Counted", money: true }, { key: "variance", label: "Difference", money: true }, { key: "note", label: "Note" }], rows, totals: sum(rows, ["variance"]) };
    });
    return send(reply, `${b.type}-${b.from}-to-${b.to}`, t, b.format);
  });
}
