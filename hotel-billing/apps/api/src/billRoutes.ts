import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { getConfig } from "./tenantConfig.js";
import { computeBill, financialYear, type EngineResult, type RoundMode } from "./gst.js";
import { authorizeOrApprove } from "./authorize.js";
import { idempotent } from "./idempotency.js";
import { publish } from "./realtime.js";
import { renderBillEscPos, renderBillHtml, type BillView } from "./billRender.js";
import { createPrintJob, dispatch } from "./printing.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const billBody = z.object({
  lineIds: z.array(id).min(1).max(200).optional(),          // split bill: only these items. Default: everything not yet billed
  serviceCharge: z.boolean().optional(),                    // default from settings. The guest may ask for it to be removed
  discount: z.object({ kind: z.enum(["percent", "flat"]), value: z.number().min(0), reason: z.string().trim().min(3).max(200), approvalId: id.optional() }).optional(),
  customer: z.object({ name: z.string().trim().max(80).optional(), gstin: z.string().regex(GSTIN, "Customer GSTIN looks invalid").optional() }).optional(),
});

async function today(q: pg.PoolClient, tz: string) {
  return (await q.query("SELECT (now() AT TIME ZONE $1)::date::text AS d", [tz])).rows[0].d as string;
}

/** Works out the bill for the not-yet-billed items of an order. Shared by preview and issue. */
async function prepare(q: pg.PoolClient, orderId: string, b: z.infer<typeof billBody>) {
  const order = (await q.query("SELECT id, outlet_id, type, status, table_id, token_no FROM orders WHERE id=$1 FOR UPDATE", [orderId])).rows[0];
  if (!order) throw fail(404, "Order not found");
  if (order.status !== "open") throw fail(409, `Order is ${order.status}`);
  const cfg = await getConfig(q);
  const tz = String(cfg["locale.timezone"]);
  const seller = (await q.query("SELECT name, gstin, fssai, address FROM tenants")).rows[0];
  const composition = !!cfg["billing.composition_scheme"];
  if (!seller.gstin) throw fail(409, "Add your GSTIN in Business profile before billing");

  if (!b.lineIds && (await q.query("SELECT 1 FROM order_items WHERE order_id=$1 AND status='pending'", [orderId])).rowCount)
    throw fail(409, "Send the new items to the kitchen, or remove them, before billing");
  const lines = (await q.query(
    `SELECT l.id, l.name, l.variant_name, l.qty, l.unit_price_paise, l.tax_code,
            COALESCE((SELECT sum(a.price_paise) FROM order_item_addons a WHERE a.order_item_id=l.id),0)::int AS addons_paise,
            (SELECT string_agg(a.name, ', ' ORDER BY a.name) FROM order_item_addons a WHERE a.order_item_id=l.id) AS addons
     FROM order_items l WHERE l.order_id=$1 AND l.status='sent' AND l.bill_id IS NULL AND ($2::uuid[] IS NULL OR l.id = ANY($2::uuid[]))
     ORDER BY l.created_at, l.id`, [orderId, b.lineIds ?? null])).rows;
  if (b.lineIds && lines.length !== new Set(b.lineIds).size) throw fail(400, "Some items are not available to bill (not sent, already billed or not on this order)");
  if (!lines.length) throw fail(409, "Nothing to bill");

  const rates = new Map((await q.query(
    `SELECT DISTINCT ON (code) code, rate_percent FROM gst_rates WHERE effective_from <= $1::date ORDER BY code, effective_from DESC`, [await today(q, tz)]))
    .rows.map((r) => [r.code as string, Number(r.rate_percent)]));
  for (const l of lines) if (!rates.has(l.tax_code)) throw fail(409, `No GST rate is set up for ${l.tax_code}. Contact support`);

  const first = !(await q.query("SELECT 1 FROM bills WHERE order_id=$1 AND status<>'cancelled'", [orderId])).rowCount;   // order-level charges go on the first bill only
  const takeaway = order.type !== "dine_in";
  const scOn = b.serviceCharge ?? !!cfg["billing.service_charge_default_on"];
  const result = computeBill({
    lines: lines.map((l) => ({ id: l.id, grossPaise: (l.unit_price_paise + l.addons_paise) * l.qty, ratePercent: rates.get(l.tax_code)! })),
    priceIncludesTax: !!cfg["billing.price_includes_tax"], composition,
    discount: b.discount ? { kind: b.discount.kind, value: b.discount.value } : null,
    serviceChargePercent: scOn ? Number(cfg["billing.service_charge_percent"]) : 0,
    packagingPaise: first && takeaway ? Number(cfg["billing.packaging_charge_paise"]) : 0,
    deliveryPaise: first && order.type === "delivery" ? Number(cfg["billing.delivery_charge_paise"]) : 0,
    roundMode: String(cfg["billing.round_off"]) as RoundMode,
  });
  return { order, cfg, tz, seller, lines, result, composition, serviceChargePercent: scOn ? Number(cfg["billing.service_charge_percent"]) : 0 };
}

