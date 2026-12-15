import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { parseCsv, toCsv } from "./csv.js";
import { paiseToRupees, rupeesToPaise } from "./money.js";

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const FOOD = ["veg", "non_veg", "egg", "none"] as const;
const paise = z.number().int().min(0).max(100_000_000);
const id = z.string().uuid();

const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, entity: string, entityId: string, details: unknown) =>
  q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6)",
    [req.tenantId, req.user!.id, action, entity, entityId, JSON.stringify(details)]);

// Turns database constraint errors into clear messages instead of a 500.
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "23505") throw fail(409, "That name already exists");
    if (code === "23503") throw fail(400, "A referenced category, section, group or outlet does not exist");
    throw e;
  }
}

async function assertTaxCode(q: pg.PoolClient, code: string) {
  if (!(await q.query("SELECT 1 FROM gst_rates WHERE code=$1 LIMIT 1", [code])).rowCount) throw fail(400, `Unknown tax code ${code}`);
}

const variantSchema = z.array(z.object({ name: z.string().trim().min(1).max(40), pricePaise: paise })).max(10);
const itemBase = {
  categoryId: id, name: z.string().trim().min(1).max(120), description: z.string().max(500).nullable().optional(),
  foodType: z.enum(FOOD), taxCode: z.string().min(2), kitchenSectionId: id.nullable().optional(), pricePaise: paise,
  variants: variantSchema.optional(), addonGroupIds: z.array(id).max(20).optional(),
};

async function saveVariantsAndGroups(q: pg.PoolClient, tenantId: string, itemId: string, b: { variants?: { name: string; pricePaise: number }[]; addonGroupIds?: string[] }) {
  if (b.variants) {
    await q.query("DELETE FROM item_variants WHERE item_id=$1", [itemId]);
    for (const [i, v] of b.variants.entries())
      await q.query("INSERT INTO item_variants (tenant_id, item_id, name, price_paise, sort_order) VALUES ($1,$2,$3,$4,$5)", [tenantId, itemId, v.name, v.pricePaise, i]);
  }
  if (b.addonGroupIds) {
    await q.query("DELETE FROM item_addon_groups WHERE item_id=$1", [itemId]);
    for (const [i, g] of [...new Set(b.addonGroupIds)].entries())
      await q.query("INSERT INTO item_addon_groups (tenant_id, item_id, group_id, sort_order) VALUES ($1,$2,$3,$4)", [tenantId, itemId, g, i]);
  }
}

