// Usage:
//   npm run tenant-backup  -- <slug> <file.json>
//   npm run tenant-restore -- <slug> <file.json> --yes
// A restore first saves a "before" backup next to the file, so a mistaken restore can itself be undone.
import { readFileSync, writeFileSync } from "node:fs";
import { getOwnerPool, closePools } from "./db.js";
import { backupTenant, restoreTenant, type Snapshot } from "./tenantData.js";

const [cmd, slug, file, flag] = process.argv.slice(2);
async function main() {
  if (!cmd || !slug || !file || !["backup", "restore"].includes(cmd)) throw new Error("Usage: tenant-backup <slug> <file> | tenant-restore <slug> <file> --yes");
  const pool = getOwnerPool();
  const t = (await pool.query("SELECT id FROM tenants WHERE slug=$1", [slug])).rows[0];
  if (!t) throw new Error(`No hotel with address "${slug}"`);
  if (cmd === "backup") {
    const snap = await backupTenant(pool, t.id);
    writeFileSync(file, JSON.stringify(snap), { mode: 0o600 });     // contains password hashes: owner-readable only
    console.log(`Backed up ${slug}: ${Object.values(snap.tables).reduce((a, r) => a + r.length, 0)} rows in ${Object.keys(snap.tables).length} tables -> ${file}`);
    return;
  }
  if (flag !== "--yes") throw new Error("A restore replaces the hotel's current data. Add --yes to confirm.");
  const snap = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  const before = `${file}.before-restore-${Date.now()}.json`;
  writeFileSync(before, JSON.stringify(await backupTenant(pool, t.id)), { mode: 0o600 });
  console.log(`Saved the current data first: ${before}`);
  const r = await restoreTenant(pool, t.id, snap);
  console.log(`Restored ${slug}: ${r.rows} rows in ${r.tables} tables, from the backup taken ${snap.takenAt}`);
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(closePools);
