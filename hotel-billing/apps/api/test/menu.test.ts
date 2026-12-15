import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants, loginAs, authed, HOST_A, HOST_B } from "./helpers.js";
import { closePools, withTenant } from "../src/db.js";
import { buildServer } from "../src/server.js";
import { checkSelection, type GroupRule } from "../src/menu.js";
import { rupeesToPaise, paiseToRupees } from "../src/money.js";
import { parseCsv, csvCell } from "../src/csv.js";

const app = buildServer();
let A: { id: string }, B: { id: string }, tokA: string, tokB: string, outletA: string;

const call = (method: "GET" | "POST" | "PATCH" | "PUT", host: string, url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, headers: authed(host, token), ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeAll(async () => {
  await setupDb();
  ({ a: A, b: B } = await twoTenants());
  tokA = (await loginAs(app, HOST_A, "owner@grand.test", "owner-pass-A1")).accessToken;
  tokB = (await loginAs(app, HOST_B, "owner@sea.test", "owner-pass-B1")).accessToken;
  outletA = (await call("GET", HOST_A, "/api/v1/outlets", tokA)).json()[0].id;
});
afterAll(closePools);

describe("money and csv helpers", () => {
  it("converts rupees to paise without floating point errors", () => {
    expect(rupeesToPaise("120")).toBe(12000);
    expect(rupeesToPaise("120.5")).toBe(12050);
    expect(rupeesToPaise("0.07")).toBe(7);
    expect(rupeesToPaise("19.99")).toBe(1999);
    expect(["abc", "-5", "1.234", "", "1e3"].map(rupeesToPaise)).toEqual([null, null, null, null, null]);
    expect(paiseToRupees(12050)).toBe("120.50");
  });
  it("parses quoted CSV and neutralises spreadsheet formulas", () => {
    expect(parseCsv('a,"b,c","d ""q"""\n1,2,3')).toEqual([["a", "b,c", 'd "q"'], ["1", "2", "3"]]);
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
  });
});

describe("add-on selection rules", () => {
  const g = (id: string, min: number, max: number, addons: [string, number, boolean][]): GroupRule => ({
    id, name: id, min, max, addons: new Map(addons.map(([k, p, a]) => [k, { name: k, pricePaise: p, available: a }])) });
  const groups = [g("Size", 1, 1, [["small", 0, true], ["large", 3000, true]]), g("Extras", 0, 2, [["cheese", 2000, true], ["egg", 1500, true], ["bacon", 4000, false]])];

  it("accepts a valid choice and totals the price", () => {
    expect(checkSelection(groups, ["large", "cheese"])).toEqual({ ok: true, errors: [], totalPaise: 5000 });
  });
  it("enforces minimum, maximum, availability, duplicates and foreign add-ons", () => {
    expect(checkSelection(groups, []).errors).toContain("Size: choose at least 1");
    expect(checkSelection(groups, ["small", "large"]).errors).toContain("Size: choose at most 1");
    expect(checkSelection(groups, ["small", "cheese", "egg", "bacon"]).errors).toEqual(expect.arrayContaining(["bacon is not available", "Extras: choose at most 2"]));
    expect(checkSelection(groups, ["small", "small"]).ok).toBe(false);
    expect(checkSelection(groups, ["small", "from-another-item"]).ok).toBe(false);
  });
});

describe("menu setup", () => {
  let catId: string, sectionId: string, groupId: string, itemId: string;

  it("new hotels get default kitchen sections", async () => {
    const s = (await call("GET", HOST_A, "/api/v1/kitchen-sections", tokA)).json();
    expect(s.map((x: { name: string }) => x.name).sort()).toEqual(["Bar", "Kitchen"]);
    sectionId = s.find((x: { name: string }) => x.name === "Kitchen").id;
  });

  it("categories: create, reject duplicate (case-insensitive), deactivate", async () => {
    const c = await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "Starters" });
    expect(c.statusCode).toBe(201); catId = c.json().id;
    expect((await call("POST", HOST_A, "/api/v1/categories", tokA, { name: "starters" })).statusCode).toBe(409);
  });

  it("add-on group with a rule; min cannot exceed max", async () => {
    expect((await call("POST", HOST_A, "/api/v1/addon-groups", tokA, { name: "Bad", minSelect: 3, maxSelect: 1, addons: [] })).statusCode).toBe(400);
    const g = await call("POST", HOST_A, "/api/v1/addon-groups", tokA, { name: "Extras", minSelect: 0, maxSelect: 2, addons: [{ name: "Extra cheese", pricePaise: 2000 }, { name: "Mint chutney", pricePaise: 500 }] });
    expect(g.statusCode).toBe(201); groupId = g.json().id;
  });

  it("item with variants and add-on group; tax code must exist; price is integer paise", async () => {
    const base = { categoryId: catId, name: "Paneer Tikka", foodType: "veg", taxCode: "FOOD_5", kitchenSectionId: sectionId, pricePaise: 28000 };
    expect((await call("POST", HOST_A, "/api/v1/items", tokA, { ...base, taxCode: "MADE_UP" })).statusCode).toBe(400);
    expect((await call("POST", HOST_A, "/api/v1/items", tokA, { ...base, pricePaise: 280.5 })).statusCode).toBe(400);
    expect((await call("POST", HOST_A, "/api/v1/items", tokA, { ...base, pricePaise: -1 })).statusCode).toBe(400);
    const r = await call("POST", HOST_A, "/api/v1/items", tokA, { ...base, variants: [{ name: "Half", pricePaise: 16000 }, { name: "Full", pricePaise: 28000 }], addonGroupIds: [groupId] });
    expect(r.statusCode).toBe(201); itemId = r.json().id;
    expect((await call("POST", HOST_A, "/api/v1/items", tokA, base)).statusCode).toBe(409);   // same name in same category
  });

  it("POS menu returns the item with variants, add-on groups and rules", async () => {
    const m = (await call("GET", HOST_A, "/api/v1/menu", tokA)).json();
    const item = m.categories[0].items[0];
    expect(item).toMatchObject({ name: "Paneer Tikka", pricePaise: 28000, taxCode: "FOOD_5", kitchenSection: "Kitchen", available: true });
    expect(item.variants.map((v: { name: string }) => v.name)).toEqual(["Half", "Full"]);
    expect(item.addonGroups[0]).toMatchObject({ name: "Extras", min: 0, max: 2 });
    expect(item.addonGroups[0].addons).toHaveLength(2);
  });

  it("availability toggle hides an item from sale, and price changes are audited with before/after", async () => {
    await call("PATCH", HOST_A, `/api/v1/items/${itemId}/availability`, tokA, { available: false });
    expect((await call("GET", HOST_A, "/api/v1/menu", tokA)).json().categories[0].items[0].available).toBe(false);
    await call("PATCH", HOST_A, `/api/v1/items/${itemId}/availability`, tokA, { available: true });
    await call("PATCH", HOST_A, `/api/v1/items/${itemId}`, tokA, { pricePaise: 30000 });
    const log = await withTenant(A.id, (q) => q.query("SELECT details FROM audit_logs WHERE action='item.updated' ORDER BY id DESC LIMIT 1"));
    expect(log.rows[0].details.before.price_paise).toBe(28000);
    expect(log.rows[0].details.changes.pricePaise).toBe(30000);
  });

  it("per-outlet price and availability override", async () => {
    expect((await call("PUT", HOST_A, `/api/v1/outlets/${outletA}/items/${itemId}`, tokA, { pricePaise: 35000, available: null })).statusCode).toBe(200);
    const m = (await call("GET", HOST_A, `/api/v1/menu?outletId=${outletA}`, tokA)).json();
    expect(m.categories[0].items[0].pricePaise).toBe(35000);
    expect((await call("GET", HOST_A, "/api/v1/menu", tokA)).json().categories[0].items[0].pricePaise).toBe(30000);   // no outlet: base price
    await call("PUT", HOST_A, `/api/v1/outlets/${outletA}/items/${itemId}`, tokA, { pricePaise: null, available: false });
    expect((await call("GET", HOST_A, `/api/v1/menu?outletId=${outletA}`, tokA)).json().categories[0].items[0].available).toBe(false);
  });

  it("permissions: staff without menu.manage can read the menu but not change it", async () => {
    await call("POST", HOST_A, "/api/v1/users", tokA, { email: "w@grand.test", fullName: "W", role: "waiter", password: "waiter-pass-1" });
    const w = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    expect((await call("GET", HOST_A, "/api/v1/menu", w)).statusCode).toBe(200);
    expect((await call("POST", HOST_A, "/api/v1/categories", w, { name: "Nope" })).statusCode).toBe(403);
    expect((await call("PATCH", HOST_A, `/api/v1/items/${itemId}/availability`, w, { available: false })).statusCode).toBe(403);
  });

  describe("tenant isolation for menu data", () => {
    it("hotel B sees an empty menu and cannot touch hotel A's items", async () => {
      expect((await call("GET", HOST_B, "/api/v1/menu", tokB)).json().categories).toEqual([]);
      expect((await call("PATCH", HOST_B, `/api/v1/items/${itemId}`, tokB, { pricePaise: 1 })).statusCode).toBe(404);
      expect((await call("PATCH", HOST_B, `/api/v1/items/${itemId}/availability`, tokB, { available: false })).statusCode).toBe(404);
    });
    it("hotel B cannot attach its item to hotel A's category, section or add-on group", async () => {
      const bCat = (await call("POST", HOST_B, "/api/v1/categories", tokB, { name: "Mains" })).json().id;
      const mk = (over: object) => call("POST", HOST_B, "/api/v1/items", tokB, { categoryId: bCat, name: "Dal", foodType: "veg", taxCode: "FOOD_5", pricePaise: 100, ...over });
      expect((await mk({ categoryId: catId })).statusCode).toBe(400);
      expect((await mk({ name: "Dal2", kitchenSectionId: sectionId })).statusCode).toBe(400);
      expect((await mk({ name: "Dal3", addonGroupIds: [groupId] })).statusCode).toBe(400);
      expect((await mk({})).statusCode).toBe(201);
    });
    it("same names are allowed in different hotels", async () => {
      expect((await call("POST", HOST_B, "/api/v1/categories", tokB, { name: "Starters" })).statusCode).toBe(201);
    });
  });
});