export function registerMenuRoutes(app: FastifyInstance) {
  const read = requireAuth(), manage = requireAuth("menu.manage");

  // ---- Kitchen sections ----
  app.get("/api/v1/kitchen-sections", { preHandler: read }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query("SELECT id, name FROM kitchen_sections ORDER BY name")).rows));
  app.post("/api/v1/kitchen-sections", { preHandler: manage }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(40) }), req.body);
    const row = await run(() => withTenant(req.tenantId!, async (q) => {
      const r = (await q.query("INSERT INTO kitchen_sections (tenant_id, name) VALUES ($1,$2) RETURNING id, name", [req.tenantId, b.name])).rows[0];
      await audit(q, req, "kitchen_section.created", "kitchen_section", r.id, b); return r;
    }));
    return reply.code(201).send(row);
  });

  // ---- Categories ----
  app.get("/api/v1/categories", { preHandler: read }, async (req) =>
    withTenant(req.tenantId!, async (q) => (await q.query("SELECT id, name, sort_order, active FROM categories ORDER BY sort_order, name")).rows));
  app.post("/api/v1/categories", { preHandler: manage }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(60), sortOrder: z.number().int().optional() }), req.body);
    const row = await run(() => withTenant(req.tenantId!, async (q) => {
      const r = (await q.query("INSERT INTO categories (tenant_id, name, sort_order) VALUES ($1,$2,$3) RETURNING id, name, sort_order, active", [req.tenantId, b.name, b.sortOrder ?? 0])).rows[0];
      await audit(q, req, "category.created", "category", r.id, b); return r;
    }));
    return reply.code(201).send(row);
  });
  app.patch("/api/v1/categories/:id", { preHandler: manage }, async (req) => {
    const { id: cid } = parse(z.object({ id }), req.params);
    const b = parse(z.object({ name: z.string().trim().min(1).max(60).optional(), sortOrder: z.number().int().optional(), active: z.boolean().optional() }), req.body);
    return run(() => withTenant(req.tenantId!, async (q) => {
      const r = await q.query("UPDATE categories SET name=COALESCE($2,name), sort_order=COALESCE($3,sort_order), active=COALESCE($4,active) WHERE id=$1",
        [cid, b.name ?? null, b.sortOrder ?? null, b.active ?? null]);
      if (!r.rowCount) throw fail(404, "Category not found");
      await audit(q, req, "category.updated", "category", cid, b); return { ok: true };
    }));
  });

  // ---- Items ----
  app.post("/api/v1/items", { preHandler: manage }, async (req, reply) => {
    const b = parse(z.object(itemBase), req.body);
    const row = await run(() => withTenant(req.tenantId!, async (q) => {
      await assertTaxCode(q, b.taxCode);
      const r = (await q.query(
        `INSERT INTO items (tenant_id, category_id, name, description, food_type, tax_code, kitchen_section_id, price_paise)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name`,
        [req.tenantId, b.categoryId, b.name, b.description ?? null, b.foodType, b.taxCode, b.kitchenSectionId ?? null, b.pricePaise])).rows[0];
      await saveVariantsAndGroups(q, req.tenantId!, r.id, b);
      await audit(q, req, "item.created", "item", r.id, { name: b.name, pricePaise: b.pricePaise, taxCode: b.taxCode });
      return r;
    }));
    return reply.code(201).send(row);
  });

  app.patch("/api/v1/items/:id", { preHandler: manage }, async (req) => {
    const { id: itemId } = parse(z.object({ id }), req.params);
    const b = parse(z.object(itemBase).partial().extend({ active: z.boolean().optional() }), req.body);
    return run(() => withTenant(req.tenantId!, async (q) => {
      const before = (await q.query("SELECT name, price_paise, tax_code FROM items WHERE id=$1", [itemId])).rows[0];
      if (!before) throw fail(404, "Item not found");
      if (b.taxCode) await assertTaxCode(q, b.taxCode);
      await q.query(
        `UPDATE items SET category_id=COALESCE($2,category_id), name=COALESCE($3,name), description=COALESCE($4,description),
           food_type=COALESCE($5,food_type), tax_code=COALESCE($6,tax_code), kitchen_section_id=COALESCE($7,kitchen_section_id),
           price_paise=COALESCE($8,price_paise), active=COALESCE($9,active) WHERE id=$1`,
        [itemId, b.categoryId ?? null, b.name ?? null, b.description ?? null, b.foodType ?? null, b.taxCode ?? null, b.kitchenSectionId ?? null, b.pricePaise ?? null, b.active ?? null]);
      await saveVariantsAndGroups(q, req.tenantId!, itemId, b);
      await audit(q, req, "item.updated", "item", itemId, { before, changes: { ...b, variants: b.variants?.length, addonGroupIds: b.addonGroupIds?.length } });
      return { ok: true };
    }));
  });

  app.patch("/api/v1/items/:id/availability", { preHandler: manage }, async (req) => {
    const { id: itemId } = parse(z.object({ id }), req.params);
    const { available } = parse(z.object({ available: z.boolean() }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      if (!(await q.query("UPDATE items SET available=$2 WHERE id=$1", [itemId, available])).rowCount) throw fail(404, "Item not found");
      await audit(q, req, "item.availability", "item", itemId, { available }); return { ok: true };
    });
  });

  // Per-outlet price and availability. Both null removes the override.
  app.put("/api/v1/outlets/:outletId/items/:itemId", { preHandler: manage }, async (req) => {
    const p = parse(z.object({ outletId: id, itemId: id }), req.params);
    const b = parse(z.object({ pricePaise: paise.nullable(), available: z.boolean().nullable() }), req.body);
    return run(() => withTenant(req.tenantId!, async (q) => {
      if (b.pricePaise === null && b.available === null)
        await q.query("DELETE FROM outlet_item_overrides WHERE outlet_id=$1 AND item_id=$2", [p.outletId, p.itemId]);
      else await q.query(
        `INSERT INTO outlet_item_overrides (tenant_id, outlet_id, item_id, price_paise, available) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, outlet_id, item_id) DO UPDATE SET price_paise=EXCLUDED.price_paise, available=EXCLUDED.available`,
        [req.tenantId, p.outletId, p.itemId, b.pricePaise, b.available]);
      await audit(q, req, "item.outlet_override", "item", p.itemId, { outletId: p.outletId, ...b }); return { ok: true };
    }));
  });

  // ---- Add-on groups ----
  const addonList = z.array(z.object({ name: z.string().trim().min(1).max(60), pricePaise: paise, available: z.boolean().optional() })).max(60);
  const groupBase = { name: z.string().trim().min(1).max(60), minSelect: z.number().int().min(0).max(20), maxSelect: z.number().int().min(1).max(20) };
  const saveAddons = async (q: pg.PoolClient, tenantId: string, groupId: string, addons: z.infer<typeof addonList>) => {
    await q.query("DELETE FROM addons WHERE group_id=$1 AND name <> ALL($2::text[])", [groupId, addons.map((a) => a.name)]);
    for (const [i, a] of addons.entries())
      await q.query(
        `INSERT INTO addons (tenant_id, group_id, name, price_paise, available, sort_order) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id, group_id, name) DO UPDATE SET price_paise=EXCLUDED.price_paise, available=EXCLUDED.available, sort_order=EXCLUDED.sort_order`,
        [tenantId, groupId, a.name, a.pricePaise, a.available ?? true, i]);
  };

  app.get("/api/v1/addon-groups", { preHandler: read }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const groups = (await q.query("SELECT id, name, min_select, max_select, active FROM addon_groups ORDER BY name")).rows;
      const addons = (await q.query("SELECT id, group_id, name, price_paise, available FROM addons ORDER BY sort_order, name")).rows;
      return groups.map((g) => ({ ...g, addons: addons.filter((a) => a.group_id === g.id) }));
    }));

  app.post("/api/v1/addon-groups", { preHandler: manage }, async (req, reply) => {
    const b = parse(z.object({ ...groupBase, addons: addonList }).refine((x) => x.minSelect <= x.maxSelect, "Minimum cannot exceed maximum"), req.body);
    const row = await run(() => withTenant(req.tenantId!, async (q) => {
      const g = (await q.query("INSERT INTO addon_groups (tenant_id, name, min_select, max_select) VALUES ($1,$2,$3,$4) RETURNING id, name", [req.tenantId, b.name, b.minSelect, b.maxSelect])).rows[0];
      await saveAddons(q, req.tenantId!, g.id, b.addons);
      await audit(q, req, "addon_group.created", "addon_group", g.id, { name: b.name, addons: b.addons.length }); return g;
    }));
    return reply.code(201).send(row);
  });

  app.patch("/api/v1/addon-groups/:id", { preHandler: manage }, async (req) => {
    const { id: gid } = parse(z.object({ id }), req.params);
    const b = parse(z.object({ ...groupBase, active: z.boolean(), addons: addonList }).partial(), req.body);
    return run(() => withTenant(req.tenantId!, async (q) => {
      const cur = (await q.query("SELECT min_select, max_select FROM addon_groups WHERE id=$1", [gid])).rows[0];
      if (!cur) throw fail(404, "Group not found");
      const min = b.minSelect ?? cur.min_select, max = b.maxSelect ?? cur.max_select;
      if (min > max) throw fail(400, "Minimum cannot exceed maximum");
      await q.query("UPDATE addon_groups SET name=COALESCE($2,name), min_select=$3, max_select=$4, active=COALESCE($5,active) WHERE id=$1", [gid, b.name ?? null, min, max, b.active ?? null]);
      if (b.addons) await saveAddons(q, req.tenantId!, gid, b.addons);
      await audit(q, req, "addon_group.updated", "addon_group", gid, { ...b, addons: b.addons?.length }); return { ok: true };
    }));
  });

  // ---- Full menu for the POS and QR menu, with prices resolved for an outlet ----
  app.get("/api/v1/menu", { preHandler: read }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id.optional() }), req.query);
    return withTenant(req.tenantId!, async (q) => {
      const cats = (await q.query("SELECT id, name FROM categories WHERE active ORDER BY sort_order, name")).rows;
      const items = (await q.query(`
        SELECT i.id, i.category_id, i.name, i.description, i.food_type, i.tax_code, i.kitchen_section_id, ks.name AS kitchen_section,
               COALESCE(o.price_paise, i.price_paise) AS price_paise, (i.available AND COALESCE(o.available, true)) AS available
        FROM items i LEFT JOIN kitchen_sections ks ON ks.id=i.kitchen_section_id
        LEFT JOIN outlet_item_overrides o ON o.item_id=i.id AND o.outlet_id=$1
        WHERE i.active ORDER BY i.sort_order, i.name`, [outletId ?? null])).rows;
      const variants = (await q.query("SELECT item_id, id, name, price_paise FROM item_variants ORDER BY sort_order")).rows;
      const links = (await q.query("SELECT item_id, group_id FROM item_addon_groups ORDER BY sort_order")).rows;
      const groups = (await q.query("SELECT id, name, min_select, max_select FROM addon_groups WHERE active")).rows;
      const addons = (await q.query("SELECT group_id, id, name, price_paise, available FROM addons ORDER BY sort_order")).rows;
      const groupOf = (gid: string) => { const g = groups.find((x) => x.id === gid); return g && { id: g.id, name: g.name, min: g.min_select, max: g.max_select,
        addons: addons.filter((a) => a.group_id === gid).map((a) => ({ id: a.id, name: a.name, pricePaise: a.price_paise, available: a.available })) }; };
      return { categories: cats.map((c) => ({ ...c, items: items.filter((i) => i.category_id === c.id).map((i) => ({
        id: i.id, name: i.name, description: i.description, foodType: i.food_type, taxCode: i.tax_code, kitchenSection: i.kitchen_section,
        pricePaise: i.price_paise, available: i.available,
        variants: variants.filter((v) => v.item_id === i.id).map((v) => ({ id: v.id, name: v.name, pricePaise: v.price_paise })),
        addonGroups: links.filter((l) => l.item_id === i.id).map((l) => groupOf(l.group_id)).filter(Boolean) })) })) };
    });
  });

  // Flat list for the admin screen (includes inactive and unavailable items).
  app.get("/api/v1/items", { preHandler: manage }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const items = (await q.query(`SELECT i.id, i.category_id, i.name, i.description, i.food_type, i.tax_code, i.kitchen_section_id, i.price_paise, i.available, i.active
        FROM items i ORDER BY i.name`)).rows;
      const variants = (await q.query("SELECT item_id, name, price_paise FROM item_variants ORDER BY sort_order")).rows;
      const links = (await q.query("SELECT item_id, group_id FROM item_addon_groups")).rows;
      return items.map((i) => ({ ...i, variants: variants.filter((v) => v.item_id === i.id).map((v) => ({ name: v.name, pricePaise: v.price_paise })),
        addonGroupIds: links.filter((l) => l.item_id === i.id).map((l) => l.group_id) }));
    }));

  // ---- CSV export / import ----
  const HEADER = ["category", "item", "description", "food_type", "tax_code", "kitchen_section", "price", "variants", "addon_groups"];

  app.get("/api/v1/menu/export", { preHandler: manage }, async (req, reply) => {
    const rows = await withTenant(req.tenantId!, async (q) => {
      const items = (await q.query(`SELECT i.id, c.name AS cat, i.name, i.description, i.food_type, i.tax_code, ks.name AS ks, i.price_paise
        FROM items i JOIN categories c ON c.id=i.category_id LEFT JOIN kitchen_sections ks ON ks.id=i.kitchen_section_id WHERE i.active ORDER BY c.sort_order, c.name, i.name`)).rows;
      const variants = (await q.query("SELECT item_id, name, price_paise FROM item_variants ORDER BY sort_order")).rows;
      const groups = (await q.query("SELECT l.item_id, g.name FROM item_addon_groups l JOIN addon_groups g ON g.id=l.group_id ORDER BY l.sort_order")).rows;
      return items.map((i) => [i.cat, i.name, i.description ?? "", i.food_type, i.tax_code, i.ks ?? "", paiseToRupees(i.price_paise),
        variants.filter((v) => v.item_id === i.id).map((v) => `${v.name}:${paiseToRupees(v.price_paise)}`).join("|"),
        groups.filter((g) => g.item_id === i.id).map((g) => g.name).join("|")]);
    });
    return reply.type("text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="menu.csv"').send(toCsv([HEADER, ...rows]));
  });

  // dryRun (default) validates and previews. Nothing is saved unless every row is valid.
  app.post("/api/v1/menu/import", { preHandler: manage }, async (req) => {
    const b = parse(z.object({ csv: z.string().max(900_000), dryRun: z.boolean().default(true) }), req.body);
    const table = parseCsv(b.csv);
    const head = (table[0] ?? []).map((h) => h.trim().toLowerCase());
    for (const need of ["category", "item", "food_type", "tax_code", "price"])
      if (!head.includes(need)) throw fail(400, `Missing column: ${need}`);
    if (table.length - 1 > 2000) throw fail(400, "At most 2000 rows per import");
    const col = (r: string[], n: string) => (r[head.indexOf(n)] ?? "").trim();

    return withTenant(req.tenantId!, async (q) => {
      const taxCodes = new Set((await q.query("SELECT DISTINCT code FROM gst_rates")).rows.map((r) => r.code));
      const sections = new Map((await q.query("SELECT id, name FROM kitchen_sections")).rows.map((r) => [r.name.toLowerCase(), r.id as string]));
      const groups = new Map((await q.query("SELECT id, name FROM addon_groups")).rows.map((r) => [r.name.toLowerCase(), r.id as string]));
      const errors: { row: number; message: string }[] = [], seen = new Set<string>();
      type Parsed = { row: number; cat: string; name: string; desc: string | null; food: string; tax: string; section: string | null; price: number; variants: { name: string; pricePaise: number }[]; groupIds: string[] };
      const parsed: Parsed[] = [];

      table.slice(1).forEach((r, idx) => {
        const row = idx + 2, bad = (m: string) => errors.push({ row, message: m });
        const cat = col(r, "category"), name = col(r, "item"), food = col(r, "food_type").toLowerCase(), tax = col(r, "tax_code").toUpperCase();
        const price = rupeesToPaise(col(r, "price")), secName = col(r, "kitchen_section");
        if (!cat) bad("category is required"); if (!name) bad("item is required");
        if (!(FOOD as readonly string[]).includes(food)) bad(`food_type must be one of ${FOOD.join(", ")}`);
        if (!taxCodes.has(tax)) bad(`unknown tax_code ${tax || "(empty)"}`);
        if (price === null) bad("price must be a number like 120 or 120.50");
        if (secName && !sections.has(secName.toLowerCase())) bad(`unknown kitchen_section ${secName}`);
        const key = `${cat.toLowerCase()}|${name.toLowerCase()}`;
        if (seen.has(key)) bad("duplicate item in this file"); seen.add(key);
        const variants: Parsed["variants"] = [];
        for (const part of col(r, "variants").split("|").filter(Boolean)) {
          const [vn, vp] = part.split(":"); const vpp = rupeesToPaise(vp ?? "");
          if (!vn?.trim() || vpp === null) bad(`bad variant "${part}" (use Half:120|Full:220)`); else variants.push({ name: vn.trim(), pricePaise: vpp });
        }
        const groupIds: string[] = [];
        for (const gname of col(r, "addon_groups").split("|").map((s) => s.trim()).filter(Boolean)) {
          const gid = groups.get(gname.toLowerCase()); if (!gid) bad(`unknown add-on group ${gname}`); else groupIds.push(gid);
        }
        if (cat && name && price !== null) parsed.push({ row, cat, name, desc: col(r, "description") || null, food, tax, section: secName ? sections.get(secName.toLowerCase())! : null, price, variants, groupIds });
      });

      const existing = new Set((await q.query("SELECT lower(c.name)||'|'||lower(i.name) k FROM items i JOIN categories c ON c.id=i.category_id")).rows.map((r) => r.k));
      const preview = { rows: parsed.length, willCreate: parsed.filter((p) => !existing.has(`${p.cat.toLowerCase()}|${p.name.toLowerCase()}`)).length, willUpdate: 0, errors };
      preview.willUpdate = parsed.length - preview.willCreate;
      if (b.dryRun || errors.length) return { ...preview, saved: false };

      const catIds = new Map((await q.query("SELECT id, lower(name) n FROM categories")).rows.map((r) => [r.n as string, r.id as string]));
      for (const p of parsed) {
        let cid = catIds.get(p.cat.toLowerCase());
        if (!cid) { cid = (await q.query("INSERT INTO categories (tenant_id, name) VALUES ($1,$2) RETURNING id", [req.tenantId, p.cat])).rows[0].id; catIds.set(p.cat.toLowerCase(), cid!); }
        const row = (await q.query(
          `INSERT INTO items (tenant_id, category_id, name, description, food_type, tax_code, kitchen_section_id, price_paise)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (tenant_id, category_id, lower(name)) DO UPDATE SET description=EXCLUDED.description, food_type=EXCLUDED.food_type,
             tax_code=EXCLUDED.tax_code, kitchen_section_id=EXCLUDED.kitchen_section_id, price_paise=EXCLUDED.price_paise, active=true
           RETURNING id`, [req.tenantId, cid, p.name, p.desc, p.food, p.tax, p.section, p.price])).rows[0];
        await saveVariantsAndGroups(q, req.tenantId!, row.id, { variants: p.variants, addonGroupIds: p.groupIds });
      }
      await audit(q, req, "menu.imported", "menu", "csv", { rows: parsed.length, created: preview.willCreate, updated: preview.willUpdate });
      return { ...preview, saved: true };
    });
  });
}
