import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { getFlags } from "./flags.js";
import { CONFIG_DEFAULTS, getConfig, setConfig } from "./tenantConfig.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const OUTLET_TYPES = ["restaurant", "bar", "room_service", "banquet", "takeaway"] as const;

export function registerHotelAdminRoutes(app: FastifyInstance) {
  app.get("/api/v1/dashboard", { preHandler: requireAuth() }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const t = (await q.query("SELECT name, plan FROM tenants")).rows[0];
      const n = async (sql: string) => (await q.query(sql)).rows[0].n as number;
      const flags = await getFlags(q);
      return {
        name: t.name, plan: t.plan,
        outlets: await n("SELECT count(*)::int n FROM outlets"),
        staff: await n("SELECT count(*)::int n FROM users WHERE active"),
        modules: Object.keys(flags).filter((k) => flags[k]),
        // Sales, running tables and top items arrive with the ordering and billing sprints.
        sales: null,
      };
    }));

  // ---- Business profile ----
  app.get("/api/v1/business", { preHandler: requireAuth("settings.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query("SELECT name, gstin, fssai, address FROM tenants")).rows[0]));

  app.put("/api/v1/business", { preHandler: requireAuth("settings.manage") }, async (req) => {
    const b = parse(z.object({
      name: z.string().min(2), gstin: z.string().regex(GSTIN, "Invalid GSTIN").nullable().optional(),
      fssai: z.string().regex(/^\d{14}$/, "FSSAI number is 14 digits").nullable().optional(), address: z.string().max(500).nullable().optional(),
    }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      await q.query("UPDATE tenants SET name=$1, gstin=$2, fssai=$3, address=$4", [b.name, b.gstin ?? null, b.fssai ?? null, b.address ?? null]);
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, details) VALUES ($1,$2,'business.updated','tenant',$3)",
        [req.tenantId, req.user!.id, JSON.stringify(b)]);
      return { ok: true };
    });
  });

  // ---- Outlets ----
  app.get("/api/v1/outlets", { preHandler: requireAuth() }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query("SELECT id, name, type FROM outlets ORDER BY created_at")).rows));

  app.post("/api/v1/outlets", { preHandler: requireAuth("settings.manage") }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().min(1), type: z.enum(OUTLET_TYPES) }), req.body);
    const row = await withTenant(req.tenantId!, async (q) => {
      const r = (await q.query("INSERT INTO outlets (tenant_id, name, type) VALUES ($1,$2,$3) RETURNING id, name, type", [req.tenantId, b.name, b.type])).rows[0];
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'outlet.created','outlet',$3,$4)",
        [req.tenantId, req.user!.id, r.id, JSON.stringify(b)]);
      return r;
    });
    return reply.code(201).send(row);
  });

  app.patch("/api/v1/outlets/:id", { preHandler: requireAuth("settings.manage") }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ name: z.string().min(1).optional(), type: z.enum(OUTLET_TYPES).optional() }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      const r = await q.query("UPDATE outlets SET name=COALESCE($2,name), type=COALESCE($3,type) WHERE id=$1", [id, b.name ?? null, b.type ?? null]);
      if (!r.rowCount) throw fail(404, "Outlet not found");
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'outlet.updated','outlet',$3,$4)",
        [req.tenantId, req.user!.id, id, JSON.stringify(b)]);
      return { ok: true };
    });
  });

  // ---- Tax and charges settings ----
  app.get("/api/v1/settings", { preHandler: requireAuth("settings.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) => ({ values: await getConfig(q), keys: Object.keys(CONFIG_DEFAULTS) })));

  app.put("/api/v1/settings/:key", { preHandler: requireAuth("settings.manage") }, async (req) => {
    const { key } = parse(z.object({ key: z.string() }), req.params);
    const { value } = parse(z.object({ value: z.union([z.string(), z.number(), z.boolean()]) }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      try { await setConfig(q, req.tenantId!, req.user!.id, key, value); } catch (e) { throw fail(400, (e as Error).message); }
      return { ok: true };
    });
  });

  // Rates in force today. Hotels pick from these; only the Super Admin can change them.
  app.get("/api/v1/gst-rates", { preHandler: requireAuth() }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query(`
      SELECT DISTINCT ON (code) code, rate_percent, effective_from FROM gst_rates
      WHERE effective_from <= current_date ORDER BY code, effective_from DESC`)).rows));

  app.get("/api/v1/audit", { preHandler: requireAuth("settings.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query(
      "SELECT id, actor_id, action, entity, details, created_at FROM audit_logs ORDER BY id DESC LIMIT 100")).rows));
}
