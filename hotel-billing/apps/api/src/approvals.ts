import type pg from "pg";
import { hashSecret, verifySecret } from "./crypto.js";
import { userPermissions } from "./auth.js";

const APPROVAL_TTL_SECONDS = 120;
const MAX_PIN_FAILED = 5;
const PIN_LOCK_MINUTES = 15;

export const validPin = (pin: string) => /^\d{4,6}$/.test(pin);

export async function setPin(q: pg.PoolClient, userId: string, pin: string) {
  if (!validPin(pin)) throw new Error("PIN must be 4 to 6 digits");
  await q.query("UPDATE users SET pin_hash=$2, pin_failed_attempts=0, pin_locked_until=NULL WHERE id=$1", [userId, await hashSecret(pin)]);
}

/**
 * A staff member asks a manager to approve one specific action (void, discount, refund).
 * Returns an approval id valid once, for one action, for a short time.
 * Returns a result and never throws after a wrong PIN, so the failed-attempt counter is committed.
 */
export async function grantApproval(q: pg.PoolClient, tenantId: string, requestedBy: string, approverId: string, pin: string, action: string):
  Promise<{ ok: true; approvalId: string; expiresInSeconds: number } | { ok: false; reason: "invalid" | "locked" }> {
  const a = (await q.query("SELECT * FROM users WHERE id=$1 AND active", [approverId])).rows[0];
  const locked = a?.pin_locked_until && new Date(a.pin_locked_until) > new Date();
  const good = await verifySecret(pin, a?.pin_hash);
  if (locked) return { ok: false, reason: "locked" };
  const allowed = a && (await userPermissions(q, a.role)).has("approvals.grant");
  if (!a || !allowed || !good) {
    if (a) {
      const failed = a.pin_failed_attempts + 1;
      await q.query("UPDATE users SET pin_failed_attempts=$2, pin_locked_until=$3 WHERE id=$1",
        [a.id, failed >= MAX_PIN_FAILED ? 0 : failed, failed >= MAX_PIN_FAILED ? new Date(Date.now() + PIN_LOCK_MINUTES * 60_000) : null]);
    }
    await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, details) VALUES ($1,$2,'approval.denied','approval',$3)",
      [tenantId, requestedBy, JSON.stringify({ approverId, action })]);
    return { ok: false, reason: "invalid" };
  }
  await q.query("UPDATE users SET pin_failed_attempts=0, pin_locked_until=NULL WHERE id=$1", [a.id]);
  const id = (await q.query(
    "INSERT INTO approvals (tenant_id, approver_id, requested_by, action, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5)) RETURNING id",
    [tenantId, a.id, requestedBy, action, APPROVAL_TTL_SECONDS])).rows[0].id as string;
  await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'approval.granted','approval',$3,$4)",
    [tenantId, requestedBy, id, JSON.stringify({ approverId: a.id, action })]);
  return { ok: true, approvalId: id, expiresInSeconds: APPROVAL_TTL_SECONDS };
}

/** Called by the endpoint that performs the action (void, discount...). Single use and atomic. */
export async function consumeApproval(q: pg.PoolClient, approvalId: string, action: string, requestedBy: string): Promise<boolean> {
  const r = await q.query(
    `UPDATE approvals SET used_at=now()
     WHERE id=$1 AND action=$2 AND requested_by=$3 AND used_at IS NULL AND expires_at > now()`,
    [approvalId, action, requestedBy]);
  return r.rowCount === 1;
}
