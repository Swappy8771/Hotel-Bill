import type pg from "pg";

// Per-hotel backup and restore. PLATFORM tools: they use the owner connection and must never be reachable from a hotel's own routes.
// A backup is one hotel's rows from every table that has a tenant_id, taken in a single consistent snapshot.

export type Snapshot = { format: 1; takenAt: string; schemaVersion: string; tenant: Record<string, unknown>; tables: Record<string, Record<string, unknown>[]> };

export async function tenantTables(c: pg.PoolClient): Promise<string[]> {
  return (await c.query(
    `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r' AND EXISTS (SELECT 1 FROM information_schema.columns k WHERE k.table_schema='public' AND k.table_name=c.relname AND k.column_name='tenant_id')
     ORDER BY c.relname`)).rows.map((r) => r.t as string);
}
const schemaVersion = async (c: pg.PoolClient) => (await c.query("SELECT max(name) v FROM schema_migrations")).rows[0].v as string;
const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;

export async function backupTenant(pool: pg.Pool, tenantId: string): Promise<Snapshot> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");   // one consistent view across all tables
    const tenant = (await c.query("SELECT row_to_json(t) AS r FROM tenants t WHERE id=$1", [tenantId])).rows[0]?.r;
    if (!tenant) throw new Error("Tenant not found");
    const tables: Snapshot["tables"] = {};
    for (const t of await tenantTables(c))
      tables[t] = (await c.query(`SELECT COALESCE(json_agg(row_to_json(x)), '[]'::json) AS rows FROM ${quote(t)} x WHERE tenant_id=$1`, [tenantId])).rows[0].rows;
    const snap: Snapshot = { format: 1, takenAt: new Date().toISOString(), schemaVersion: await schemaVersion(c), tenant, tables };
    await c.query("COMMIT");
    return snap;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

/**
 * Puts one hotel's data back exactly as it was in the snapshot. Other hotels are not touched.
 * Needs a database role allowed to set session_replication_role (so foreign keys and the append-only triggers do not block the reload).
 * All or nothing: any error rolls everything back.
 */
export async function restoreTenant(pool: pg.Pool, tenantId: string, snap: Snapshot): Promise<{ tables: number; rows: number }> {
  if (snap.format !== 1) throw new Error("Unknown backup format");
  if ((snap.tenant as { id?: string }).id !== tenantId) throw new Error("This backup belongs to a different hotel");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if ((await schemaVersion(c)) !== snap.schemaVersion) throw new Error(`The backup is from schema ${snap.schemaVersion} but the database is on ${await schemaVersion(c)}. Restore into the same version.`);
    const known = new Set(await tenantTables(c));
    for (const t of Object.keys(snap.tables)) if (!known.has(t)) throw new Error(`The backup has an unknown table: ${t}`);
    await c.query("SET LOCAL session_replication_role = replica");
    let rows = 0;
    for (const t of known) await c.query(`DELETE FROM ${quote(t)} WHERE tenant_id=$1`, [tenantId]);
    for (const t of known) {
      const data = snap.tables[t] ?? [];
      if (!data.length) continue;
      await c.query(`INSERT INTO ${quote(t)} OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_recordset(null::${quote(t)}, $1::json)`, [JSON.stringify(data)]);
      rows += data.length;
    }
    // identity counters must stay ahead of every id in the table, including other hotels' rows
    for (const r of (await c.query(
      `SELECT c.relname t, a.attname col FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND a.attidentity <> '' AND NOT a.attisdropped`)).rows)
      await c.query(`SELECT setval(pg_get_serial_sequence('${quote(r.t)}', '${r.col}'), GREATEST((SELECT COALESCE(max(${quote(r.col)}),1) FROM ${quote(r.t)}), 1))`);
    const tn = snap.tenant as Record<string, unknown>;
    await c.query("UPDATE tenants SET name=$2, plan=$3, gstin=$4, fssai=$5, address=$6 WHERE id=$1", [tenantId, tn.name, tn.plan, tn.gstin, tn.fssai, tn.address]);
    await c.query("COMMIT");
    return { tables: known.size, rows };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
