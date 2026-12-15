import { createHash } from "node:crypto";
import type pg from "pg";

export type FlagRow = { key: string; default_enabled: boolean; plans: string[]; rollout_percent: number };

/** Stable 0-99 bucket for a tenant+flag, so gradual rollouts are sticky. */
export function rolloutBucket(tenantId: string, key: string): number {
  const h = createHash("sha256").update(`${tenantId}:${key}`).digest();
  return h.readUInt32BE(0) % 100;
}

/** Order: tenant override, then plan, then rollout percent, then default. Pure, easy to test. */
export function resolveFlag(
  flag: FlagRow, ctx: { tenantId: string; plan: string; override?: boolean },
): boolean {
  if (ctx.override !== undefined) return ctx.override;
  if (flag.plans.includes(ctx.plan)) return true;
  if (flag.rollout_percent > 0 && rolloutBucket(ctx.tenantId, flag.key) < flag.rollout_percent) return true;
  return flag.default_enabled;
}

/** All flags for the current tenant. Call inside withTenant(). */
export async function getFlags(q: pg.PoolClient): Promise<Record<string, boolean>> {
  const t = (await q.query("SELECT id, plan FROM tenants")).rows[0];
  const flags = (await q.query("SELECT * FROM feature_flags")).rows as FlagRow[];
  const overrides = new Map(
    (await q.query("SELECT key, enabled FROM tenant_feature_overrides")).rows.map((r) => [r.key, r.enabled]),
  );
  return Object.fromEntries(
    flags.map((f) => [f.key, resolveFlag(f, { tenantId: t.id, plan: t.plan, override: overrides.get(f.key) })]),
  );
}

export async function isEnabled(q: pg.PoolClient, key: string): Promise<boolean> {
  return (await getFlags(q))[key] ?? false;
}
