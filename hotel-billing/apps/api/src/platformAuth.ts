import { SignJWT, jwtVerify } from "jose";
import { authenticator } from "otplib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getOwnerPool } from "./db.js";
import { hashSecret, verifySecret } from "./crypto.js";
import { jwtSecret } from "./auth.js";

export const PLATFORM_ROLES = ["super_admin", "support", "finance"] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];
export type PlatformPermission = "tenants.read" | "tenants.write" | "flags.write" | "gst.write" | "impersonate";

const PLATFORM_PERMS: Record<PlatformRole, PlatformPermission[]> = {
  super_admin: ["tenants.read", "tenants.write", "flags.write", "gst.write", "impersonate"],
  support: ["tenants.read", "impersonate"],
  finance: ["tenants.read"],
};

const SESSION_MINUTES = 30;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export async function platformAudit(actorId: string | null, action: string, tenantId: string | null, details?: unknown) {
  await getOwnerPool().query("INSERT INTO platform_audit_logs (actor_id, action, tenant_id, details) VALUES ($1,$2,$3,$4)",
    [actorId, action, tenantId, details ? JSON.stringify(details) : null]);
}

/** Creates a platform account. Returns the 2FA secret once, to be shown to the person only. */
export async function createPlatformUser(input: { email: string; fullName: string; role: PlatformRole; password: string }) {
  if (input.password.length < 12) throw new Error("Platform passwords must be at least 12 characters");
  const secret = authenticator.generateSecret();
  await getOwnerPool().query(
    "INSERT INTO platform_users (email, full_name, role, password_hash, totp_secret) VALUES ($1,$2,$3,$4,$5)",
    [input.email.toLowerCase(), input.fullName, input.role, await hashSecret(input.password), secret]);
  return { totpSecret: secret, otpauthUrl: authenticator.keyuri(input.email, "HotelBilling Admin", secret) };
}

export async function platformLogin(email: string, password: string, code: string):
  Promise<{ ok: true; token: string; role: PlatformRole; name: string } | { ok: false; reason: "invalid" | "locked" }> {
  const pool = getOwnerPool();
  const u = (await pool.query("SELECT * FROM platform_users WHERE email=$1", [email.toLowerCase()])).rows[0];
  const locked = u?.locked_until && new Date(u.locked_until) > new Date();
  const passOk = await verifySecret(password, u?.password_hash);
  // Password AND 2FA code are always both checked; the error never says which one was wrong.
  const codeOk = !!u && authenticator.check(code, u.totp_secret);
  if (locked) return { ok: false, reason: "locked" };
  if (!u || !u.active || !passOk || !codeOk) {
    if (u) {
      const failed = u.failed_attempts + 1;
      await pool.query("UPDATE platform_users SET failed_attempts=$2, locked_until=$3 WHERE id=$1",
        [u.id, failed >= MAX_FAILED ? 0 : failed, failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null]);
    }
    await platformAudit(u?.id ?? null, "platform.login_failed", null, { email });
    return { ok: false, reason: "invalid" };
  }
  await pool.query("UPDATE platform_users SET failed_attempts=0, locked_until=NULL WHERE id=$1", [u.id]);
  await platformAudit(u.id, "platform.login", null);
  const token = await new SignJWT({ role: u.role }).setProtectedHeader({ alg: "HS256" })
    .setAudience("platform").setSubject(u.id).setIssuedAt().setExpirationTime(`${SESSION_MINUTES}m`).sign(jwtSecret());
  return { ok: true, token, role: u.role, name: u.full_name };
}

export function requirePlatform(permission?: PlatformPermission) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const deny = (code: number, msg: string) => reply.code(code).send({ error: msg });
    if (!req.isPlatform) return deny(404, "Not found");
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return deny(401, "Not authenticated");
    let claims;
    try { claims = (await jwtVerify(h.slice(7), jwtSecret(), { algorithms: ["HS256"], audience: "platform" })).payload; }
    catch { return deny(401, "Invalid or expired token"); }
    const u = (await getOwnerPool().query("SELECT id, role, active FROM platform_users WHERE id=$1", [claims.sub])).rows[0];
    if (!u || !u.active) return deny(401, "Account disabled");
    if (permission && !PLATFORM_PERMS[u.role as PlatformRole].includes(permission)) return deny(403, "Not allowed");
    req.platformUser = { id: u.id, role: u.role };
  };
}
