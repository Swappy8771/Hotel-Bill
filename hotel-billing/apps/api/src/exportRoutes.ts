import type { FastifyInstance } from "fastify";
import { withTenant } from "./db.js";
import { requireAuth, userPermissions } from "./auth.js";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

// Business records a hotel can take with it. Deliberately leaves out secrets: password and PIN hashes, session and agent tokens.
const TABLES = ["outlets", "tenant_config", "kitchen_sections", "categories", "items", "item_variants", "addon_groups", "addons", "item_addon_groups", "outlet_item_overrides",
  "table_sections", "dining_tables", "orders", "order_items", "order_item_addons", "kots", "printers", "business_days", "bills", "bill_lines", "bill_taxes", "credit_notes", "payments", "audit_logs"];

export function registerExportRoutes(app: FastifyInstance) {
  // The owner can download all of the hotel's data at any time (also the exit path when a hotel leaves).
  app.get("/api/v1/export", { preHandler: requireAuth("settings.manage"), config: { rateLimit: { max: process.env.NODE_ENV === "test" ? 1_000_000 : 5, timeWindow: "1 hour" } } }, async (req, reply) => {
    const file = await withTenant(req.tenantId!, async (q) => {
      if (req.user!.role !== "owner" || req.user!.impersonatedBy) throw fail(403, "Only the owner can export the hotel's data");
      void (await userPermissions(q, req.user!.role));
      const out: Record<string, unknown> = {
        format: "hotel-billing-export-1", exportedAt: new Date().toISOString(),
        hotel: (await q.query("SELECT row_to_json(t) AS r FROM (SELECT slug, name, gstin, fssai, address, plan, created_at FROM tenants) t")).rows[0].r,
        users: (await q.query("SELECT COALESCE(json_agg(row_to_json(u)), '[]'::json) AS r FROM (SELECT id, email, full_name, role, active, created_at FROM users ORDER BY created_at) u")).rows[0].r,
      };
      for (const t of TABLES) out[t] = (await q.query(`SELECT COALESCE(json_agg(row_to_json(x)), '[]'::json) AS r FROM "${t}" x`)).rows[0].r;
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity) VALUES ($1,$2,'data.exported','tenant')", [req.tenantId, req.user!.id]);
      return out;
    });
    return reply.type("application/json").header("content-disposition", `attachment; filename="hotel-data-${new Date().toISOString().slice(0, 10)}.json"`).send(JSON.stringify(file));
  });
}
