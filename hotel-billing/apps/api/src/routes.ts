import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "./db.js";
import { login, refresh, logout, requireAuth, userPermissions } from "./auth.js";
import { hashSecret } from "./crypto.js";
import { grantApproval, setPin } from "./approvals.js";
import { PERMISSIONS, ROLES, OWNER_LOCKED } from "./permissions.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export function registerRoutes(app: FastifyInstance) {
  // ---- Auth ----
  app.post("/api/v1/auth/login", { config: { rateLimit: app.loginLimit } }, async (req, reply) => {
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
    const r = await login(req.tenantId!, b.email, b.password);
    if (r.ok) return r.tokens;
    return reply.code(r.reason === "locked" ? 429 : 401).send({ error: r.reason === "locked" ? "Account temporarily locked" : "Invalid email or password" });
  });

  app.post("/api/v1/auth/refresh", async (req, reply) => {
    const b = parse(z.object({ refreshToken: z.string().min(10) }), req.body);
    const t = await refresh(req.tenantId!, b.refreshToken);
    return t ?? reply.code(401).send({ error: "Invalid refresh token" });
  });

  app.post("/api/v1/auth/logout", { preHandler: requireAuth() }, async (req) => {
    await logout(req.tenantId!, req.user!.sessionId);
    return { ok: true };
  });

  app.get("/api/v1/me", { preHandler: requireAuth() }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const u = (await q.query("SELECT id, email, full_name, role FROM users WHERE id=$1", [req.user!.id])).rows[0];
      return { user: u, permissions: [...(await userPermissions(q, u.role))].sort() };
    }));

  // ---- Staff ----
  app.get("/api/v1/users", { preHandler: requireAuth("users.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) =>
      (await q.query("SELECT id, email, full_name, role, active, (pin_hash IS NOT NULL) AS has_pin FROM users ORDER BY created_at")).rows));

  app.post("/api/v1/users", { preHandler: requireAuth("users.manage") }, async (req, reply) => {
    const b = parse(z.object({
      email: z.string().email(), fullName: z.string().min(1), role: z.enum(ROLES), password: z.string().min(8),
    }), req.body);
    if (b.role === "owner" && req.user!.role !== "owner") throw fail(403, "Only an owner can create an owner");
    const hash = await hashSecret(b.password);
    const row = await withTenant(req.tenantId!, async (q) => {
      try {
        const r = await q.query(
          "INSERT INTO users (tenant_id, email, full_name, role, password_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id, email, full_name, role",
          [req.tenantId, b.email.toLowerCase(), b.fullName, b.role, hash]);
        await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'user.created','user',$3,$4)",
          [req.tenantId, req.user!.id, r.rows[0].id, JSON.stringify({ role: b.role })]);
        return r.rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === "23505") throw fail(409, "Email already in use");
        throw e;
      }
    });
    return reply.code(201).send(row);
  });

  app.patch("/api/v1/users/:id", { preHandler: requireAuth("users.manage") }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ role: z.enum(ROLES).optional(), active: z.boolean().optional() }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      const target = (await q.query("SELECT role, active FROM users WHERE id=$1", [id])).rows[0];
      if (!target) throw fail(404, "User not found");
      if ((target.role === "owner" || b.role === "owner") && req.user!.role !== "owner") throw fail(403, "Only an owner can change owners");
      const newRole = b.role ?? target.role, newActive = b.active ?? target.active;
      if (target.role === "owner" && (newRole !== "owner" || !newActive)) {
        const others = (await q.query("SELECT count(*)::int n FROM users WHERE role='owner' AND active AND id<>$1", [id])).rows[0].n;
        if (others === 0) throw fail(409, "The last active owner cannot be demoted or deactivated");
      }
      await q.query("UPDATE users SET role=$2, active=$3 WHERE id=$1", [id, newRole, newActive]);
      if (!newActive) await q.query("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [id]);
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'user.updated','user',$3,$4)",
        [req.tenantId, req.user!.id, id, JSON.stringify(b)]);
      return { ok: true };
    });
  });

  // A user sets their own PIN. Needs the current password.
  app.post("/api/v1/me/pin", { preHandler: requireAuth() }, async (req) => {
    const b = parse(z.object({ pin: z.string() }), req.body);
    if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
    return withTenant(req.tenantId!, async (q) => {
      try { await setPin(q, req.user!.id, b.pin); } catch (e) { throw fail(400, (e as Error).message); }
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action) VALUES ($1,$2,'user.pin_set')", [req.tenantId, req.user!.id]);
      return { ok: true };
    });
  });

  // ---- Roles and permissions ----
  app.get("/api/v1/roles", { preHandler: requireAuth("roles.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const rows = (await q.query("SELECT role, permission FROM role_permissions")).rows;
      const matrix: Record<string, string[]> = Object.fromEntries(ROLES.map((r) => [r, []]));
      for (const r of rows) matrix[r.role]!.push(r.permission);
      return { permissions: PERMISSIONS, matrix };
    }));

  app.put("/api/v1/roles/:role/permissions", { preHandler: requireAuth("roles.manage") }, async (req) => {
    const { role } = parse(z.object({ role: z.enum(ROLES) }), req.params);
    const { permissions } = parse(z.object({ permissions: z.array(z.enum(PERMISSIONS)) }), req.body);
    if (role === "owner") {
      const missing = OWNER_LOCKED.filter((p) => !permissions.includes(p));
      if (missing.length) throw fail(400, `Owner must keep: ${missing.join(", ")}`);
    }
    return withTenant(req.tenantId!, async (q) => {
      await q.query("DELETE FROM role_permissions WHERE role=$1", [role]);
      for (const p of new Set(permissions))
        await q.query("INSERT INTO role_permissions (tenant_id, role, permission) VALUES ($1,$2,$3)", [req.tenantId, role, p]);
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'role.permissions_changed','role',$3,$4)",
        [req.tenantId, req.user!.id, role, JSON.stringify({ permissions })]);
      return { ok: true };
    });
  });

  // ---- Manager approvals (PIN) ----
  app.post("/api/v1/approvals", { preHandler: requireAuth() }, async (req, reply) => {
    const b = parse(z.object({
      approverId: z.string().uuid(), pin: z.string(), action: z.enum(["order.void", "bill.discount", "bill.refund"]),
    }), req.body);
    if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
    const r = await withTenant(req.tenantId!, (q) => grantApproval(q, req.tenantId!, req.user!.id, b.approverId, b.pin, b.action));
    if (r.ok) return r;
    return reply.code(r.reason === "locked" ? 429 : 403).send({ error: r.reason === "locked" ? "Approver PIN temporarily locked" : "Approval denied" });
  });
}