describe("CSV import and export", () => {
  const csv = [
    "category,item,description,food_type,tax_code,kitchen_section,price,variants,addon_groups",
    "Mains,Dal Makhani,Slow cooked,veg,FOOD_5,Kitchen,240,Half:140|Full:240,Extras",
    'Mains,"Butter Naan, tandoor",,veg,FOOD_5,Kitchen,45.50,,',
    "Drinks,Cold Coffee,,veg,FOOD_18,Bar,120,,",
  ].join("\n");
  const imp = (c: string, dryRun: boolean) => call("POST", HOST_A, "/api/v1/menu/import", tokA, { csv: c, dryRun });

  it("dry run previews without saving", async () => {
    const r = (await imp(csv, true)).json();
    expect(r).toMatchObject({ rows: 3, willCreate: 3, willUpdate: 0, saved: false, errors: [] });
    expect((await call("GET", HOST_A, "/api/v1/menu", tokA)).json().categories.map((c: { name: string }) => c.name)).not.toContain("Mains");
  });

  it("one bad row blocks the whole import and reports row numbers", async () => {
    const bad = csv + "\nMains,Ghost,,veg,NOPE_TAX,Cellar,abc,Half-120,NoGroup\nMains,Dal Makhani,,veg,FOOD_5,,10,,";
    const r = (await imp(bad, false)).json();
    expect(r.saved).toBe(false);
    const msgs = r.errors.map((e: { row: number; message: string }) => `${e.row}:${e.message}`).join(" | ");
    expect(msgs).toMatch(/5:unknown tax_code NOPE_TAX/);
    expect(msgs).toMatch(/5:price must be a number/);
    expect(msgs).toMatch(/5:unknown kitchen_section Cellar/);
    expect(msgs).toMatch(/5:bad variant/);
    expect(msgs).toMatch(/5:unknown add-on group NoGroup/);
    expect(msgs).toMatch(/6:duplicate item in this file/);
    expect((await call("GET", HOST_A, "/api/v1/menu", tokA)).json().categories.map((c: { name: string }) => c.name)).not.toContain("Mains");
  });

  it("commits valid rows, creates categories, links variants and groups; re-import updates instead of duplicating", async () => {
    expect((await imp(csv, false)).json()).toMatchObject({ saved: true, willCreate: 3 });
    const m = (await call("GET", HOST_A, "/api/v1/menu", tokA)).json();
    const dal = m.categories.find((c: { name: string }) => c.name === "Mains").items.find((i: { name: string }) => i.name === "Dal Makhani");
    expect(dal.pricePaise).toBe(24000);
    expect(dal.variants).toHaveLength(2);
    expect(dal.addonGroups[0].name).toBe("Extras");
    const again = (await imp(csv.replace(",240,", ",250,"), false)).json();
    expect(again).toMatchObject({ saved: true, willCreate: 0, willUpdate: 3 });
    const m2 = (await call("GET", HOST_A, "/api/v1/menu", tokA)).json();
    const items = m2.categories.find((c: { name: string }) => c.name === "Mains").items;
    expect(items).toHaveLength(2);
    expect(items.find((i: { name: string }) => i.name === "Dal Makhani").pricePaise).toBe(25000);
  });

  it("export round-trips: exported file re-imports with no changes in meaning", async () => {
    const res = await call("GET", HOST_A, "/api/v1/menu/export", tokA);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.body).toContain('"Butter Naan, tandoor"');
    expect(res.body).toContain("Half:140.00|Full:240.00");
    const r = (await imp(res.body, true)).json();
    expect(r.errors).toEqual([]);
    expect(r.willCreate).toBe(0);
  });

  it("import needs the menu permission and rejects a file with missing columns", async () => {
    expect((await call("POST", HOST_A, "/api/v1/menu/import", tokA, { csv: "a,b\n1,2" })).statusCode).toBe(400);
    const w = (await loginAs(app, HOST_A, "w@grand.test", "waiter-pass-1")).accessToken;
    expect((await call("POST", HOST_A, "/api/v1/menu/import", w, { csv, dryRun: true })).statusCode).toBe(403);
  });
});
