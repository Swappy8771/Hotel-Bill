import type { FastifyInstance } from "fastify";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { getConfig } from "./tenantConfig.js";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

const SAMPLE: { category: string; items: [string, number, string][] }[] = [
  { category: "Starters", items: [["Paneer Tikka", 28000, "veg"], ["Veg Spring Roll", 18000, "veg"], ["Chicken 65", 26000, "non_veg"]] },
  { category: "Main Course", items: [["Dal Makhani", 24000, "veg"], ["Paneer Butter Masala", 29000, "veg"], ["Butter Chicken", 32000, "non_veg"], ["Veg Biryani", 25000, "veg"]] },
  { category: "Breads", items: [["Butter Naan", 4500, "veg"], ["Tandoori Roti", 3000, "veg"]] },
  { category: "Beverages", items: [["Masala Chai", 6000, "veg"], ["Cold Coffee", 12000, "veg"], ["Fresh Lime Soda", 9000, "veg"]] },
];

export function registerOnboardingRoutes(app: FastifyInstance) {
  // What is still left to set up, worked out from the hotel's real data. Shown on the dashboard.
  app.get("/api/v1/onboarding", { preHandler: requireAuth("settings.manage") }, async (req) =>
    withTenant(req.tenantId!, async (q) => {
      const n = async (sql: string) => (await q.query(sql)).rows[0].n as number;
      const t = (await q.query("SELECT gstin, fssai, address FROM tenants")).rows[0];
      const cfg = await getConfig(q);
      const steps = [
        { key: "business", title: "Add your GSTIN and address", hint: "Needed before the first bill", page: "Business", done: !!(t.gstin && t.address) },
        { key: "fssai", title: "Add your FSSAI licence number", hint: "Printed on every bill", page: "Business", done: !!t.fssai },
        { key: "tables", title: "Set up your tables", hint: "Sections and table numbers", page: "Tables", done: (await n("SELECT count(*)::int n FROM dining_tables")) > 0 },
        { key: "menu", title: "Build your menu", hint: "Add items, or load a sample menu to start", page: "Menu", done: (await n("SELECT count(*)::int n FROM items")) > 0 },
        { key: "staff", title: "Add your staff", hint: "Cashiers, waiters, kitchen", page: "Staff", done: (await n("SELECT count(*)::int n FROM users WHERE active")) > 1 },
        { key: "pin", title: "Set a manager approval PIN", hint: "For voids, discounts and refunds", page: "Staff",
          done: (await n("SELECT count(*)::int n FROM users u WHERE u.active AND u.pin_hash IS NOT NULL AND EXISTS (SELECT 1 FROM role_permissions r WHERE r.role=u.role AND r.permission='approvals.grant')")) > 0 },
        { key: "printer", title: "Connect a printer", hint: "Add the printer and a print agent token", page: "Printers",
          done: (await n("SELECT count(*)::int n FROM printers")) > 0 && (await n("SELECT count(*)::int n FROM agent_tokens WHERE revoked_at IS NULL")) > 0 },
        { key: "charges", title: "Check service charge and tax settings", hint: "Service charge, round-off, prefix", page: "Tax and charges", done: (await n("SELECT count(*)::int n FROM tenant_config WHERE key LIKE 'billing.%'")) > 0 },
        { key: "upi", title: "Add your UPI ID", hint: "Shows a payment QR to guests", page: "Tax and charges", optional: true, done: !!cfg["billing.upi_vpa"] },
        { key: "day", title: "Open the day and take a test payment", hint: "Day page", page: "Day", done: (await n("SELECT count(*)::int n FROM business_days")) > 0 },
        { key: "bill", title: "Issue your first bill", hint: "Then check it against the GST rules with your CA", page: "Floor", done: (await n("SELECT count(*)::int n FROM bills")) > 0 },
      ];
      const required = steps.filter((s) => !s.optional);
      return { steps, done: required.filter((s) => s.done).length, total: required.length };
    }));

  // Starts a new hotel with a typical menu to edit, instead of an empty screen. Only when the menu is empty.
  app.post("/api/v1/onboarding/sample-menu", { preHandler: requireAuth("menu.manage") }, async (req, reply) => {
    const out = await withTenant(req.tenantId!, async (q) => {
      if ((await q.query("SELECT 1 FROM items LIMIT 1")).rowCount || (await q.query("SELECT 1 FROM categories LIMIT 1")).rowCount) throw fail(409, "Your menu already has items");
      const ks = (await q.query("SELECT id FROM kitchen_sections WHERE name='Kitchen'")).rows[0]?.id ?? null;
      let items = 0;
      for (const [i, c] of SAMPLE.entries()) {
        const cat = (await q.query("INSERT INTO categories (tenant_id, name, sort_order) VALUES ($1,$2,$3) RETURNING id", [req.tenantId, c.category, i])).rows[0].id;
        for (const [name, price, food] of c.items) {
          await q.query("INSERT INTO items (tenant_id, category_id, name, food_type, tax_code, kitchen_section_id, price_paise) VALUES ($1,$2,$3,$4,'FOOD_5',$5,$6)", [req.tenantId, cat, name, food, ks, price]); items++;
        }
      }
      await q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, details) VALUES ($1,$2,'menu.sample_loaded','menu',$3)", [req.tenantId, req.user!.id, JSON.stringify({ items })]);
      return { categories: SAMPLE.length, items };
    });
    return reply.code(201).send(out);
  });
}
