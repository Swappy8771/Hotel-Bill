import { SignJWT, jwtVerify } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { hashSecret, verifySecret, sha256, randomToken } from "./crypto.js";
import { withTenant } from "./db.js";
import { DEFAULT_ROLE_PERMISSIONS, type Permission } from "./permissions.js";

const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_DAYS = 30;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error("JWT_SECRET must be set (at least 32 characters)");
  return new TextEncoder().encode(s);
};

declare module "fastify" {
  interface FastifyRequest {
    user?: { id: string; role: string; sessionId: string; impersonatedBy?: string };
    platformUser?: { id: string; role: string };
    isPlatform?: boolean;
  }
}

export type Tokens = { accessToken: string; refreshToken: string; expiresIn: number };

async function issueTokens(q: pg.PoolClient, tenantId: string, user: { id: string; role: string }, sessionId?: string): Promise<Tokens> {
  const refreshToken = randomToken();
  const expires = new Date(Date.now() + REFRESH_TTL_DAYS * 86400_000);
  if (sessionId) {
    await q.query("UPDATE sessions SET refresh_hash=$2, expires_at=$3 WHERE id=$1", [sessionId, sha256(refreshToken), expires]);
  } else {
    sessionId = (await q.query(
      "INSERT INTO sessions (tenant_id, user_id, refresh_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING id",
      [tenantId, user.id, sha256(refreshToken), expires],
    )).rows[0].id as string;
  }
  const accessToken = await signAccessToken(tenantId, user, sessionId);
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS };
}

export async function signAccessToken(
  tenantId: string, user: { id: string; role: string }, sessionId: string,
  opts: { impersonatedBy?: string; ttlSeconds?: number } = {},
) {
  return new SignJWT({ tid: tenantId, role: user.role, sid: sessionId, ...(opts.impersonatedBy ? { imp: opts.impersonatedBy } : {}) })
    .setProtectedHeader({ alg: "HS256" }).setSubject(user.id)
    .setIssuedAt().setExpirationTime(`${opts.ttlSeconds ?? ACCESS_TTL_SECONDS}s`).sign(secret());
}

export const jwtSecret = secret;

/** Returns a result instead of throwing, so failed-attempt counters are committed. */
export async function login(tenantId: string, email: string, password: string):
  Promise<{ ok: true; tokens: Tokens } | { ok: false; reason: "invalid" | "locked" }> {
  return withTenant(tenantId, async (q) => {
    const u = (await q.query("SELECT * FROM users WHERE email=$1", [email.toLowerCase()])).rows[0];
    const locked = u?.locked_until && new Date(u.locked_until) > new Date();
    const good = await verifySecret(password, u?.password_hash);
    if (locked) return { ok: false as const, reason: "locked" as const };
    if (!u || !u.active || !good) {
      if (u) {
        const failed = u.failed_attempts + 1;
        await q.query("UPDATE users SET failed_attempts=$2, locked_until=$3 WHERE id=$1",
          [u.id, failed >= MAX_FAILED ? 0 : failed, failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null]);
      }
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, details) VALUES ($1,$2,'auth.login_failed',$3)",
        [tenantId, u?.id ?? null, JSON.stringify({ email })]);
      return { ok: false as const, reason: "invalid" as const };
    }
    await q.query("UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=$1", [u.id]);
    await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action) VALUES ($1,$2,'auth.login')", [tenantId, u.id]);
    return { ok: true as const, tokens: await issueTokens(q, tenantId, u) };
  });
}

export async function refresh(tenantId: string, refreshToken: string): Promise<Tokens | null> {
  return withTenant(tenantId, async (q) => {
    const s = (await q.query(
      `SELECT s.id, u.id AS uid, u.role, u.active FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.refresh_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now()`, [sha256(refreshToken)])).rows[0];
    if (!s || !s.active) return null;
    return issueTokens(q, tenantId, { id: s.uid, role: s.role }, s.id);   // rotates the refresh token
  });
}

export async function logout(tenantId: string, sessionId: string) {
  await withTenant(tenantId, (q) => q.query("UPDATE sessions SET revoked_at=now() WHERE id=$1", [sessionId]));
}

export async function userPermissions(q: pg.PoolClient, role: string): Promise<Set<string>> {
  return new Set((await q.query("SELECT permission FROM role_permissions WHERE role=$1", [role])).rows.map((r) => r.permission));
}

export type AuthResult = { id: string; role: string; sessionId: string; perms: Set<string>; impersonatedBy?: string };

/** Checks a token for one specific hotel. The token's hotel must equal the hotel being called. */
export async function authenticateToken(token: string, tenantId: string): Promise<AuthResult | null> {
  let claims;
  try { claims = (await jwtVerify(token, secret(), { algorithms: ["HS256"] })).payload; if (claims.aud) return null; }
  catch { return null; }
  if (claims.tid !== tenantId) return null;                // token from another hotel
  return withTenant(tenantId, async (q) => {
    // Role and active state come from the database, so a demotion applies immediately.
    const row = (await q.query(
      `SELECT u.id, u.role, u.active FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL`, [claims.sid, claims.sub])).rows[0];
    if (!row || !row.active) return null;
    return { id: row.id as string, role: row.role as string, sessionId: claims.sid as string,
      perms: await userPermissions(q, row.role), impersonatedBy: claims.imp as string | undefined };
  });
}

/** Route guard. */
export function requireAuth(permission?: Permission) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const deny = (code: number, msg: string) => reply.code(code).send({ error: msg });
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return deny(401, "Not authenticated");
    const a = await authenticateToken(header.slice(7), req.tenantId!);
    if (!a) return deny(401, "Invalid or expired token");
    if (permission && !a.perms.has(permission)) return deny(403, "Not allowed");
    req.user = { id: a.id, role: a.role, sessionId: a.sessionId, impersonatedBy: a.impersonatedBy };
  };
}

export async function seedRolePermissions(q: pg.PoolClient, tenantId: string) {
  for (const [role, perms] of Object.entries(DEFAULT_ROLE_PERMISSIONS))
    for (const p of perms)
      await q.query("INSERT INTO role_permissions (tenant_id, role, permission) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [tenantId, role, p]);
}

export { hashSecret };
