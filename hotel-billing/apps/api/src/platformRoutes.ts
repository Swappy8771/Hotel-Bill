import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { getOwnerPool } from "./db.js";
import { platformLogin, requirePlatform, platformAudit } from "./platformAuth.js";
import { createTenant } from "./platform.js";
import { signAccessToken } from "./auth.js";
import { sha256 } from "./crypto.js";
import { backupTenant } from "./tenantData.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const IMPERSONATION_MINUTES = 30;

export function registerPlatformRoutes(app: FastifyInstance) {
  const pool = () => getOwnerPool();

  app.post("/platform/v1/auth/login", { config: { rateLimit: app.loginLimit } }, async (req, reply) => {
    if (!req.isPlatform) return reply.code(404).send({ error: "Not found" });
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1), code: z.string().regex(/^\d{6}$/) }), req.body);
    const r = await platformLogin(b.email, b.password, b.code);
    if (r.ok) return { token: r.token, role: r.role, name: r.name };
    return reply.code(r.reason === "locked" ? 429 : 401).send({ error: r.reason === "locked" ? "Account temporarily locked" : "Invalid credentials" });
  });

  // ---- Tenants ----
  app.get("/platform/v1/tenants", { preHandler: requirePlatform("tenants.read") }, async () =>
    (await pool().query(`
      SELECT t.id, t.slug, t.name, t.status, t.plan, t.gstin, t.created_at,
             (SELECT count(*)::int FROM outlets o WHERE o.tenant_id=t.id) AS outlets,
             (SELECT count(*)::int FROM users u WHERE u.tenant_id=t.id AND u.active) AS users,
             (SELECT max(created_at) FROM audit_logs a WHERE a.tenant_id=t.id) AS last_active
      FROM tenants t WHERE t.status <> 'deleted' ORDER BY t.created_at DESC`)).rows);

  // Onboarding wizard: one call creates the tenant, first outlet, owner, permissions and starting config.
  app.post("/platform/v1/tenants", { preHandler: requirePlatform("tenants.write") }, async (req, reply) => {
    const b = parse(z.object({
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Address: lowercase letters, numbers and dashes"),
      name: z.string().min(2),
      gstin: z.string().regex(GSTIN, "Invalid GSTIN").optional(),
      plan: z.enum(["basic", "pro", "enterprise"]).default("basic"),
      ownerEmail: z.string().email(), ownerName: z.string().min(1), ownerPassword: z.string().min(8),
      config: z.record(z.string(), z.unknown()).optional(),
    }), req.body);
    try {
      const t = await createTenant(b);
      await platformAudit(req.platformUser!.id, "tenant.created", t.id, { slug: b.slug, plan: b.plan });
      return reply.code(201).send(t);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw fail(409, "That address is already taken");
      throw e;
    }
  });

  app.get("/platform/v1/tenants/:id", { preHandler: requirePlatform("tenants.read") }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const t = (await pool().query("SELECT id, slug, name, status, plan, gstin, fssai, address, created_at FROM tenants WHERE id=$1", [id])).rows[0];
    if (!t) throw fail(404, "Tenant not found");
    const users = (await pool().query("SELECT id, email, full_name, role, active FROM users WHERE tenant_id=$1 ORDER BY created_at", [id])).rows;
    const outlets = (await pool().query("SELECT id, name, type FROM outlets WHERE tenant_id=$1 ORDER BY created_at", [id])).rows;
    const flags = (await pool().query(`
      SELECT f.key, f.description, f.plans, o.enabled AS override
      FROM feature_flags f LEFT JOIN tenant_feature_overrides o ON o.key=f.key AND o.tenant_id=$1 ORDER BY f.key`, [id])).rows;
    return { tenant: t, users, outlets, flags };
  });

  app.patch("/platform/v1/tenants/:id", { preHandler: requirePlatform("tenants.write") }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ status: z.enum(["active", "suspended"]).optional(), plan: z.enum(["basic", "pro", "enterprise"]).optional(), name: z.string().min(2).optional() }), req.body);
    const r = await pool().query(
      "UPDATE tenants SET status=COALESCE($2,status), plan=COALESCE($3,plan), name=COALESCE($4,name) WHERE id=$1 AND status<>'deleted'",
      [id, b.status ?? null, b.plan ?? null, b.name ?? null]);
    if (!r.rowCount) throw fail(404, "Tenant not found");
    if (b.status === "suspended")   // suspended hotels are logged out everywhere at once
      await pool().query("UPDATE sessions SET revoked_at=now() WHERE tenant_id=$1 AND revoked_at IS NULL", [id]);
    await platformAudit(req.platformUser!.id, "tenant.updated", id, b);
    await pool().query("INSERT INTO audit_logs (tenant_id, action, entity, entity_id, details) VALUES ($1,'tenant.updated_by_platform','tenant',$2,$3)", [id, id, JSON.stringify(b)]);
    return { ok: true };
  });

  // ---- Feature flags ----
  app.get("/platform/v1/flags", { preHandler: requirePlatform("tenants.read") }, async () =>
    (await pool().query("SELECT * FROM feature_flags ORDER BY key")).rows);

  app.put("/platform/v1/tenants/:id/flags/:key", { preHandler: requirePlatform("flags.write") }, async (req) => {
    const p = parse(z.object({ id: z.string().uuid(), key: z.string() }), req.params);
    const { enabled } = parse(z.object({ enabled: z.boolean().nullable() }), req.body);   // null removes the override
    if (!(await pool().query("SELECT 1 FROM feature_flags WHERE key=$1", [p.key])).rowCount) throw fail(404, "Unknown flag");
    if (enabled === null) await pool().query("DELETE FROM tenant_feature_overrides WHERE tenant_id=$1 AND key=$2", [p.id, p.key]);
    else await pool().query(
      "INSERT INTO tenant_feature_overrides (tenant_id,key,enabled) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,key) DO UPDATE SET enabled=EXCLUDED.enabled",
      [p.id, p.key, enabled]);
    await platformAudit(req.platformUser!.id, "flag.override", p.id, { key: p.key, enabled });
    await pool().query("INSERT INTO audit_logs (tenant_id, action, entity, entity_id, details) VALUES ($1,'flag.override','feature_flag',$2,$3)", [p.id, p.key, JSON.stringify({ enabled })]);
    return { ok: true };
  });

  // ---- GST rate table: append-only, effective-dated. Past rates are never edited. ----
  app.get("/platform/v1/gst-rates", { preHandler: requirePlatform("tenants.read") }, async () =>
    (await pool().query("SELECT code, rate_percent, effective_from FROM gst_rates ORDER BY code, effective_from DESC")).rows);

  app.post("/platform/v1/gst-rates", { preHandler: requirePlatform("gst.write") }, async (req, reply) => {
    const b = parse(z.object({
      code: z.string().regex(/^[A-Z0-9_]{2,40}$/), ratePercent: z.number().min(0).max(100),
      effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }), req.body);
    if (new Date(b.effectiveFrom) <= new Date(new Date().toDateString()))
      throw fail(400, "A new rate must start from a future date, so existing bills are unaffected");
    try {
      await pool().query("INSERT INTO gst_rates (code, rate_percent, effective_from) VALUES ($1,$2,$3)", [b.code, b.ratePercent, b.effectiveFrom]);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw fail(409, "A rate for this code and date already exists");
      throw e;
    }
    await platformAudit(req.platformUser!.id, "gst_rate.added", null, b);
    return reply.code(201).send({ ok: true });
  });

  // ---- Support: impersonation (time-limited, reason required, audited on both sides) ----
  app.post("/platform/v1/tenants/:id/impersonate", { preHandler: requirePlatform("impersonate") }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ userId: z.string().uuid().optional(), reason: z.string().trim().min(10, "Give a reason of at least 10 characters") }), req.body);
    const t = (await pool().query("SELECT id, slug, status FROM tenants WHERE id=$1", [id])).rows[0];
    if (!t || t.status !== "active") throw fail(404, "Tenant not found or not active");
    const u = (await pool().query(
      b.userId ? "SELECT id, role FROM users WHERE tenant_id=$1 AND id=$2 AND active"
               : "SELECT id, role FROM users WHERE tenant_id=$1 AND role='owner' AND active ORDER BY created_at LIMIT 1",
      b.userId ? [id, b.userId] : [id])).rows[0];
    if (!u) throw fail(404, "User not found");
    const s = (await pool().query(
      "INSERT INTO sessions (tenant_id, user_id, refresh_hash, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4)) RETURNING id",
      [id, u.id, sha256(randomBytes(32).toString("hex")), IMPERSONATION_MINUTES])).rows[0];
    const token = await signAccessToken(id, u, s.id, { impersonatedBy: req.platformUser!.id, ttlSeconds: IMPERSONATION_MINUTES * 60 });
    await platformAudit(req.platformUser!.id, "impersonation.started", id, { userId: u.id, reason: b.reason });
    await pool().query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'support.impersonation','user',$3,$4)",
      [id, u.id, u.id, JSON.stringify({ platformUserId: req.platformUser!.id, reason: b.reason })]);
    return { token, url: `http://${t.slug}.${process.env.BASE_DOMAIN ?? "localhost"}`, expiresInMinutes: IMPERSONATION_MINUTES };
  });

  // A full backup of one hotel (all its data, including password hashes). Restore is deliberately command-line only (npm run tenant-restore).
  app.post("/platform/v1/tenants/:id/backup", { preHandler: requirePlatform("tenants.write"), config: { rateLimit: { max: process.env.NODE_ENV === "test" ? 1_000_000 : 10, timeWindow: "1 hour" } } }, async (req, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    let snap; try { snap = await backupTenant(pool(), id); } catch (e) { throw fail(404, (e as Error).message); }
    await platformAudit(req.platformUser!.id, "tenant.backup_downloaded", id, { rows: Object.values(snap.tables).reduce((a, r) => a + r.length, 0) });
    return reply.type("application/json").header("content-disposition", `attachment; filename="backup-${id}.json"`).send(JSON.stringify(snap));
  });

  app.get("/platform/v1/audit", { preHandler: requirePlatform("tenants.read") }, async () =>
    (await pool().query("SELECT id, actor_id, action, tenant_id, details, created_at FROM platform_audit_logs ORDER BY id DESC LIMIT 100")).rows);
}
