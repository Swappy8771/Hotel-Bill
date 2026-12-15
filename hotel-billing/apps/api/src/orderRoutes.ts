import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth, userPermissions } from "./auth.js";
import { sendToKitchen, voidSentLines } from "./kitchen.js";
import { dispatch } from "./printing.js";
import { checkSelection, type GroupRule } from "./menu.js";
import { getConfig } from "./tenantConfig.js";
import { idempotent } from "./idempotency.js";
import { publish } from "./realtime.js";
import { consumeApproval } from "./approvals.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string, extra?: object) => Object.assign(new Error(message), { statusCode, extra });
const id = z.string().uuid();

const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, entityId: string, details: unknown) =>
  q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,'order',$4,$5)",
    [req.tenantId, req.user!.id, action, entityId, JSON.stringify(details)]);

/** When an offline device first recorded something. Kept only in the audit trail. Ignored unless it is a recent, past time. */
function queuedAt(req: FastifyRequest): string | undefined {
  const raw = req.headers["x-queued-at"]; if (typeof raw !== "string") return undefined;
  const t = Date.parse(raw);
  return Number.isFinite(t) && t <= Date.now() + 60_000 && t > Date.now() - 7 * 86400_000 ? new Date(t).toISOString() : undefined;
}

/** Full order with lines, add-ons and a running total (before tax; tax comes with billing). */
export async function loadOrder(q: pg.PoolClient, orderId: string) {
  const o = (await q.query(
    `SELECT o.*, t.number AS table_number, u.full_name AS captain_name FROM orders o
     LEFT JOIN dining_tables t ON t.id=o.table_id LEFT JOIN users u ON u.id=o.captain_id WHERE o.id=$1`, [orderId])).rows[0];
  if (!o) return null;
  const lines = (await q.query("SELECT l.*, k.kot_no FROM order_items l LEFT JOIN kots k ON k.id=l.kot_id WHERE l.order_id=$1 ORDER BY l.created_at, l.id", [orderId])).rows;
  const addons = (await q.query(
    "SELECT a.* FROM order_item_addons a JOIN order_items l ON l.id=a.order_item_id WHERE l.order_id=$1", [orderId])).rows;
  let total = 0;
  const outLines = lines.map((l) => {
    const ad = addons.filter((a) => a.order_item_id === l.id);
    const lineTotal = (l.unit_price_paise + ad.reduce((s, a) => s + a.price_paise, 0)) * l.qty;
    if (l.status !== "cancelled") total += lineTotal;
    return { id: l.id, itemId: l.item_id, name: l.name, variantName: l.variant_name, qty: l.qty, note: l.note, status: l.status, kotNo: l.kot_no, voidReason: l.void_reason, billId: l.bill_id,
      unitPricePaise: l.unit_price_paise, addons: ad.map((a) => ({ name: a.name, pricePaise: a.price_paise })), lineTotalPaise: lineTotal };
  });
  return { id: o.id, outletId: o.outlet_id, type: o.type, status: o.status, tableId: o.table_id, tableNumber: o.table_number, tokenNo: o.token_no,
    pax: o.pax, captainId: o.captain_id, captainName: o.captain_name, customerName: o.customer_name, customerPhone: o.customer_phone,
    deliveryAddress: o.delivery_address, note: o.note, openedAt: o.opened_at, lines: outLines, subtotalPaise: total };
}

async function lockOpenOrder(q: pg.PoolClient, orderId: string) {
  const o = (await q.query("SELECT id, outlet_id, type, status, table_id, pax FROM orders WHERE id=$1 FOR UPDATE", [orderId])).rows[0];
  if (!o) throw fail(404, "Order not found");
  if (o.status !== "open") throw fail(409, `Order is ${o.status}`);
  return o as { id: string; outlet_id: string; type: string; status: string; table_id: string | null; pax: number | null };
}

