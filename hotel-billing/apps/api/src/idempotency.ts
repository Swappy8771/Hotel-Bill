import type pg from "pg";

/**
 * Makes a write safe to retry. The client sends an Idempotency-Key header (any unique id it makes up,
 * e.g. a UUID, reused when it retries). The same key returns the first result and does nothing twice.
 * Runs inside the request's transaction, so a failed request leaves no key behind and can be retried.
 */
export async function idempotent<T>(q: pg.PoolClient, tenantId: string, scope: string, key: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  if (key.length < 8 || key.length > 100) throw Object.assign(new Error("Idempotency-Key must be 8 to 100 characters"), { statusCode: 400 });
  const k = `${scope}:${key}`;
  // A concurrent duplicate waits here until the first request finishes, then sees the stored result.
  const inserted = await q.query("INSERT INTO idempotency_keys (tenant_id, key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING key", [tenantId, k]);
  if (!inserted.rowCount) {
    const r = (await q.query("SELECT response FROM idempotency_keys WHERE key=$1", [k])).rows[0];
    if (r?.response != null) return r.response as T;
    throw Object.assign(new Error("A request with this key is still being processed"), { statusCode: 409 });
  }
  const result = await fn();
  await q.query("UPDATE idempotency_keys SET response=$2 WHERE key=$1", [k, JSON.stringify(result)]);
  return result;
}
