import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import QRCode from "qrcode";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { getConfig } from "./tenantConfig.js";
import { authorizeOrApprove } from "./authorize.js";
import { idempotent } from "./idempotency.js";
import { publish } from "./realtime.js";
import { financialYear } from "./gst.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();
const paise = z.number().int().min(1).max(100_000_000);

export const openDay = async (q: pg.PoolClient, outletId: string) =>
  (await q.query("SELECT id FROM business_days WHERE outlet_id=$1 AND status='open' FOR SHARE", [outletId])).rows[0]?.id as string | undefined;   // shared lock: closing the day waits for payments in progress

export async function paymentSummary(q: pg.PoolClient, billId: string) {
  const rows = (await q.query(
    "SELECT id, kind, mode, amount_paise, tendered_paise, change_paise, reference, created_at FROM payments WHERE bill_id=$1 ORDER BY created_at, id", [billId])).rows;
  const paid = rows.filter((r) => r.kind === "payment").reduce((a, r) => a + r.amount_paise, 0);
  const total = (await q.query("SELECT total_paise FROM bills WHERE id=$1", [billId])).rows[0].total_paise as number;
  return { totalPaise: total, paidPaise: paid, balancePaise: total - paid,
    payments: rows.map((r) => ({ id: r.id, kind: r.kind, mode: r.mode, amountPaise: r.amount_paise, tenderedPaise: r.tendered_paise, changePaise: r.change_paise, reference: r.reference, at: r.created_at })) };
}

