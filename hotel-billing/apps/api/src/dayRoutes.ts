import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { buildDayReport, renderDayReport } from "./dayReport.js";
import { createPrintJob, dispatch } from "./printing.js";
import { publish } from "./realtime.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();

export function registerDayRoutes(app: FastifyInstance) {
  const open = requireAuth("day.open"), close = requireAuth("day.close"), read = requireAuth("bills.create");
  const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, dayId: string, details: unknown) =>
    q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,'business_day',$4,$5)", [req.tenantId, req.user!.id, action, dayId, JSON.stringify(details)]);

  // The open day (if any) with its running totals, and the last closed day.
  app.get("/api/v1/outlets/:outletId/day", { preHandler: read }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      const d = (await q.query("SELECT id, opened_at, opening_float_paise FROM business_days WHERE outlet_id=$1 AND status='open'", [outletId])).rows[0];
      const last = (await q.query("SELECT id, opened_at, closed_at, variance_paise FROM business_days WHERE outlet_id=$1 AND status='closed' ORDER BY closed_at DESC LIMIT 1", [outletId])).rows[0] ?? null;
      if (!d) return { open: null, last };
      const r = await buildDayReport(q, d.id);
      const unpaid = (await q.query("SELECT count(*)::int n FROM bills WHERE outlet_id=$1 AND status='issued'", [outletId])).rows[0].n;
      const openOrders = (await q.query("SELECT count(*)::int n FROM orders WHERE outlet_id=$1 AND status='open'", [outletId])).rows[0].n;
      // The expected cash is not shown here, so the cashier counts the drawer without being told the answer.
      return { open: { id: d.id, openedAt: d.opened_at, openingFloatPaise: d.opening_float_paise, bills: r.sales.bills, collected: r.collected, unpaidBills: unpaid, openOrders }, last };
    });
  });

  app.post("/api/v1/outlets/:outletId/day/open", { preHandler: open }, async (req, reply) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object({ openingFloatPaise: z.number().int().min(0).max(100_000_000) }), req.body);
    if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
    try {
      const day = await withTenant(req.tenantId!, async (q) => {
        const d = (await q.query("INSERT INTO business_days (tenant_id, outlet_id, opened_by, opening_float_paise) VALUES ($1,$2,$3,$4) RETURNING id, opened_at", [req.tenantId, outletId, req.user!.id, b.openingFloatPaise])).rows[0];
        await audit(q, req, "day.opened", d.id, b); return d;
      });
      return reply.code(201).send({ id: day.id, openedAt: day.opened_at });
    } catch (e) { const c = (e as { code?: string }).code; throw c === "23505" ? fail(409, "The day is already open") : c === "23503" ? fail(404, "Outlet not found") : e; }
  });

  app.post("/api/v1/outlets/:outletId/day/close", { preHandler: close }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object({ countedCashPaise: z.number().int().min(0).max(1_000_000_000), note: z.string().trim().max(300).optional() }), req.body);
    if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
    return withTenant(req.tenantId!, async (q) => {
      const d = (await q.query("SELECT id FROM business_days WHERE outlet_id=$1 AND status='open' FOR UPDATE", [outletId])).rows[0];
      if (!d) throw fail(409, "The day is not open");
      const unpaid = (await q.query("SELECT invoice_no FROM bills WHERE outlet_id=$1 AND status='issued' ORDER BY invoice_no LIMIT 5", [outletId])).rows;
      if (unpaid.length) throw fail(409, `Unpaid bills: ${unpaid.map((r) => r.invoice_no).join(", ")}. Take payment or cancel them before closing`);
      const openOrders = (await q.query("SELECT count(*)::int n FROM orders WHERE outlet_id=$1 AND status='open'", [outletId])).rows[0].n;
      if (openOrders) throw fail(409, `${openOrders} order(s) are still open. Bill or cancel them before closing`);
      const closing = { at: new Date(), byName: (await q.query("SELECT full_name FROM users WHERE id=$1", [req.user!.id])).rows[0].full_name as string };
      const report = await buildDayReport(q, d.id, { cashPaise: b.countedCashPaise, note: b.note ?? null }, closing);
      if (report.cash.variancePaise !== 0 && !b.note) throw fail(400, `The drawer is ${report.cash.variancePaise! < 0 ? "short" : "over"} by ${Math.abs(report.cash.variancePaise!)} paise. Add a note to explain`);
      // One statement closes the day and freezes the report. After this the database refuses any change to the row.
      await q.query(
        `UPDATE business_days SET status='closed', closed_at=$7, closed_by=$2, counted_cash_paise=$3, expected_cash_paise=$4, variance_paise=$5, note=$6, report=$8 WHERE id=$1`,
        [d.id, req.user!.id, b.countedCashPaise, report.cash.expectedPaise, report.cash.variancePaise, b.note ?? null, closing.at, JSON.stringify(report)]);
      await audit(q, req, "day.closed", d.id, { countedCashPaise: b.countedCashPaise, expectedPaise: report.cash.expectedPaise, variancePaise: report.cash.variancePaise, note: b.note });
      return { id: d.id, report };
    });
  });

  app.get("/api/v1/outlets/:outletId/days", { preHandler: close }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => (await q.query(
      "SELECT id, opened_at, closed_at, variance_paise, status FROM business_days WHERE outlet_id=$1 ORDER BY opened_at DESC LIMIT 60", [outletId])).rows);
  });

  app.get("/api/v1/days/:id/report", { preHandler: close }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      const d = (await q.query("SELECT status, report FROM business_days WHERE id=$1", [p.id])).rows[0];
      if (!d) throw fail(404, "Day not found");
      return d.status === "closed" && d.report ? d.report : buildDayReport(q, p.id);
    });
  });

  app.post("/api/v1/days/:id/print", { preHandler: close }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const d = (await q.query("SELECT outlet_id, status, report FROM business_days WHERE id=$1", [p.id])).rows[0];
      if (!d) throw fail(404, "Day not found");
      if (d.status !== "closed") throw fail(409, "Close the day first");
      const printer = (await q.query("SELECT id, paper_mm FROM printers WHERE outlet_id=$1 AND active ORDER BY (kitchen_section_id IS NULL) DESC, name LIMIT 1", [d.outlet_id])).rows[0];
      if (!printer) throw fail(409, "No printer is set up for this outlet");
      await createPrintJob(q, { tenantId: req.tenantId!, outletId: d.outlet_id, printerId: printer.id, kind: "report", refId: p.id, title: "Day-end report", data: renderDayReport(d.report, printer.paper_mm) });
      return d.outlet_id as string;
    });
    await dispatch(req.tenantId!, outletId);
    publish(req.tenantId!, { type: "floor.changed", outletId });
    return { queued: true };
  });
}
