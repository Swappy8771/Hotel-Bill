import pg from "pg";
import { config } from "./config.js";

// App pool: subject to row level security. Used for every tenant request.
// Owner pool: bypasses RLS. Platform (Super Admin) code and migrations ONLY.
let appPool: pg.Pool | undefined;
let ownerPool: pg.Pool | undefined;

export const getAppPool = () => (appPool ??= new pg.Pool({ connectionString: config.appUrl(), max: 10 }));
export const getOwnerPool = () => (ownerPool ??= new pg.Pool({ connectionString: config.ownerUrl(), max: 4 }));

export async function closePools() {
  await Promise.all([appPool?.end(), ownerPool?.end()]);
  appPool = ownerPool = undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run work as one tenant. The tenant id is set transaction-local, so it can never
 * leak to another request using the same pooled connection.
 * This is the ONLY way tenant code should touch the database.
 */
export async function withTenant<T>(tenantId: string, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error("Invalid tenant id");
  const client = await getAppPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
