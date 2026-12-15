import type pg from "pg";
import { getConfig } from "./tenantConfig.js";
import { renderKot, type KotLine } from "./escpos.js";
import { createPrintJob, findPrinter } from "./printing.js";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const DEFAULT_SECTION = "Kitchen";

async function nextKotNo(q: pg.PoolClient, tenantId: string, outletId: string) {
  const tz = String((await getConfig(q))["locale.timezone"]);
  return (await q.query(
    `INSERT INTO kot_counters (tenant_id, outlet_id, day, last) VALUES ($1,$2,(now() AT TIME ZONE $3)::date,1)
     ON CONFLICT (tenant_id, outlet_id, day) DO UPDATE SET last = kot_counters.last + 1 RETURNING last`, [tenantId, outletId, tz])).rows[0].last as number;
}

type LineRow = { id: string; name: string; variant_name: string | null; qty: number; note: string | null; kitchen_section: string | null };

async function toKotLines(q: pg.PoolClient, rows: LineRow[]): Promise<KotLine[]> {
  const addons = (await q.query("SELECT order_item_id, name FROM order_item_addons WHERE order_item_id = ANY($1::uuid[])", [rows.map((r) => r.id)])).rows;
  return rows.map((l) => ({ qty: l.qty, name: l.name, variant: l.variant_name, note: l.note, addons: addons.filter((a) => a.order_item_id === l.id).map((a) => a.name) }));
}

/** Creates one ticket for a kitchen section, plus a print job when a printer is set up for that section. */
async function makeTicket(q: pg.PoolClient, o: { tenantId: string; outletId: string; orderId: string; userId: string; kind: "order" | "void"; section: string; rows: LineRow[]; reason?: string }) {
  const lines = await toKotLines(q, o.rows);
  const kotNo = await nextKotNo(q, o.tenantId, o.outletId);
  const kot = (await q.query(
    "INSERT INTO kots (tenant_id, outlet_id, order_id, kot_no, kind, section, lines, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at",
    [o.tenantId, o.outletId, o.orderId, kotNo, o.kind, o.section, JSON.stringify(lines), o.userId])).rows[0];
  const ord = (await q.query(
    `SELECT o.type, o.token_no, t.number, u.full_name AS captain, ou.name AS outlet FROM orders o LEFT JOIN dining_tables t ON t.id=o.table_id
     LEFT JOIN users u ON u.id=o.captain_id JOIN outlets ou ON ou.id=o.outlet_id WHERE o.id=$1`, [o.orderId])).rows[0];
  const where = ord.type === "dine_in" ? `TABLE ${ord.number}` : `${ord.type === "delivery" ? "DELIVERY" : "TAKEAWAY"} #${ord.token_no}`;
  const printer = await findPrinter(q, o.outletId, o.section);
  if (printer) {
    await createPrintJob(q, { tenantId: o.tenantId, outletId: o.outletId, printerId: printer.id, kind: "kot", refId: kot.id,
      title: `${o.kind === "void" ? "CANCEL " : ""}KOT #${kotNo} ${o.section}`,
      data: renderKot({ kotNo, kind: o.kind, section: o.section, outlet: ord.outlet, where, captain: ord.captain, at: kot.created_at, lines, reason: o.reason }, printer.paper_mm) });
  }
  return { id: kot.id as string, kotNo, section: o.section, printed: !!printer };
}

const LINE_SQL = "SELECT id, name, variant_name, qty, note, kitchen_section FROM order_items";
const bySection = (rows: LineRow[]) => {
  const m = new Map<string, LineRow[]>();
  for (const r of rows) { const k = r.kitchen_section ?? DEFAULT_SECTION; m.set(k, [...(m.get(k) ?? []), r]); }
  return m;
};

/** Sends every pending line of an order to the kitchen. One ticket per section. */
export async function sendToKitchen(q: pg.PoolClient, o: { tenantId: string; orderId: string; outletId: string; userId: string }) {
  const rows = (await q.query(`${LINE_SQL} WHERE order_id=$1 AND status='pending' ORDER BY created_at, id FOR UPDATE`, [o.orderId])).rows as LineRow[];
  if (!rows.length) throw fail(409, "Nothing new to send");
  const kots = [];
  for (const [section, sectionRows] of bySection(rows)) {
    const k = await makeTicket(q, { ...o, kind: "order", section, rows: sectionRows });
    await q.query("UPDATE order_items SET status='sent', kot_id=$2 WHERE id = ANY($1::uuid[])", [sectionRows.map((r) => r.id), k.id]);
    kots.push(k);
  }
  const warnings = kots.filter((k) => !k.printed).map((k) => `No printer is set up for ${k.section}. The ticket is on the kitchen screen only.`);
  return { kots, warnings };
}

/** Cancels lines that already went to the kitchen. The kitchen gets a CANCEL ticket so it stops cooking. */
export async function voidSentLines(q: pg.PoolClient, o: { tenantId: string; orderId: string; outletId: string; userId: string; approvedBy: string | null; reason: string; lineIds?: string[] }) {
  const rows = (await q.query(
    `${LINE_SQL} WHERE order_id=$1 AND status='sent' AND bill_id IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY created_at, id FOR UPDATE`,
    [o.orderId, o.lineIds ?? null])).rows as LineRow[];
  if (!rows.length) throw fail(404, "No sent lines to void");
  const kots = [];
  for (const [section, sectionRows] of bySection(rows)) {
    kots.push(await makeTicket(q, { ...o, kind: "void", section, rows: sectionRows, reason: o.reason }));
    await q.query("UPDATE order_items SET status='cancelled', void_reason=$2, voided_by=$3, approved_by=$4 WHERE id = ANY($1::uuid[])",
      [sectionRows.map((r) => r.id), o.reason, o.userId, o.approvedBy]);
  }
  return { kots, lines: rows.map((r) => ({ id: r.id, name: r.name, qty: r.qty })) };
}
