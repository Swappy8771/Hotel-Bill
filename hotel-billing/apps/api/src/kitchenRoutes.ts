import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth, userPermissions } from "./auth.js";
import { publish } from "./realtime.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();
const NEXT: Record<string, string> = { new: "preparing", preparing: "ready", ready: "served" };

export function registerKitchenRoutes(app: FastifyInstance) {
  // Active tickets for the kitchen screen. Waiters can see them too, to know when food is ready.
  app.get("/api/v1/kitchen", { preHandler: requireAuth() }, async (req) => {
    const b = parse(z.object({ outletId: id, section: z.string().optional() }), req.query);
    return withTenant(req.tenantId!, async (q) => {
      const perms = await userPermissions(q, req.user!.role);
      if (!perms.has("kitchen.update") && !perms.has("orders.create")) throw fail(403, "Not allowed");
      const rows = (await q.query(
        `SELECT k.id, k.kot_no, k.kind, k.section, k.status, k.lines, k.created_at, o.type, o.token_no, t.number AS table_number
         FROM kots k JOIN orders o ON o.id=k.order_id LEFT JOIN dining_tables t ON t.id=o.table_id
         WHERE k.outlet_id=$1 AND k.status <> 'served' AND ($2::text IS NULL OR k.section=$2) ORDER BY k.created_at`, [b.outletId, b.section ?? null])).rows;
      return rows.map((r) => ({ id: r.id, kotNo: r.kot_no, kind: r.kind, section: r.section, status: r.status, lines: r.lines, createdAt: r.created_at,
        where: r.type === "dine_in" ? `Table ${r.table_number}` : `${r.type === "delivery" ? "Delivery" : "Takeaway"} #${r.token_no}` }));
    });
  });

  // new -> preparing -> ready -> served. The kitchen moves tickets to ready; a waiter may mark them served.
  app.patch("/api/v1/kots/:id/status", { preHandler: requireAuth() }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const { status } = parse(z.object({ status: z.enum(["preparing", "ready", "served"]) }), req.body);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const perms = await userPermissions(q, req.user!.role);
      const kitchen = perms.has("kitchen.update");
      if (!kitchen && !(perms.has("orders.create") && status === "served")) throw fail(403, "Not allowed");
      const k = (await q.query("SELECT outlet_id, status FROM kots WHERE id=$1 FOR UPDATE", [p.id])).rows[0];
      if (!k) throw fail(404, "Ticket not found");
      if (NEXT[k.status] !== status && !(kitchen && status === "served")) throw fail(409, `A ${k.status} ticket cannot become ${status}`);
      await q.query("UPDATE kots SET status=$2, updated_at=now() WHERE id=$1", [p.id, status]);
      return k.outlet_id as string;
    });
    publish(req.tenantId!, { type: "kitchen.changed", outletId });
    return { ok: true };
  });

  // Managers who can approve a void, for the PIN prompt.
  app.get("/api/v1/approvers", { preHandler: requireAuth() }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query(
      `SELECT u.id, u.full_name, u.role, (u.pin_hash IS NOT NULL) AS has_pin FROM users u
       WHERE u.active AND EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role=u.role AND rp.permission='approvals.grant') ORDER BY u.full_name`)).rows));
}