export function registerOrderRoutes(app: FastifyInstance) {
  const use = requireAuth("orders.create"), setup = requireAuth("tables.manage"), read = requireAuth();
  const key = (req: FastifyRequest) => req.headers["idempotency-key"] as string | undefined;
  const tell = (req: FastifyRequest, outletId: string) => publish(req.tenantId!, { type: "floor.changed", outletId });

  // ---------- Floor setup ----------
  app.get("/api/v1/outlets/:outletId/sections", { preHandler: read }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => (await q.query("SELECT id, name, sort_order FROM table_sections WHERE outlet_id=$1 ORDER BY sort_order, name", [outletId])).rows);
  });
  app.post("/api/v1/outlets/:outletId/sections", { preHandler: setup }, async (req, reply) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object({ name: z.string().trim().min(1).max(40) }), req.body);
    try {
      const r = await withTenant(req.tenantId!, async (q) => (await q.query("INSERT INTO table_sections (tenant_id, outlet_id, name) VALUES ($1,$2,$3) RETURNING id, name", [req.tenantId, outletId, b.name])).rows[0]);
      return reply.code(201).send(r);
    } catch (e) { const c = (e as { code?: string }).code; throw c === "23505" ? fail(409, "Section already exists") : c === "23503" ? fail(404, "Outlet not found") : e; }
  });

  // Add one table, or a numbered range in one go (Table 1 to 12).
  app.post("/api/v1/outlets/:outletId/tables", { preHandler: setup }, async (req, reply) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object({ sectionId: id, number: z.string().trim().min(1).max(10).optional(), prefix: z.string().max(5).default(""),
      from: z.number().int().min(1).max(999).optional(), to: z.number().int().min(1).max(999).optional(), capacity: z.number().int().min(1).max(100).default(4) }), req.body);
    const numbers = b.number ? [b.number] : (() => {
      if (b.from === undefined || b.to === undefined || b.to < b.from || b.to - b.from > 100) throw fail(400, "Give a table number, or a valid from/to range of at most 100");
      return Array.from({ length: b.to - b.from + 1 }, (_, i) => `${b.prefix}${b.from! + i}`);
    })();
    try {
      await withTenant(req.tenantId!, async (q) => {
        for (const n of numbers) await q.query("INSERT INTO dining_tables (tenant_id, outlet_id, section_id, number, capacity) VALUES ($1,$2,$3,$4,$5)", [req.tenantId, outletId, b.sectionId, n, b.capacity]);
        await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,'tables.created','outlet',$3,$4)", [req.tenantId, req.user!.id, outletId, JSON.stringify({ numbers })]);
      });
    } catch (e) { const c = (e as { code?: string }).code; throw c === "23505" ? fail(409, "A table with that number already exists") : c === "23503" ? fail(400, "Outlet or section not found") : e; }
    tell(req, outletId);
    return reply.code(201).send({ created: numbers.length });
  });

  app.patch("/api/v1/tables/:id", { preHandler: setup }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ capacity: z.number().int().min(1).max(100).optional(), active: z.boolean().optional(), number: z.string().trim().min(1).max(10).optional() }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      if (b.active === false && (await q.query("SELECT 1 FROM orders WHERE table_id=$1 AND status IN ('open','billed')", [p.id])).rowCount) throw fail(409, "The table has an open order");
      try {
        const r = await q.query("UPDATE dining_tables SET capacity=COALESCE($2,capacity), active=COALESCE($3,active), number=COALESCE($4,number) WHERE id=$1 RETURNING outlet_id", [p.id, b.capacity ?? null, b.active ?? null, b.number ?? null]);
        if (!r.rowCount) throw fail(404, "Table not found");
        publish(req.tenantId!, { type: "floor.changed", outletId: r.rows[0].outlet_id });
      } catch (e) { if ((e as { code?: string }).code === "23505") throw fail(409, "A table with that number already exists"); throw e; }
      return { ok: true };
    });
  });

  // ---------- Floor view with live status ----------
  app.get("/api/v1/outlets/:outletId/floor", { preHandler: read }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      const sections = (await q.query("SELECT id, name FROM table_sections WHERE outlet_id=$1 ORDER BY sort_order, name", [outletId])).rows;
      const tables = (await q.query(
        `SELECT t.id, t.section_id, t.number, t.capacity, t.active, t.cleaning, o.id AS order_id, o.status AS order_status, o.pax, o.opened_at, u.full_name AS captain,
                (SELECT count(*)::int FROM order_items l WHERE l.order_id=o.id AND l.status<>'cancelled') AS item_count,
                (SELECT COALESCE(sum((l.unit_price_paise + COALESCE((SELECT sum(a.price_paise) FROM order_item_addons a WHERE a.order_item_id=l.id),0)) * l.qty),0)::int
                   FROM order_items l WHERE l.order_id=o.id AND l.status<>'cancelled') AS total_paise
         FROM dining_tables t LEFT JOIN orders o ON o.table_id=t.id AND o.status IN ('open','billed') LEFT JOIN users u ON u.id=o.captain_id
         WHERE t.outlet_id=$1 ORDER BY length(t.number), t.number`, [outletId])).rows;
      return { sections: sections.map((s) => ({ ...s, tables: tables.filter((t) => t.section_id === s.id).map((t) => ({
        id: t.id, number: t.number, capacity: t.capacity, active: t.active, status: t.order_id ? (t.order_status === "billed" ? "billed" : "running") : t.cleaning ? "cleaning" : "vacant",
        order: t.order_id ? { id: t.order_id, pax: t.pax, openedAt: t.opened_at, captain: t.captain, itemCount: t.item_count, totalPaise: t.total_paise } : null })) })) };
    });
  });

  // ---------- Orders ----------
  app.post("/api/v1/orders", { preHandler: use }, async (req, reply) => {
    const b = parse(z.object({
      id: id.optional(),                                   // a device that is offline picks the id itself, so later steps can refer to the order
      outletId: id, type: z.enum(["dine_in", "takeaway", "delivery"]), tableId: id.optional(), pax: z.number().int().min(1).max(100).optional(),
      captainId: id.optional(), customerName: z.string().max(80).optional(), customerPhone: z.string().regex(/^\+?\d{8,15}$/, "Phone number looks invalid").optional(),
      deliveryAddress: z.string().max(300).optional(), note: z.string().max(300).optional(),
    }), req.body);
    if (b.type === "dine_in" && (!b.tableId || !b.pax)) throw fail(400, "Dine-in needs a table and the number of guests");
    if (b.type !== "dine_in" && b.tableId) throw fail(400, "Only dine-in orders have a table");
    if (b.type === "delivery" && (!b.customerPhone || !b.deliveryAddress)) throw fail(400, "Delivery needs a phone number and an address");
    let order;
    try {
      order = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, "order.create", key(req), async () => {
        if (b.id) {   // the same device sending the same order again gets the order back, anyone else gets a conflict
          const mine = (await q.query("SELECT id, created_by FROM orders WHERE id=$1", [b.id])).rows[0];
          if (mine) { if (mine.created_by !== req.user!.id) throw fail(409, "That id is already in use"); return loadOrder(q, b.id); }
        }
        if (b.tableId && !(await q.query("SELECT 1 FROM dining_tables WHERE id=$1 AND outlet_id=$2 AND active", [b.tableId, b.outletId])).rowCount)
          throw fail(400, "Table not found in this outlet");
        if (b.captainId && !(await q.query("SELECT 1 FROM users WHERE id=$1 AND active", [b.captainId])).rowCount) throw fail(400, "Captain not found");
        let token: number | null = null;
        if (b.type !== "dine_in") {   // race-safe: the counter row is locked by the upsert
          const tz = String((await getConfig(q))["locale.timezone"]);
          token = (await q.query(
            `INSERT INTO token_counters (tenant_id, outlet_id, day, last) VALUES ($1,$2,(now() AT TIME ZONE $3)::date,1)
             ON CONFLICT (tenant_id, outlet_id, day) DO UPDATE SET last = token_counters.last + 1 RETURNING last`, [req.tenantId, b.outletId, tz])).rows[0].last;
        }
        const oid = (await q.query(
          `INSERT INTO orders (id, tenant_id, outlet_id, type, table_id, token_no, pax, captain_id, customer_name, customer_phone, delivery_address, note, created_by)
           VALUES (COALESCE($13::uuid, gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [req.tenantId, b.outletId, b.type, b.tableId ?? null, token, b.pax ?? null, b.captainId ?? req.user!.id, b.customerName ?? null, b.customerPhone ?? null,
           b.deliveryAddress ?? null, b.note ?? null, req.user!.id, b.id ?? null])).rows[0].id;
        if (b.tableId) await q.query("UPDATE dining_tables SET cleaning=false WHERE id=$1", [b.tableId]);
        await audit(q, req, "order.opened", oid, { type: b.type, tableId: b.tableId, token, queuedAt: queuedAt(req) });
        return loadOrder(q, oid);
      }));
    } catch (e) {
      const err = e as { code?: string; constraint?: string };
      if (err.code === "23505" && err.constraint === "orders_pkey") throw fail(409, "That id is already in use");
      if ((e as { code?: string }).code === "23505" && b.tableId) {   // another waiter opened this table first
        const existing = await withTenant(req.tenantId!, async (q) => (await q.query("SELECT id FROM orders WHERE table_id=$1 AND status IN ('open','billed')", [b.tableId])).rows[0]?.id);
        throw fail(409, "This table already has an open order", { orderId: existing });
      }
      if ((e as { code?: string }).code === "23503") throw fail(400, "Outlet not found");
      throw e;
    }
    tell(req, b.outletId);
    return reply.code(201).send(order);
  });

  app.get("/api/v1/orders", { preHandler: read }, async (req) => {
    const b = parse(z.object({ outletId: id, status: z.enum(["open", "billed", "cancelled", "closed"]).default("open"), type: z.enum(["dine_in", "takeaway", "delivery"]).optional() }), req.query);
    return withTenant(req.tenantId!, async (q) => {
      const ids = (await q.query("SELECT id FROM orders WHERE outlet_id=$1 AND status=$2 AND ($3::text IS NULL OR type=$3) ORDER BY opened_at DESC LIMIT 100", [b.outletId, b.status, b.type ?? null])).rows;
      return Promise.all(ids.map((r) => loadOrder(q, r.id)));
    });
  });

  app.get("/api/v1/orders/:id", { preHandler: read }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const o = await withTenant(req.tenantId!, (q) => loadOrder(q, p.id));
    if (!o) throw fail(404, "Order not found");
    return o;
  });

  app.post("/api/v1/orders/:id/items", { preHandler: use }, async (req, reply) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ lineId: id.optional(), itemId: id, variantId: id.optional(), qty: z.number().int().min(1).max(99).default(1),
      note: z.string().max(200).optional(), addonIds: z.array(id).max(30).default([]) }), req.body);
    const { order, outletId } = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, `order.add:${p.id}`, key(req), async () => {
      const o = await lockOpenOrder(q, p.id);
      if (b.lineId) {   // the same line sent again (a device retrying after a dropped connection) changes nothing
        const have = (await q.query("SELECT order_id, added_by FROM order_items WHERE id=$1", [b.lineId])).rows[0];
        if (have) { if (have.order_id !== p.id || have.added_by !== req.user!.id) throw fail(409, "That id is already in use"); return { order: await loadOrder(q, p.id), outletId: o.outlet_id }; }
      }
      const item = (await q.query(
        `SELECT i.id, i.name, i.tax_code, i.price_paise, i.available, ks.name AS ks FROM items i JOIN categories c ON c.id=i.category_id AND c.active
         LEFT JOIN kitchen_sections ks ON ks.id=i.kitchen_section_id WHERE i.id=$1 AND i.active`, [b.itemId])).rows[0];
      if (!item) throw fail(400, "Item not found");
      const ov = (await q.query("SELECT price_paise, available FROM outlet_item_overrides WHERE outlet_id=$1 AND item_id=$2", [o.outlet_id, b.itemId])).rows[0];
      if (!item.available || ov?.available === false) throw fail(409, `${item.name} is not available right now`);
      const variants = (await q.query("SELECT id, name, price_paise FROM item_variants WHERE item_id=$1", [b.itemId])).rows;
      let unit = ov?.price_paise ?? item.price_paise, variantName: string | null = null;
      if (variants.length) {
        const v = variants.find((x) => x.id === b.variantId);
        if (!v) throw fail(400, `Choose a variant for ${item.name}`);
        unit = v.price_paise; variantName = v.name;
      } else if (b.variantId) throw fail(400, "This item has no variants");
      const rows = (await q.query(
        `SELECT g.id, g.name, g.min_select, g.max_select, a.id AS aid, a.name AS aname, a.price_paise, a.available
         FROM item_addon_groups l JOIN addon_groups g ON g.id=l.group_id AND g.active LEFT JOIN addons a ON a.group_id=g.id WHERE l.item_id=$1`, [b.itemId])).rows;
      const groups = new Map<string, GroupRule>();
      for (const r of rows) {
        if (!groups.has(r.id)) groups.set(r.id, { id: r.id, name: r.name, min: r.min_select, max: r.max_select, addons: new Map() });
        if (r.aid) groups.get(r.id)!.addons.set(r.aid, { name: r.aname, pricePaise: r.price_paise, available: r.available });
      }
      const sel = checkSelection([...groups.values()], b.addonIds);
      if (!sel.ok) throw fail(400, sel.errors.join("; "));
      const line = (await q.query(
        `INSERT INTO order_items (id, tenant_id, order_id, item_id, variant_id, name, variant_name, tax_code, kitchen_section, unit_price_paise, qty, note, added_by)
         VALUES (COALESCE($13::uuid, gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [req.tenantId, p.id, b.itemId, b.variantId ?? null, item.name, variantName, item.tax_code, item.ks, unit, b.qty, b.note ?? null, req.user!.id, b.lineId ?? null])).rows[0].id;
      for (const aid of new Set(b.addonIds)) {
        const a = [...groups.values()].map((g) => g.addons.get(aid)).find(Boolean)!;
        await q.query("INSERT INTO order_item_addons (tenant_id, order_item_id, addon_id, name, price_paise) VALUES ($1,$2,$3,$4,$5)", [req.tenantId, line, aid, a.name, a.pricePaise]);
      }
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id };
    }));
    tell(req, outletId);
    return reply.code(201).send(order);
  });

  // Only lines that have not been sent to the kitchen can be changed. Later changes need a manager approval (KOT sprint).
  app.patch("/api/v1/orders/:id/items/:lineId", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id, lineId: id }), req.params);
    const b = parse(z.object({ qty: z.number().int().min(1).max(99).optional(), note: z.string().max(200).nullable().optional() }), req.body);
    const { order, outletId } = await withTenant(req.tenantId!, async (q) => {
      const o = await lockOpenOrder(q, p.id);
      const l = (await q.query("SELECT status FROM order_items WHERE id=$1 AND order_id=$2 FOR UPDATE", [p.lineId, p.id])).rows[0];
      if (!l) throw fail(404, "Line not found");
      if (l.status !== "pending") throw fail(409, "This item was already sent to the kitchen");
      await q.query("UPDATE order_items SET qty=COALESCE($2,qty), note=CASE WHEN $4 THEN $3 ELSE note END WHERE id=$1", [p.lineId, b.qty ?? null, b.note ?? null, b.note !== undefined]);
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id };
    });
    tell(req, outletId); return order;
  });

  app.delete("/api/v1/orders/:id/items/:lineId", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id, lineId: id }), req.params);
    const { order, outletId } = await withTenant(req.tenantId!, async (q) => {
      const o = await lockOpenOrder(q, p.id);
      const l = (await q.query("SELECT status, name FROM order_items WHERE id=$1 AND order_id=$2 FOR UPDATE", [p.lineId, p.id])).rows[0];
      if (!l) throw fail(404, "Line not found");
      if (l.status !== "pending") throw fail(409, "This item was already sent to the kitchen");
      await q.query("UPDATE order_items SET status='cancelled' WHERE id=$1", [p.lineId]);   // kept for history, excluded from totals
      await audit(q, req, "order.line_removed", p.id, { line: p.lineId, name: l.name });
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id };
    });
    tell(req, outletId); return order;
  });

  app.post("/api/v1/orders/:id/transfer", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ toTableId: id }), req.body);
    const { order, outletId } = await withTenant(req.tenantId!, async (q) => {
      const o = await lockOpenOrder(q, p.id);
      if (o.type !== "dine_in") throw fail(400, "Only dine-in orders can move tables");
      if (!(await q.query("SELECT 1 FROM dining_tables WHERE id=$1 AND outlet_id=$2 AND active", [b.toTableId, o.outlet_id])).rowCount) throw fail(400, "Table not found in this outlet");
      try { await q.query("UPDATE orders SET table_id=$2 WHERE id=$1", [p.id, b.toTableId]); }
      catch (e) { if ((e as { code?: string }).code === "23505") throw fail(409, "That table is not vacant"); throw e; }
      await audit(q, req, "order.transferred", p.id, { from: o.table_id, to: b.toTableId });
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id };
    });
    tell(req, outletId); return order;
  });

  // Merge a second table's order into this one (a group that pushed tables together). One bill for all.
  app.post("/api/v1/orders/:id/merge", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ fromOrderId: id }), req.body);
    if (b.fromOrderId === p.id) throw fail(400, "Cannot merge an order into itself");
    const { order, outletId } = await withTenant(req.tenantId!, async (q) => {
      const [first, second] = [p.id, b.fromOrderId].sort();   // lock in a fixed order so two merges cannot deadlock
      await lockOpenOrder(q, first!); await lockOpenOrder(q, second!);
      const t = (await q.query("SELECT id, outlet_id, type, pax FROM orders WHERE id=$1", [p.id])).rows[0];
      const f = (await q.query("SELECT id, outlet_id, type, pax FROM orders WHERE id=$1", [b.fromOrderId])).rows[0];
      if (t.type !== "dine_in" || f.type !== "dine_in" || t.outlet_id !== f.outlet_id) throw fail(400, "Only dine-in orders of the same outlet can be merged");
      if ((await q.query("SELECT 1 FROM bills WHERE order_id = ANY($1::uuid[]) AND status<>'cancelled'", [[p.id, b.fromOrderId]])).rowCount) throw fail(409, "An order with bills cannot be merged. Cancel the bills first");
      await q.query("UPDATE order_items SET order_id=$1 WHERE order_id=$2", [p.id, b.fromOrderId]);
      await q.query("UPDATE orders SET pax=COALESCE(pax,0)+COALESCE($2,0) WHERE id=$1", [p.id, f.pax]);
      await q.query("UPDATE orders SET status='merged', merged_into=$2, closed_at=now() WHERE id=$1", [b.fromOrderId, p.id]);
      await audit(q, req, "order.merged", p.id, { from: b.fromOrderId });
      return { order: await loadOrder(q, p.id), outletId: t.outlet_id };
    });
    tell(req, outletId); return order;
  });

  // ---------- Kitchen ----------
  const noSupport = (req: FastifyRequest) => { if (req.user!.impersonatedBy) throw fail(403, "Not available during a support session"); };

  // Sends everything pending to the kitchen: one ticket per section, printed on that section's printer.
  app.post("/api/v1/orders/:id/kot", { preHandler: use }, async (req, reply) => {
    noSupport(req);
    const p = parse(z.object({ id }), req.params);
    const out = await withTenant(req.tenantId!, (q) => idempotent(q, req.tenantId!, `order.kot:${p.id}`, key(req), async () => {
      const o = await lockOpenOrder(q, p.id);
      const sent = await sendToKitchen(q, { tenantId: req.tenantId!, orderId: p.id, outletId: o.outlet_id, userId: req.user!.id });
      await audit(q, req, "order.kot_sent", p.id, { kots: sent.kots.map((k) => `${k.section}#${k.kotNo}`), queuedAt: queuedAt(req) });
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id, ...sent };
    }));
    publish(req.tenantId!, { type: "kitchen.changed", outletId: out.outletId }); tell(req, out.outletId);
    await dispatch(req.tenantId!, out.outletId);
    return reply.code(201).send({ order: out.order, kots: out.kots, warnings: out.warnings });
  });

  // A manager can void directly. Anyone else needs a manager's one-time approval (PIN) for "order.void".
  async function authorizeVoid(q: pg.PoolClient, req: FastifyRequest, approvalId: string | undefined) {
    noSupport(req);
    if ((await userPermissions(q, req.user!.role)).has("orders.void")) return null;
    if (!approvalId) throw fail(403, "A manager approval is needed to void items already sent to the kitchen");
    const a = (await q.query("SELECT approver_id FROM approvals WHERE id=$1", [approvalId])).rows[0];
    const used = a && (await consumeApproval(q, approvalId, "order.void", req.user!.id));
    if (!used) throw fail(403, "The approval is invalid, expired or already used");
    return a.approver_id as string;
  }

  app.post("/api/v1/orders/:id/items/:lineId/void", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id, lineId: id }), req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(200), approvalId: id.optional() }), req.body);
    const out = await withTenant(req.tenantId!, async (q) => {
      const o = await lockOpenOrder(q, p.id);
      const l = (await q.query("SELECT status, bill_id FROM order_items WHERE id=$1 AND order_id=$2", [p.lineId, p.id])).rows[0];
      if (!l) throw fail(404, "Line not found");
      if (l.bill_id) throw fail(409, "This item is on a bill. Cancel the bill first");
      if (l.status !== "sent") throw fail(409, l.status === "pending" ? "This item was not sent yet. Just remove it" : "This item is already cancelled");
      const approvedBy = await authorizeVoid(q, req, b.approvalId);
      const v = await voidSentLines(q, { tenantId: req.tenantId!, orderId: p.id, outletId: o.outlet_id, userId: req.user!.id, approvedBy, reason: b.reason, lineIds: [p.lineId] });
      await audit(q, req, "order.line_voided", p.id, { line: p.lineId, name: v.lines[0]?.name, reason: b.reason, approvedBy });
      return { order: await loadOrder(q, p.id), outletId: o.outlet_id };
    });
    publish(req.tenantId!, { type: "kitchen.changed", outletId: out.outletId }); tell(req, out.outletId);
    await dispatch(req.tenantId!, out.outletId);
    return out.order;
  });

  // Cancel a whole order. If items already went to the kitchen they are voided too (manager or approval).
  app.post("/api/v1/orders/:id/cancel", { preHandler: use }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(200), approvalId: id.optional() }), req.body);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const o = await lockOpenOrder(q, p.id);
      if ((await q.query("SELECT 1 FROM bills WHERE order_id=$1 AND status<>'cancelled'", [p.id])).rowCount) throw fail(409, "This order has bills. Cancel the bills first");
      let approvedBy: string | null = null;
      if ((await q.query("SELECT 1 FROM order_items WHERE order_id=$1 AND status='sent'", [p.id])).rowCount) {
        approvedBy = await authorizeVoid(q, req, b.approvalId);
        await voidSentLines(q, { tenantId: req.tenantId!, orderId: p.id, outletId: o.outlet_id, userId: req.user!.id, approvedBy, reason: b.reason });
      }
      await q.query("UPDATE order_items SET status='cancelled' WHERE order_id=$1 AND status='pending'", [p.id]);
      await q.query("UPDATE orders SET status='cancelled', cancel_reason=$2, closed_at=now() WHERE id=$1", [p.id, b.reason]);
      await audit(q, req, "order.cancelled", p.id, { reason: b.reason, approvedBy });
      return o.outlet_id;
    });
    publish(req.tenantId!, { type: "kitchen.changed", outletId }); tell(req, outletId);
    await dispatch(req.tenantId!, outletId);
    return { ok: true };
  });
}