function summary(r: EngineResult, extra: object = {}) {
  return { subtotalPaise: r.subtotalPaise, discountPaise: r.discountPaise, serviceChargePaise: r.serviceChargePaise, packagingPaise: r.packagingPaise, deliveryPaise: r.deliveryPaise,
    taxablePaise: r.taxablePaise, cgstPaise: r.cgstPaise, sgstPaise: r.sgstPaise, roundOffPaise: r.roundOffPaise, totalPaise: r.totalPaise, taxes: r.slabs, ...extra };
}

export async function loadBill(q: pg.PoolClient, billId: string): Promise<BillView | null> {
  const b = (await q.query(
    `SELECT b.*, o.type, o.token_no, t.number AS table_number, u.full_name AS captain, ou.name AS outlet_name
     FROM bills b JOIN orders o ON o.id=b.order_id LEFT JOIN dining_tables t ON t.id=o.table_id LEFT JOIN users u ON u.id=o.captain_id JOIN outlets ou ON ou.id=b.outlet_id WHERE b.id=$1`, [billId])).rows[0];
  if (!b) return null;
  const lines = (await q.query("SELECT * FROM bill_lines WHERE bill_id=$1 ORDER BY name, id", [billId])).rows;
  const taxes = (await q.query("SELECT * FROM bill_taxes WHERE bill_id=$1 ORDER BY rate_percent", [billId])).rows;
  return {
    id: b.id, invoiceNo: b.invoice_no, status: b.status, issuedAt: b.issued_at, priceIncludesTax: b.price_includes_tax, composition: b.composition,
    outletName: b.outlet_name, captain: b.captain, printCount: b.print_count, seller: b.seller, customer: b.customer, cancelReason: b.cancel_reason,
    where: b.type === "dine_in" ? `Table ${b.table_number}` : `${b.type === "delivery" ? "Delivery" : "Takeaway"} #${b.token_no}`,
    lines: lines.map((l) => ({ name: l.name, variantName: l.variant_name, addons: l.addons, qty: l.qty, unitPricePaise: l.unit_price_paise, grossPaise: l.gross_paise, discountPaise: l.discount_paise, ratePercent: Number(l.rate_percent) })),
    taxes: taxes.map((t) => ({ ratePercent: Number(t.rate_percent), taxablePaise: t.taxable_paise, cgstPaise: t.cgst_paise, sgstPaise: t.sgst_paise })),
    subtotalPaise: b.subtotal_paise, discountPaise: b.discount_paise, discountReason: b.discount_reason, serviceChargePercent: Number(b.service_charge_percent),
    serviceChargePaise: b.service_charge_paise, packagingPaise: b.packaging_paise, deliveryPaise: b.delivery_paise, taxablePaise: b.taxable_paise,
    cgstPaise: b.cgst_paise, sgstPaise: b.sgst_paise, roundOffPaise: b.round_off_paise, totalPaise: b.total_paise,
  };
}

