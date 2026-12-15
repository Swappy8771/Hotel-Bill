import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { userPermissions } from "./auth.js";
import { consumeApproval } from "./approvals.js";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/**
 * A person with the permission acts directly. Anyone else needs a manager's one-time PIN approval for this exact action.
 * Returns the approving manager's id, or null when the person acted on their own authority.
 */
export async function authorizeOrApprove(q: pg.PoolClient, req: FastifyRequest, o: { permission: string; action: "order.void" | "bill.discount" | "bill.refund"; approvalId?: string; what: string }) {
  if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session");
  if ((await userPermissions(q, req.user!.role)).has(o.permission)) return null;
  if (!o.approvalId) throw fail(403, `A manager approval is needed ${o.what}`);
  const a = (await q.query("SELECT approver_id FROM approvals WHERE id=$1", [o.approvalId])).rows[0];
  if (!a || !(await consumeApproval(q, o.approvalId, o.action, req.user!.id))) throw fail(403, "The approval is invalid, expired or already used");
  return a.approver_id as string;
}