export function registerPaymentRoutes(app: FastifyInstance) {
  const bill = requireAuth("bills.create"), read = requireAuth();
  const key = (req: FastifyRequest) => req.headers["idempotency-key"] as string | undefined;
  const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, entity: string, entityId: string, details: unknown) =>
    q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6)", [req.tenantId, req.user!.id, action, entity, entityId, JSON.stringify(details)]);

  // ---------- Taking payment ----------
  app.post("/api/v1/bills/:id/payments", { preHandler: bill }, async (req, reply) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ mode: z.enum(["cash", "card", "upi"]), amountPaise: paise.optional(), tenderedPaise: paise.optional(), reference: z.string().trim().min(4).max(60).optional() }), req.body);
    if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
    if (b.mode !== "cash" && !b.reference) throw fail(400, b.mode === "card" ? "Enter the card approval code or last 4 digits" : "Enter the UPI transaction reference");

    const out = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, `payment:${p.id}`, key(req), async () => {
      // The bill row is locked, so two payments at the same moment cannot both fit the same balance.
      const bl = (await q.query("SELECT id, outlet_id, order_id, status, total_paise, invoice_no FROM bills WHERE id=$1 FOR UPDATE", [p.id])).rows[0];
      if (!bl) throw fail(404, "Bill not found");
      if (bl.status !== "issued") throw fail(409, bl.status === "paid" ? "This bill is already paid" : `This bill is ${bl.status}`);
      const dayId = await openDay(q, bl.outlet_id);
      if (!dayId) throw fail(409, "Open the day before taking payments");
      const before = await paymentSummary(q, p.id);
      const amount = b.amountPaise ?? before.balancePaise;
      if (amount > before.balancePaise) throw fail(409, `Only ${before.balancePaise} paise is left to pay on this bill`);
      let tendered = amount, change = 0;
      if (b.mode === "cash") {
        tendered = b.tenderedPaise ?? amount;
        if (tendered < amount) throw fail(400, "The cash received is less than the amount being paid");
        change = tendered - amount;
      } else if (b.tenderedPaise !== undefined && b.tenderedPaise !== amount) throw fail(400, "Card and UPI payments are for the exact amount");
      const pay = (await q.query(
        `INSERT INTO payments (tenant_id, outlet_id, bill_id, business_day_id, mode, amount_paise, tendered_paise, change_paise, reference, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [req.tenantId, bl.outlet_id, p.id, dayId, b.mode, amount, tendered, change, b.reference ?? null, req.user!.id])).rows[0].id;
      const paidNow = before.paidPaise + amount, settled = paidNow === bl.total_paise;
      let tableFreed = false;
      if (settled) {
        await q.query("UPDATE bills SET status='paid', paid_at=now() WHERE id=$1", [p.id]);
        // The order is finished when everything is billed and every bill is paid. Its table goes to "cleaning".
        const o = (await q.query("SELECT id, status, table_id FROM orders WHERE id=$1 FOR UPDATE", [bl.order_id])).rows[0];
        const unpaid = (await q.query("SELECT 1 FROM bills WHERE order_id=$1 AND status='issued'", [bl.order_id])).rowCount;
        if (o.status === "billed" && !unpaid) {
          await q.query("UPDATE orders SET status='closed', closed_at=now() WHERE id=$1", [bl.order_id]);
          if (o.table_id) await q.query("UPDATE dining_tables SET cleaning=true WHERE id=$1", [o.table_id]);
          tableFreed = true;
        }
      }
      await audit(q, req, "payment.taken", "bill", p.id, { paymentId: pay, mode: b.mode, amountPaise: amount, changePaise: change, settled });
      return { paymentId: pay, invoiceNo: bl.invoice_no, settled, changePaise: change, tableFreed, outletId: bl.outlet_id as string, ...(await paymentSummary(q, p.id)), status: settled ? "paid" : "issued" };
    }));
    publish(req.tenantId!, { type: "floor.changed", outletId: out.outletId });
    return reply.code(201).send(out);
  });

  app.get("/api/v1/bills/:id/payments", { preHandler: read }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      if (!(await q.query("SELECT 1 FROM bills WHERE id=$1", [p.id])).rowCount) throw fail(404, "Bill not found");
      return paymentSummary(q, p.id);
    });
  });

  // A UPI QR for the amount still due. Staff confirm the payment on their phone and enter the reference.
  // (A payment gateway that confirms automatically needs a provider account: not set up yet.)
  app.get("/api/v1/bills/:id/upi-qr", { preHandler: bill }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      const bl = (await q.query("SELECT invoice_no, status FROM bills WHERE id=$1", [p.id])).rows[0];
      if (!bl) throw fail(404, "Bill not found");
      if (bl.status !== "issued") throw fail(409, "Nothing left to pay on this bill");
      const vpa = String((await getConfig(q))["billing.upi_vpa"] ?? "");
      if (!vpa) throw fail(409, "Add the hotel's UPI ID in Tax and charges first");
      const name = (await q.query("SELECT name FROM tenants")).rows[0].name as string;
      const { balancePaise } = await paymentSummary(q, p.id);
      const amount = `${Math.floor(balancePaise / 100)}.${String(balancePaise % 100).padStart(2, "0")}`;
      const url = `upi://pay?pa=${encodeURIComponent(vpa)}&pn=${encodeURIComponent(name)}&am=${amount}&cu=INR&tn=${encodeURIComponent(`Bill ${bl.invoice_no}`)}`;
      return { upiUrl: url, amountPaise: balancePaise, svg: await QRCode.toString(url, { type: "svg", margin: 1, width: 240 }) };
    });
  });

  // ---------- Refund: credit note for a paid bill ----------
  // Full refund only for now. The credit note reverses every amount of the bill, and the money goes back by the same mode(s) it came in.
  app.post("/api/v1/bills/:id/credit-note", { preHandler: bill }, async (req, reply) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(200), approvalId: id.optional() }), req.body);
    const out = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, `credit-note:${p.id}`, key(req), async () => {
      const bl = (await q.query("SELECT * FROM bills WHERE id=$1 FOR UPDATE", [p.id])).rows[0];
      if (!bl) throw fail(404, "Bill not found");
      if (bl.status !== "paid") throw fail(409, bl.status === "credited" ? "This bill already has a credit note" : bl.status === "issued" ? "This bill is not paid. Cancel it instead" : `This bill is ${bl.status}`);
      const approvedBy = await authorizeOrApprove(q, req, { permission: "bills.refund", action: "bill.refund", approvalId: b.approvalId, what: "to refund a paid bill" });
      const dayId = await openDay(q, bl.outlet_id);
      if (!dayId) throw fail(409, "Open the day before giving a refund");
      const cfg = await getConfig(q);
      const tz = String(cfg["locale.timezone"]);
      const fy = financialYear((await q.query("SELECT (now() AT TIME ZONE $1)::date::text d", [tz])).rows[0].d);
      const n = (await q.query(
        `INSERT INTO invoice_counters (tenant_id, series, fy, last) VALUES ($1,'CN',$2,1) ON CONFLICT (tenant_id, series, fy) DO UPDATE SET last = invoice_counters.last + 1 RETURNING last`, [req.tenantId, fy])).rows[0].last as number;
      const noteNo = `CN/${fy}/${String(n).padStart(6, "0")}`;
      const taxes = (await q.query("SELECT rate_percent, taxable_paise, cgst_paise, sgst_paise FROM bill_taxes WHERE bill_id=$1 ORDER BY rate_percent", [p.id])).rows
        .map((t) => ({ ratePercent: Number(t.rate_percent), taxablePaise: t.taxable_paise, cgstPaise: t.cgst_paise, sgstPaise: t.sgst_paise }));
      const cn = (await q.query(
        `INSERT INTO credit_notes (tenant_id, outlet_id, bill_id, note_no, fy, reason, subtotal_paise, discount_paise, service_charge_paise, packaging_paise, delivery_paise,
           taxable_paise, cgst_paise, sgst_paise, round_off_paise, total_paise, taxes, created_by, approved_by, business_day_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [req.tenantId, bl.outlet_id, p.id, noteNo, fy, b.reason, bl.subtotal_paise, bl.discount_paise, bl.service_charge_paise, bl.packaging_paise, bl.delivery_paise,
         bl.taxable_paise, bl.cgst_paise, bl.sgst_paise, bl.round_off_paise, bl.total_paise, JSON.stringify(taxes), req.user!.id, approvedBy, dayId])).rows[0].id as string;
      const original = (await q.query("SELECT mode, sum(amount_paise)::int amt FROM payments WHERE bill_id=$1 AND kind='payment' GROUP BY mode", [p.id])).rows;
      for (const o of original)
        await q.query(
          `INSERT INTO payments (tenant_id, outlet_id, bill_id, business_day_id, kind, mode, amount_paise, tendered_paise, change_paise, reference, credit_note_id, created_by)
           VALUES ($1,$2,$3,$4,'refund',$5,$6,$6,0,$7,$8,$9)`, [req.tenantId, bl.outlet_id, p.id, dayId, o.mode, o.amt, `Refund ${noteNo}`, cn, req.user!.id]);
      await q.query("UPDATE bills SET status='credited' WHERE id=$1", [p.id]);
      await audit(q, req, "bill.credit_note", "bill", p.id, { noteNo, totalPaise: bl.total_paise, reason: b.reason, approvedBy, refunds: original });
      return { creditNoteId: cn, noteNo, totalPaise: bl.total_paise as number, refunds: original.map((o) => ({ mode: o.mode as string, amountPaise: o.amt as number })), outletId: bl.outlet_id as string };
    }));
    publish(req.tenantId!, { type: "floor.changed", outletId: out.outletId });
    return reply.code(201).send(out);
  });

  // ---------- Table cleaning ----------
  app.post("/api/v1/tables/:id/clean", { preHandler: requireAuth("orders.create") }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const r = await q.query("UPDATE dining_tables SET cleaning=false WHERE id=$1 RETURNING outlet_id", [p.id]);
      if (!r.rowCount) throw fail(404, "Table not found");
      return r.rows[0].outlet_id as string;
    });
    publish(req.tenantId!, { type: "floor.changed", outletId });
    return { ok: true };
  });
}