export function registerBillRoutes(app: FastifyInstance) {
  const bill = requireAuth("bills.create"), read = requireAuth();
  const key = (req: FastifyRequest) => req.headers["idempotency-key"] as string | undefined;
  const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, billId: string, details: unknown) =>
    q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,'bill',$4,$5)", [req.tenantId, req.user!.id, action, billId, JSON.stringify(details)]);

  // See what the bill will be, without creating it.
  app.post("/api/v1/orders/:id/bills/preview", { preHandler: bill }, async (req) => {
    const p = parse(z.object({ id }), req.params), b = parse(billBody, req.body ?? {});
    return withTenant(req.tenantId!, async (q) => {
      let pre; try { pre = await prepare(q, p.id, b); } catch (e) { if (!(e as { statusCode?: number }).statusCode) throw fail(400, (e as Error).message); throw e; }
      return summary(pre.result, { lines: pre.result.lines.map((l, i) => ({ name: pre.lines[i].name, qty: pre.lines[i].qty, grossPaise: l.grossPaise, discountPaise: l.discountPaise })), composition: pre.composition });
    });
  });

  app.post("/api/v1/orders/:id/bills", { preHandler: bill }, async (req, reply) => {
    const p = parse(z.object({ id }), req.params), b = parse(billBody, req.body ?? {});
    const out = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, `bill.create:${p.id}`, key(req), async () => {
      let pre; try { pre = await prepare(q, p.id, b); } catch (e) { if (!(e as { statusCode?: number }).statusCode) throw fail(400, (e as Error).message); throw e; }
      const { order, cfg, tz, seller, lines, result: r } = pre;
      let approvedBy: string | null = null;
      if (r.discountPaise > 0) approvedBy = await authorizeOrApprove(q, req, { permission: "bills.discount", action: "bill.discount", approvalId: b.discount!.approvalId, what: "to give a discount" });
      else if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");

      // Next invoice number: gap-free per hotel per financial year, safe when two cashiers bill at the same moment.
      const fy = financialYear(await today(q, tz));
      const n = (await q.query(
        `INSERT INTO invoice_counters (tenant_id, series, fy, last) VALUES ($1,'INV',$2,1) ON CONFLICT (tenant_id, series, fy) DO UPDATE SET last = invoice_counters.last + 1 RETURNING last`, [req.tenantId, fy])).rows[0].last as number;
      const invoiceNo = `${cfg["billing.invoice_prefix"]}/${fy}/${String(n).padStart(6, "0")}`;
      const customer = b.customer && (b.customer.name || b.customer.gstin) ? b.customer : null;

      const billId = (await q.query(
        `INSERT INTO bills (tenant_id, outlet_id, order_id, invoice_no, fy, price_includes_tax, composition, subtotal_paise, discount_paise, discount_kind, discount_value, discount_reason, discount_approved_by,
           service_charge_percent, service_charge_paise, packaging_paise, delivery_paise, taxable_paise, cgst_paise, sgst_paise, round_off_paise, total_paise, seller, customer, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
        [req.tenantId, order.outlet_id, p.id, invoiceNo, fy, !!cfg["billing.price_includes_tax"], pre.composition, r.subtotalPaise, r.discountPaise, b.discount?.kind ?? null, b.discount?.value ?? null,
         b.discount?.reason ?? null, approvedBy, pre.serviceChargePercent, r.serviceChargePaise, r.packagingPaise, r.deliveryPaise, r.taxablePaise, r.cgstPaise, r.sgstPaise,
         r.roundOffPaise, r.totalPaise, JSON.stringify(seller), customer ? JSON.stringify(customer) : null, req.user!.id])).rows[0].id as string;

      for (const [i, l] of lines.entries()) {
        const e = r.lines[i]!;
        await q.query(
          `INSERT INTO bill_lines (tenant_id, bill_id, order_item_id, name, variant_name, addons, qty, unit_price_paise, tax_code, rate_percent, gross_paise, discount_paise, taxable_paise)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [req.tenantId, billId, l.id, l.name, l.variant_name, l.addons, l.qty, l.unit_price_paise + l.addons_paise, l.tax_code, e.ratePercent, e.grossPaise, e.discountPaise, e.taxablePaise]);
      }
      for (const s of r.slabs)
        await q.query("INSERT INTO bill_taxes (tenant_id, bill_id, rate_percent, taxable_paise, cgst_paise, sgst_paise) VALUES ($1,$2,$3,$4,$5,$6)", [req.tenantId, billId, s.ratePercent, s.taxablePaise, s.cgstPaise, s.sgstPaise]);
      await q.query("UPDATE order_items SET bill_id=$2 WHERE id = ANY($1::uuid[])", [lines.map((l) => l.id), billId]);
      const left = (await q.query("SELECT 1 FROM order_items WHERE order_id=$1 AND status IN ('pending','sent') AND bill_id IS NULL", [p.id])).rowCount;
      if (!left) await q.query("UPDATE orders SET status='billed' WHERE id=$1", [p.id]);
      await audit(q, req, "bill.issued", billId, { invoiceNo, totalPaise: r.totalPaise, discountPaise: r.discountPaise, approvedBy, lines: lines.length });
      return { bill: (await loadBill(q, billId))!, outletId: order.outlet_id as string, orderBilled: !left };
    }));
    publish(req.tenantId!, { type: "floor.changed", outletId: out.outletId });
    return reply.code(201).send({ ...out.bill, orderBilled: out.orderBilled });
  });

  app.get("/api/v1/orders/:id/bills", { preHandler: read }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    return withTenant(req.tenantId!, async (q) => (await q.query(
      `SELECT b.id, b.invoice_no, b.status, b.total_paise, b.issued_at,
         COALESCE((SELECT sum(amount_paise) FROM payments x WHERE x.bill_id=b.id AND x.kind='payment'),0)::int AS paid_paise
       FROM bills b WHERE b.order_id=$1 ORDER BY b.issued_at`, [p.id])).rows);
  });

  app.get("/api/v1/bills/:id", { preHandler: read }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const v = await withTenant(req.tenantId!, (q) => loadBill(q, p.id));
    if (!v) throw fail(404, "Bill not found");
    return v;
  });

  app.get("/api/v1/bills/:id/html", { preHandler: read }, async (req, reply) => {
    const p = parse(z.object({ id }), req.params);
    const v = await withTenant(req.tenantId!, (q) => loadBill(q, p.id));
    if (!v) throw fail(404, "Bill not found");
    return reply.type("text/html; charset=utf-8").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'").send(renderBillHtml(v));
  });

  // Thermal print. The first print is the original, later ones are marked DUPLICATE.
  app.post("/api/v1/bills/:id/print", { preHandler: bill }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const v = await loadBill(q, p.id);
      if (!v) throw fail(404, "Bill not found");
      const row = (await q.query("SELECT outlet_id FROM bills WHERE id=$1", [p.id])).rows[0];
      const printer = (await q.query("SELECT id, paper_mm FROM printers WHERE outlet_id=$1 AND active ORDER BY (kitchen_section_id IS NULL) DESC, name LIMIT 1", [row.outlet_id])).rows[0];
      if (!printer) throw fail(409, "No printer is set up for this outlet");
      await createPrintJob(q, { tenantId: req.tenantId!, outletId: row.outlet_id, printerId: printer.id, kind: "bill", refId: p.id, title: `Bill ${v.invoiceNo}${v.printCount ? " (duplicate)" : ""}`, data: renderBillEscPos(v, printer.paper_mm) });
      await q.query("UPDATE bills SET print_count=print_count+1 WHERE id=$1", [p.id]);
      await audit(q, req, "bill.printed", p.id, { copy: v.printCount + 1 });
      return row.outlet_id as string;
    });
    await dispatch(req.tenantId!, outletId);
    return { queued: true };
  });

  // Cancel an unpaid bill (wrong items, wrong discount). The number is kept in the series, marked cancelled, and the items can be billed again.
  app.post("/api/v1/bills/:id/cancel", { preHandler: bill }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(200), approvalId: id.optional() }), req.body);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const row = (await q.query("SELECT outlet_id, order_id, status FROM bills WHERE id=$1 FOR UPDATE", [p.id])).rows[0];
      if (!row) throw fail(404, "Bill not found");
      if (row.status !== "issued") throw fail(409, row.status === "paid" ? "This bill is paid. Use a credit note" : `This bill is already ${row.status}`);
      if ((await q.query("SELECT 1 FROM payments WHERE bill_id=$1", [p.id])).rowCount) throw fail(409, "Part of this bill is already paid. Refunds are only possible once the bill is fully paid");
      const approvedBy = await authorizeOrApprove(q, req, { permission: "orders.void", action: "order.void", approvalId: b.approvalId, what: "to cancel an issued bill" });
      await q.query("UPDATE bills SET status='cancelled', cancelled_by=$2, cancel_reason=$3, cancelled_at=now() WHERE id=$1", [p.id, req.user!.id, b.reason]);
      await q.query("UPDATE order_items SET bill_id=NULL WHERE bill_id=$1", [p.id]);
      await q.query("UPDATE orders SET status='open' WHERE id=$1 AND status='billed'", [row.order_id]);
      await audit(q, req, "bill.cancelled", p.id, { reason: b.reason, approvedBy });
      return row.outlet_id as string;
    });
    publish(req.tenantId!, { type: "floor.changed", outletId });
    return { ok: true };
  });

  app.get("/api/v1/outlets/:outletId/bills", { preHandler: bill }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => (await q.query(
      "SELECT id, invoice_no, status, total_paise, issued_at FROM bills WHERE outlet_id=$1 ORDER BY issued_at DESC LIMIT 50", [outletId])).rows);
  });
}
