import { h, mount, toast, makeApi, fmtDate, guarded, table, pill } from "/assets/common.js";
import * as off from "/assets/offline.js";

const root = document.getElementById("root");
// ----- connection and the offline queue -----
const net = { up: navigator.onLine };
const store = off.idbStore(), outbox = off.createOutbox(store);
let flushing = false, syncHook = null, currentOrderId = null, warnedForeign = false;

async function refreshTenant() {                                            // swaps the refresh token for a new login without asking the person
  const rt = sessionStorage.getItem("hb_tenant_refresh"); if (!rt) return false;
  try {
    const res = await fetch("/api/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: rt }) });
    if (!res.ok) return false;
    const t = await res.json(); S.set(t.accessToken); sessionStorage.setItem("hb_tenant_refresh", t.refreshToken); return true;
  } catch { return false; }
}
function setNet(up) { if (net.up === up) return; net.up = up; updateNet(); if (up) doFlush(); }
const S = makeApi("hb_tenant_token", () => showLogin(), { refresh: refreshTenant, onNet: setNet });
const { api } = S;
let me = null, perms = new Set();

// Support hand-off: the token arrives in the URL fragment (never sent to the server), then is cleared.
if (location.hash.startsWith("#imp=")) {
  S.set(decodeURIComponent(location.hash.slice(5)));
  history.replaceState(null, "", location.pathname);
}
const claims = () => { try { return JSON.parse(atob(S.get().split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; } };

function showLogin() {
  const email = h("input", { type: "email", autocomplete: "username" });
  const pw = h("input", { type: "password", autocomplete: "current-password" });
  const go = () => guarded(async () => {
    const r = await api("POST", "/api/v1/auth/login", { email: email.value, password: pw.value });
    S.set(r.accessToken); sessionStorage.setItem("hb_tenant_refresh", r.refreshToken); await boot();
  });
  mount(root, h("div", { class: "login card" }, h("h2", {}, "Hotel Admin"), h("label", {}, "Email"), email, h("label", {}, "Password"), pw,
    h("p", {}, h("button", { onclick: go }, "Sign in"))));
}

const VIEWS = [
  { name: "Dashboard", view: viewDashboard },
  { name: "Business", view: viewBusiness, perm: "settings.manage" },
  { name: "Floor", view: viewFloor, perm: "orders.create" },
  { name: "Kitchen", view: viewKitchen, perm: "orders.create" },
  { name: "Sync", view: viewSync, perm: "orders.create" },
  { name: "Day", view: viewDay, perm: "day.open" },
  { name: "Reports", view: viewReports, perm: "reports.view" },
  { name: "Tables", view: viewTables, perm: "tables.manage" },
  { name: "Printers", view: viewPrinters, perm: "settings.manage" },
  { name: "Menu", view: viewMenu, perm: "menu.manage" },
  { name: "Outlets", view: viewOutlets },
  { name: "Staff", view: viewStaff, perm: "users.manage" },
  { name: "Roles", view: viewRoles, perm: "roles.manage" },
  { name: "Tax and charges", view: viewSettings, perm: "settings.manage" },
  { name: "Activity log", view: viewAudit, perm: "settings.manage" },
];

async function boot() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});      // lets the app open with no internet
  if (!S.get()) return showLogin();
  let r;
  try { r = await api("GET", "/api/v1/me"); off.cache.put(store, "me", r); }
  catch (e) {
    if (e.name !== "NetworkError") { toast(e.message, true); return showLogin(); }
    // No connection at start-up: carry on as the person who was signed in on this device (the sign-in itself is still in this tab).
    const c = await off.cache.get(store, "me");
    if (!c || c.value.user.id !== claims().sub) { toast("No connection. Connect once to sign in.", true); return showLogin(); }
    r = c.value;
  }
  me = r.user; perms = new Set(r.permissions); showShell(perms.has("orders.create") ? "Floor" : "Dashboard");
}

function showShell(active) {
  liveHandler = null; syncHook = null;
  const c = claims(), main = h("main");
  const items = VIEWS.filter((v) => !v.perm || perms.has(v.perm));
  mount(root,
    c.imp ? h("div", { class: "banner" }, "Support session: you are acting as ", me.full_name, ". Every action is logged. PIN and approvals are disabled.") : null,
    h("header", {}, h("h1", {}, "Hotel Admin"), h("span", {}, `${me.full_name} (${me.role})`), perms.has("orders.create") ? h("button", { id: "net", class: "secondary", onclick: () => showShell("Sync") }, "Online") : null,
      h("button", { onclick: async () => {
        const n = (await outbox.counts()).total;
        if (n && !confirm(`${n} change(s) on this device have not reached the server yet. They stay saved and will sync after the next sign-in here. Sign out anyway?`)) return;
        await guarded(() => api("POST", "/api/v1/auth/logout", {})); S.clear(); ws?.close(); showLogin(); } }, "Sign out")),
    h("div", { id: "offline-banner", class: "banner", style: "display:none" }, "You are offline. You can open tables, add items and send orders. They are saved on this device and sent when the connection returns. Billing and payment need the internet."),
    h("div", { class: "layout" }, h("nav", {}, items.map((v) => h("a", { class: v.name === active ? "active" : "", onclick: () => showShell(v.name) }, v.name))), main));
  guarded(() => items.find((v) => v.name === active).view(main));
  updateNet();
}

async function viewDashboard(main) {
  const d = await api("GET", "/api/v1/dashboard");
  mount(main, h("h2", {}, d.name), h("div", { class: "cards" },
    stat(d.outlets, "Outlets"), stat(d.staff, "Active staff"), stat(d.plan, "Plan"), stat(d.sales ?? "Coming soon", "Today's sales")),
    perms.has("settings.manage") ? h("div", { id: "onboarding" }) : null,
    h("h3", {}, "Modules on your plan"),
    h("div", { class: "card" }, d.modules.length ? d.modules.map((m) => h("span", { class: "pill ok", style: "margin-right:6px" }, m.replace("module.", ""))) : h("span", { class: "muted" }, "Core billing only")));
  if (perms.has("settings.manage")) await drawOnboarding();
}
async function drawOnboarding() {
  const host = document.getElementById("onboarding"); if (!host) return;
  const o = await api("GET", "/api/v1/onboarding");
  if (o.done === o.total && o.steps.every((s) => s.done || s.optional)) return mount(host);
  mount(host, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, `Getting started: ${o.done} of ${o.total} done`),
    h("div", { style: "height:8px;background:#e4e7ec;border-radius:99px;margin:6px 0 12px" }, h("div", { style: `height:8px;border-radius:99px;background:var(--ok);width:${Math.round((o.done / o.total) * 100)}%` })),
    o.steps.map((s) => h("div", { class: "line" }, h("div", {}, h("b", {}, `${s.done ? "Done: " : ""}${s.title}`), s.optional ? h("small", { class: "muted" }, " (optional)") : null, h("br"), h("small", { class: "muted" }, s.hint)),
      h("div", {}, s.done ? pill("done", "ok") : h("span", {}, s.key === "menu" && perms.has("menu.manage") ? h("button", { class: "secondary", onclick: () => guarded(async () => { const r = await api("POST", "/api/v1/onboarding/sample-menu", {}); toast(`Loaded ${r.items} sample items. Check the prices and tax codes.`); showShell("Menu"); }) }, "Load sample menu") : null, " ",
        h("button", { onclick: () => showShell(s.page) }, "Set up"))))))); 
}
const stat = (v, l) => h("div", { class: "card stat" }, h("b", {}, v), h("span", {}, l));

async function viewBusiness(main) {
  const b = await api("GET", "/api/v1/business");
  const f = { name: h("input", { value: b.name }), gstin: h("input", { value: b.gstin || "", placeholder: "27AAPFU0939F1ZV" }),
    fssai: h("input", { value: b.fssai || "", placeholder: "14 digits" }), address: h("textarea", { rows: 3 }, b.address || "") };
  mount(main, h("h2", {}, "Business profile"), h("div", { class: "card" },
    h("label", {}, "Business name"), f.name, h("label", {}, "GSTIN"), f.gstin, h("label", {}, "FSSAI licence number (printed on bills)"), f.fssai,
    h("label", {}, "Address"), f.address,
    me.role === "owner" ? h("p", { class: "muted" }, "Your data belongs to you. ", h("a", { href: "#", onclick: (e) => { e.preventDefault(); guarded(async () => {
      const res = await fetch("/api/v1/export", { headers: { authorization: `Bearer ${S.get()}` } }); if (!res.ok) throw new Error((await res.json()).error || "Export failed");
      h("a", { href: URL.createObjectURL(await res.blob()), download: `hotel-data-${new Date().toISOString().slice(0, 10)}.json` }).click(); toast("Download started"); }); } }, "Download everything as a file"), ".") : null,
    h("p", {}, h("button", { onclick: () => guarded(async () => {
      await api("PUT", "/api/v1/business", { name: f.name.value, gstin: f.gstin.value.trim().toUpperCase() || null, fssai: f.fssai.value.trim() || null, address: f.address.value || null });
      toast("Saved"); }) }, "Save"))));
}

async function viewOutlets(main) {
  const list = await api("GET", "/api/v1/outlets"), canEdit = perms.has("settings.manage");
  const name = h("input"), type = h("select", {}, ["restaurant", "bar", "room_service", "banquet", "takeaway"].map((t) => h("option", { value: t }, t)));
  mount(main, h("h2", {}, "Outlets"),
    canEdit ? h("div", { class: "card" }, h("div", { class: "row" }, h("div", {}, h("label", {}, "New outlet name"), name), h("div", {}, h("label", {}, "Type"), type),
      h("button", { onclick: () => guarded(async () => { await api("POST", "/api/v1/outlets", { name: name.value, type: type.value }); showShell("Outlets"); }) }, "Add"))) : null,
    h("div", { class: "card" }, table([{ label: "Name", key: "name" }, { label: "Type", key: "type" },
      { label: "", render: (o) => canEdit ? h("button", { class: "secondary", onclick: () => { const n = prompt("Rename outlet", o.name); if (n) guarded(async () => { await api("PATCH", `/api/v1/outlets/${o.id}`, { name: n }); showShell("Outlets"); }); } }, "Rename") : "" }], list)));
}

const ROLES = ["owner", "manager", "cashier", "waiter", "kitchen", "store"];
async function viewStaff(main) {
  const list = await api("GET", "/api/v1/users");
  const f = { fullName: h("input"), email: h("input", { type: "email" }), password: h("input", { type: "password", placeholder: "8+ characters" }),
    role: h("select", {}, ROLES.map((r) => h("option", { value: r, selected: r === "waiter" }, r))) };
  const pinBox = h("input", { inputmode: "numeric", maxlength: 6, placeholder: "4-6 digits" });
  mount(main, h("h2", {}, "Staff"),
    h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Add staff member"), h("div", { class: "row" },
      h("div", {}, h("label", {}, "Name"), f.fullName), h("div", {}, h("label", {}, "Email"), f.email), h("div", {}, h("label", {}, "Password"), f.password), h("div", {}, h("label", {}, "Role"), f.role),
      h("button", { onclick: () => guarded(async () => { await api("POST", "/api/v1/users", { fullName: f.fullName.value, email: f.email.value, password: f.password.value, role: f.role.value }); toast("Added"); showShell("Staff"); }) }, "Add"))),
    h("div", { class: "card" }, table([{ label: "Name", key: "full_name" }, { label: "Email", key: "email" },
      { label: "Role", render: (u) => { const s = h("select", {}, ROLES.map((r) => h("option", { value: r, selected: r === u.role }, r)));
          s.addEventListener("change", () => guarded(async () => { await api("PATCH", `/api/v1/users/${u.id}`, { role: s.value }); toast("Role changed"); })); return s; } },
      { label: "PIN", render: (u) => pill(u.has_pin ? "set" : "not set", u.has_pin ? "ok" : "") },
      { label: "Active", render: (u) => h("button", { class: u.active ? "secondary" : "", onclick: () => guarded(async () => { await api("PATCH", `/api/v1/users/${u.id}`, { active: !u.active }); showShell("Staff"); }) }, u.active ? "Deactivate" : "Activate") }], list)),
    h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Set my approval PIN"), h("p", { class: "muted" }, "Managers use a PIN to approve voids, discounts and refunds."),
      h("div", { class: "row" }, pinBox, h("button", { onclick: () => guarded(async () => { await api("POST", "/api/v1/me/pin", { pin: pinBox.value }); toast("PIN saved"); pinBox.value = ""; showShell("Staff"); }) }, "Save PIN"))));
}

async function viewRoles(main) {
  const d = await api("GET", "/api/v1/roles");
  mount(main, h("h2", {}, "Roles and permissions"), h("p", { class: "muted" }, "Changes apply immediately. The owner always keeps user, role and settings management."),
    ROLES.map((role) => {
      const boxes = d.permissions.map((p) => h("input", { type: "checkbox", value: p, checked: d.matrix[role].includes(p) }));
      return h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, role),
        h("div", { class: "perm-grid" }, boxes.map((b) => h("label", {}, b, b.value))),
        h("p", {}, h("button", { onclick: () => guarded(async () => { await api("PUT", `/api/v1/roles/${role}/permissions`, { permissions: boxes.filter((b) => b.checked).map((b) => b.value) }); toast(`${role} saved`); }) }, "Save")));
    }));
}

async function viewSettings(main) {
  const [s, rates] = await Promise.all([api("GET", "/api/v1/settings"), api("GET", "/api/v1/gst-rates")]);
  const row = (key, label, kind) => {
    const v = s.values[key];
    const input = kind === "bool" ? h("input", { type: "checkbox", checked: v, style: "width:auto" }) :
      kind === "choice" ? h("select", {}, ["nearest_rupee", "none", "up", "down"].map((o) => h("option", { value: o, selected: o === v }, o))) :
      h("input", { type: kind === "num" ? "number" : "text", value: kind === "rupees" ? toRupees(v) : v });
    const read = () => kind === "bool" ? input.checked : kind === "num" ? Number(input.value) : kind === "rupees" ? (toPaise(input.value) ?? NaN) : key === "billing.invoice_prefix" ? input.value.toUpperCase() : input.value;
    return h("tr", {}, h("td", {}, label), h("td", {}, input), h("td", {}, h("button", { class: "secondary", onclick: () => guarded(async () => { await api("PUT", `/api/v1/settings/${key}`, { value: read() }); toast("Saved"); }) }, "Save")));
  };
  mount(main, h("h2", {}, "Tax and charges"), h("div", { class: "card" }, h("table", {}, h("tbody", {},
    row("billing.service_charge_percent", "Service charge %", "num"), row("billing.service_charge_default_on", "Service charge on by default", "bool"),
    row("billing.price_includes_tax", "Menu prices include tax", "bool"), row("billing.round_off", "Round-off", "choice"),
    row("billing.composition_scheme", "Composition scheme (no GST on bill)", "bool"), row("billing.invoice_prefix", "Invoice number prefix (1 to 4 capital letters)", "text"), row("billing.upi_vpa", "UPI ID for the payment QR (e.g. shop@okbank)", "text"),
    row("billing.packaging_charge_paise", "Packaging charge per takeaway or delivery order (Rs)", "rupees"), row("billing.delivery_charge_paise", "Delivery charge per delivery order (Rs)", "rupees"),
    row("locale.timezone", "Timezone", "text")))),
    h("h3", {}, "GST rates in force today"), h("p", { class: "muted" }, "Set by the platform. Items will pick from these in the menu."),
    h("div", { class: "card" }, table([{ label: "Code", key: "code" }, { label: "Rate %", key: "rate_percent" }], rates)));
}

async function viewAudit(main) {
  const rows = await api("GET", "/api/v1/audit");
  mount(main, h("h2", {}, "Activity log"), h("div", { class: "card" }, table([
    { label: "When", render: (r) => fmtDate(r.created_at) }, { label: "Action", key: "action" }, { label: "Details", render: (r) => (r.details ? JSON.stringify(r.details) : "") }], rows)));
}


// ---------- Menu ----------
const toPaise = (txt) => { const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(String(txt).trim()); return m ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0")) : null; };
const toRupees = (p) => `${Math.floor(p / 100)}.${String(p % 100).padStart(2, "0")}`;
const FOOD = { veg: "Veg", non_veg: "Non-veg", egg: "Egg", none: "Other" };
let menuTab = "Items";

async function viewMenu(main) {
  const tabs = ["Items", "Add-on groups", "Categories", "Import / export"];
  const body = h("div");
  mount(main, h("h2", {}, "Menu"), h("div", { class: "row", style: "margin-bottom:12px" }, tabs.map((t) =>
    h("button", { class: t === menuTab ? "" : "secondary", onclick: () => { menuTab = t; showShell("Menu"); } }, t))), body);
  const fn = { "Items": menuItems, "Add-on groups": menuGroups, "Categories": menuCategories, "Import / export": menuImport }[menuTab];
  await fn(body);
}

async function menuItems(body) {
  const [items, cats, sections, groups, rates] = await Promise.all([api("GET", "/api/v1/items"), api("GET", "/api/v1/categories"),
    api("GET", "/api/v1/kitchen-sections"), api("GET", "/api/v1/addon-groups"), api("GET", "/api/v1/gst-rates")]);
  const catName = (id) => cats.find((c) => c.id === id)?.name || "-";
  const editor = h("div");
  const edit = (it) => {
    const f = { name: h("input", { value: it?.name || "" }), cat: h("select", {}, cats.filter((c) => c.active).map((c) => h("option", { value: c.id, selected: c.id === it?.category_id }, c.name))),
      food: h("select", {}, Object.entries(FOOD).map(([k, v]) => h("option", { value: k, selected: k === (it?.food_type || "veg") }, v))),
      tax: h("select", {}, rates.map((r) => h("option", { value: r.code, selected: r.code === it?.tax_code }, `${r.code} (${r.rate_percent}%)`))),
      sec: h("select", {}, [h("option", { value: "" }, "None"), ...sections.map((x) => h("option", { value: x.id, selected: x.id === it?.kitchen_section_id }, x.name))]),
      price: h("input", { value: it ? toRupees(it.price_paise) : "", placeholder: "0.00" }),
      variants: h("textarea", { rows: 3, placeholder: "One per line:  Half:140   Full:240" }, (it?.variants || []).map((v) => `${v.name}:${toRupees(v.pricePaise)}`).join("\n")),
      desc: h("input", { value: it?.description || "" }) };
    const gboxes = groups.map((g) => h("input", { type: "checkbox", value: g.id, checked: it?.addonGroupIds?.includes(g.id) }));
    const save = () => guarded(async () => {
      const price = toPaise(f.price.value); if (price === null) throw new Error("Price must look like 120 or 120.50");
      const variants = f.variants.value.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [n, p] = l.split(":"); const pp = toPaise(p || ""); if (!n || pp === null) throw new Error(`Bad variant line: ${l}`); return { name: n.trim(), pricePaise: pp }; });
      const body = { categoryId: f.cat.value, name: f.name.value, description: f.desc.value || null, foodType: f.food.value, taxCode: f.tax.value,
        kitchenSectionId: f.sec.value || null, pricePaise: price, variants, addonGroupIds: gboxes.filter((b) => b.checked).map((b) => b.value) };
      await api(it ? "PATCH" : "POST", it ? `/api/v1/items/${it.id}` : "/api/v1/items", body); toast("Saved"); showShell("Menu");
    });
    mount(editor, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, it ? `Edit ${it.name}` : "New item"),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Name"), f.name), h("div", {}, h("label", {}, "Category"), f.cat), h("div", {}, h("label", {}, "Type"), f.food)),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Price (Rs)"), f.price), h("div", {}, h("label", {}, "Tax code"), f.tax), h("div", {}, h("label", {}, "Kitchen section"), f.sec)),
      h("label", {}, "Description"), f.desc, h("label", {}, "Variants (optional, replace the base price when chosen)"), f.variants,
      groups.length ? h("div", {}, h("label", {}, "Add-on groups"), h("div", { class: "perm-grid" }, gboxes.map((b, i) => h("label", {}, b, groups[i].name)))) : null,
      h("p", {}, h("button", { onclick: save }, "Save item"), " ", h("button", { class: "secondary", onclick: () => mount(editor) }, "Cancel"))));
    editor.scrollIntoView({ behavior: "smooth" });
  };
  mount(body, h("p", {}, h("button", { onclick: () => cats.length ? edit(null) : toast("Create a category first", true) }, "Add item")), editor,
    h("div", { class: "card" }, table([
      { label: "Item", render: (i) => h("span", {}, i.name, i.active ? "" : " ", i.active ? null : pill("hidden", "bad")) },
      { label: "Category", render: (i) => catName(i.category_id) }, { label: "Type", render: (i) => FOOD[i.food_type] },
      { label: "Price", render: (i) => `Rs ${toRupees(i.price_paise)}${i.variants.length ? ` (+${i.variants.length} variants)` : ""}` }, { label: "Tax", key: "tax_code" },
      { label: "In stock", render: (i) => { const c = h("input", { type: "checkbox", checked: i.available, style: "width:auto" });
        c.addEventListener("change", () => guarded(async () => { await api("PATCH", `/api/v1/items/${i.id}/availability`, { available: c.checked }); toast(c.checked ? "Back in stock" : "Marked out of stock"); })); return c; } },
      { label: "", render: (i) => h("button", { class: "secondary", onclick: () => edit(i) }, "Edit") },
    ], items, "No items yet. Add one, or import a CSV.")));
}

async function menuGroups(body) {
  const groups = await api("GET", "/api/v1/addon-groups");
  const editor = h("div");
  const edit = (g) => {
    const name = h("input", { value: g?.name || "" }), min = h("input", { type: "number", min: 0, value: g?.min_select ?? 0 }), max = h("input", { type: "number", min: 1, value: g?.max_select ?? 1 });
    const addons = h("textarea", { rows: 5, placeholder: "One per line:  Extra cheese:20" }, (g?.addons || []).map((a) => `${a.name}:${toRupees(a.price_paise)}`).join("\n"));
    const save = () => guarded(async () => {
      const list = addons.value.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.lastIndexOf(":"); const n = i < 0 ? l : l.slice(0, i); const p = i < 0 ? 0 : toPaise(l.slice(i + 1)); if (!n || p === null) throw new Error(`Bad line: ${l}`); return { name: n.trim(), pricePaise: p }; });
      const b = { name: name.value, minSelect: Number(min.value), maxSelect: Number(max.value), addons: list };
      await api(g ? "PATCH" : "POST", g ? `/api/v1/addon-groups/${g.id}` : "/api/v1/addon-groups", b); toast("Saved"); showShell("Menu");
    });
    mount(editor, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, g ? `Edit ${g.name}` : "New add-on group"),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Group name"), name), h("div", {}, h("label", {}, "Customer must choose at least"), min), h("div", {}, h("label", {}, "At most"), max)),
      h("label", {}, "Add-ons (name:price in Rs)"), addons, h("p", {}, h("button", { onclick: save }, "Save group"), " ", h("button", { class: "secondary", onclick: () => mount(editor) }, "Cancel"))));
  };
  mount(body, h("p", {}, h("button", { onclick: () => edit(null) }, "Add group")), editor, h("div", { class: "card" }, table([
    { label: "Group", key: "name" }, { label: "Rule", render: (g) => `choose ${g.min_select} to ${g.max_select}` },
    { label: "Add-ons", render: (g) => g.addons.map((a) => `${a.name} (Rs ${toRupees(a.price_paise)})`).join(", ") },
    { label: "", render: (g) => h("button", { class: "secondary", onclick: () => edit(g) }, "Edit") }], groups, "No add-on groups yet")));
}

async function menuCategories(body) {
  const cats = await api("GET", "/api/v1/categories"), name = h("input");
  mount(body, h("div", { class: "card" }, h("div", { class: "row" }, h("div", {}, h("label", {}, "New category"), name),
    h("button", { onclick: () => guarded(async () => { await api("POST", "/api/v1/categories", { name: name.value }); showShell("Menu"); }) }, "Add"))),
    h("div", { class: "card" }, table([{ label: "Category", key: "name" }, { label: "Status", render: (c) => pill(c.active ? "shown" : "hidden", c.active ? "ok" : "bad") },
      { label: "", render: (c) => h("span", {}, h("button", { class: "secondary", onclick: () => { const n = prompt("Rename category", c.name); if (n) guarded(async () => { await api("PATCH", `/api/v1/categories/${c.id}`, { name: n }); showShell("Menu"); }); } }, "Rename"), " ",
        h("button", { class: "secondary", onclick: () => guarded(async () => { await api("PATCH", `/api/v1/categories/${c.id}`, { active: !c.active }); showShell("Menu"); }) }, c.active ? "Hide" : "Show")) }], cats)));
}

async function menuImport(body) {
  const file = h("input", { type: "file", accept: ".csv,text/csv" }), out = h("div");
  let text = "";
  file.addEventListener("change", async () => { text = file.files[0] ? await file.files[0].text() : ""; });
  const run = (dryRun) => guarded(async () => {
    if (!text) throw new Error("Choose a CSV file first");
    const r = await api("POST", "/api/v1/menu/import", { csv: text, dryRun });
    mount(out, h("div", { class: "card" }, h("p", {}, `${r.rows} valid rows: ${r.willCreate} new, ${r.willUpdate} to update. ${r.saved ? "Saved." : "Nothing saved yet."}`),
      r.errors.length ? table([{ label: "Row", key: "row" }, { label: "Problem", key: "message" }], r.errors) : h("p", { class: "muted" }, dryRun ? "No problems found. You can import now." : "")));
  });
  const download = () => guarded(async () => {
    const res = await fetch("/api/v1/menu/export", { headers: { authorization: `Bearer ${S.get()}` } });
    if (!res.ok) throw new Error("Export failed");
    const a = h("a", { href: URL.createObjectURL(await res.blob()), download: "menu.csv" }); a.click();
  });
  mount(body, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Export"), h("p", { class: "muted" }, "Download the current menu as CSV. Edit it in a spreadsheet and import it back."), h("button", { onclick: download }, "Download menu.csv")),
    h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Import"),
      h("p", { class: "muted" }, "Columns: category, item, description, food_type, tax_code, kitchen_section, price, variants (Half:120|Full:220), addon_groups (Name1|Name2). Items with the same category and name are updated. If any row has a problem, nothing is imported."),
      file, h("p", {}, h("button", { class: "secondary", onclick: () => run(true) }, "Check file"), " ", h("button", { onclick: () => run(false) }, "Import")), out));
}

// ---------- Offline: the queue, sending it, and the Sync page ----------
const kickFlush = () => { if (net.up) setTimeout(doFlush, 0); };

async function updateNet() {
  const btn = document.getElementById("net"), banner = document.getElementById("offline-banner"); if (!btn) return;
  const c = await outbox.counts();
  btn.className = !net.up || c.conflicts ? "danger" : "secondary";
  btn.textContent = c.conflicts ? `${c.conflicts} need attention` : !net.up ? `Offline${c.queued ? ` - ${c.queued} waiting` : ""}` : c.queued ? `Syncing ${c.queued}...` : "Online";
  if (banner) banner.style.display = net.up ? "none" : "";
}

// Sends one queued change. Every change carries its own id as an idempotency key, so a repeat after a dropped connection is harmless.
async function send(op) {
  let res;
  try {
    res = await fetch(op.url, { method: op.method, body: JSON.stringify(op.body), headers: { "content-type": "application/json", authorization: `Bearer ${S.get()}`, "idempotency-key": op.id, "x-queued-at": op.queuedAt } });
  } catch { setNet(false); throw new off.NetworkError(); }
  setNet(true);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function doFlush() {
  if (flushing || !S.get() || !me) return null;
  const waiting = await outbox.list();
  if (!waiting.some((o) => o.status === "queued")) { updateNet(); return null; }
  if (waiting.some((o) => o.by && o.by !== me.id)) {                      // someone else's unsent work is on this device
    if (!warnedForeign) { warnedForeign = true; toast("Changes made by another person are waiting on this device. They must sign in to send them.", true); }
    return null;
  }
  flushing = true;
  try {
    const r = await off.flush(outbox, { send, refreshAuth: refreshTenant });
    await off.localOrders.prune(store, outbox);
    if (r.merged.length) toast("A table was also opened on another device. Your items were added to that order.");
    if (r.conflicts.length) toast(`${r.conflicts.length} change(s) could not be saved. Open Sync to see why.`, true);
    else if (r.synced.length) toast(`Synced ${r.synced.length} change(s)`);
    if (r.stopped === "auth") toast("Sign in again to finish syncing. Your work is safe on this device.", true);
    await updateNet(); syncHook?.(r); reloadFloor?.();
    return r;
  } finally { flushing = false; }
}
window.addEventListener("online", () => setNet(true));
window.addEventListener("offline", () => setNet(false));
setInterval(() => { if (S.get()) doFlush(); }, 15000);

// A new order made on this device. It gets its own id, so everything that follows can refer to it before the server has heard of it.
async function openLocal(o) {
  await off.localOrders.save(store, off.newLocalOrder({ ...o, captainName: me.full_name }));
  await outbox.enqueue({ ...off.ops.open(o), by: me.id });
  await updateNet(); kickFlush();
}

async function viewSync(main) {
  current = "Sync";
  const list = await outbox.list(), c = await outbox.counts();
  const describe = async (o) => {
    const local = await off.localOrders.get(store, o.orderId);
    const what = o.kind === "open" ? "Opened an order" : o.kind === "kot" ? "Sent to the kitchen" : `Added ${local?.lines.find((l) => l.id === o.lineId)?.name ?? "an item"}`;
    return `${what}${local?.tableNumber ? ` (table ${local.tableNumber})` : ""}`;
  };
  const rows = await Promise.all(list.map(async (o) => ({ ...o, text: await describe(o) })));
  mount(main, h("h2", {}, "Sync"),
    h("div", { class: "card" }, h("p", {}, net.up ? pill("Connected", "ok") : pill("Offline", "bad"), ` ${c.queued} waiting - ${c.conflicts} need attention`),
      h("p", { class: "muted" }, "Orders, items and kitchen requests made without a connection wait here and are sent automatically. Billing and payment always need the internet."),
      h("button", { onclick: () => guarded(async () => { const r = await doFlush(); if (!r) toast(net.up ? "Nothing to send" : "Still offline", !net.up); showShell("Sync"); }) }, "Sync now")),
    h("div", { class: "card" }, rows.length ? table([{ label: "Made at", render: (o) => fmtDate(o.queuedAt) }, { label: "What", key: "text" },
      { label: "Status", render: (o) => o.status === "conflict" ? pill("needs attention", "bad") : pill("waiting") }, { label: "Problem", render: (o) => o.error || "" },
      { label: "", render: (o) => o.status === "conflict" ? h("span", {}, h("button", { class: "secondary", onclick: () => guarded(async () => { await outbox.retry(o.id); await doFlush(); showShell("Sync"); }) }, "Try again"), " ",
        h("button", { class: "danger", onclick: () => confirm("Throw this change away? It will not be saved.") && guarded(async () => { o.kind === "open" ? await outbox.discardOrder(o.orderId) : await outbox.remove(o.id); await off.localOrders.prune(store, outbox); showShell("Sync"); }) }, "Discard")) : "" }], rows)
      : h("p", { class: "muted" }, "Everything is saved on the server.")));
}

// ---------- Floor, orders, tables ----------
const rs = (p) => `Rs ${toRupees(p)}`;
let outletId = sessionStorage.getItem("hb_outlet") || "", current = "", reloadFloor = null, ws = null, liveHandler = null;

function connectLive() {          // live table status. Reconnects by itself; the token is sent as the first message, never in the URL.
  if (ws || !S.get()) return;
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ type: "auth", token: S.get() }));
  sock.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "ready") setLive(true);
    if (m.type === "floor.changed" && (!m.outletId || m.outletId === outletId)) reloadFloor?.();
    if (m.type === "print.failed") toast("A ticket could not be printed. Check Printers.", true);
    liveHandler?.(m); };
  sock.onclose = () => { ws = null; setLive(false); if (S.get()) setTimeout(connectLive, 3000); };
}
const setLive = (on) => { const d = document.getElementById("live"); if (d) d.className = "live" + (on ? " on" : ""); };

async function pickOutlet(root) {
  let outlets;
  try { outlets = await api("GET", "/api/v1/outlets"); off.cache.put(store, "outlets", outlets); }
  catch (e) { if (e.name !== "NetworkError") throw e; const c = await off.cache.get(store, "outlets"); if (!c) throw e; outlets = c.value; }
  if (!outlets.find((o) => o.id === outletId)) outletId = outlets[0]?.id || "";
  sessionStorage.setItem("hb_outlet", outletId);
  const sel = h("select", { style: "width:auto" }, outlets.map((o) => h("option", { value: o.id, selected: o.id === outletId }, o.name)));
  sel.addEventListener("change", () => { outletId = sel.value; sessionStorage.setItem("hb_outlet", outletId); showShell(current); });
  return sel;
}

async function viewFloor(main) {
  current = "Floor"; connectLive();
  const sel = await pickOutlet();
  const grid = h("div"), boards = h("div");
  const load = async () => {
    if (!outletId) return mount(grid, h("p", { class: "muted" }, "Add an outlet first."));
    let floor, open, stale = null;
    try {
      [floor, open] = await Promise.all([api("GET", `/api/v1/outlets/${outletId}/floor`), api("GET", `/api/v1/orders?outletId=${outletId}&status=open`)]);
      off.cache.put(store, `floor:${outletId}`, { floor, open });                                 // kept for the next time the connection drops
      api("GET", `/api/v1/menu?outletId=${outletId}`).then((m) => off.cache.put(store, `menu:${outletId}`, m)).catch(() => {});
    } catch (e) {
      if (e.name !== "NetworkError") throw e;
      const c = await off.cache.get(store, `floor:${outletId}`);
      if (!c) throw new Error("No connection, and this device has not stored the floor yet. Open the Floor page once while online.");
      ({ floor, open } = c.value); stale = c.takenAt;
    }
    for (const o of (await off.localOrders.list(store)).filter((x) => x.outletId === outletId && x.status === "open")) {    // orders made on this device that the server has not seen yet
      const t = floor.sections.flatMap((s) => s.tables).find((x) => x.id === o.tableId);
      const mine = { id: o.id, pax: o.pax, itemCount: o.lines.filter((l) => l.status !== "cancelled").length, totalPaise: o.subtotalPaise, captain: o.captainName, local: true };
      if (t && !t.order) { t.status = "running"; t.order = mine; } else if (!t) open = [...open.filter((x) => x.id !== o.id), o];
    }
    mount(grid, stale ? h("div", { class: "banner" }, `Offline: showing the floor as it was at ${new Date(stale).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Tables may have changed. What you do here is saved and sent when the connection returns.`) : null, floor.sections.length ? floor.sections.map((sec) => h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, sec.name),
      sec.tables.length ? h("div", { class: "tables" }, sec.tables.filter((t) => t.active).map((t) => h("div", { class: `tcard ${t.status}`, onclick: () => tapTable(t) },
        h("b", {}, t.number), t.order ? h("small", {}, `${t.order.pax} guests - ${t.order.itemCount} items`) : h("small", {}, `${t.capacity} seats`), t.order?.local ? h("small", {}, h("b", {}, "Not synced yet")) : null, t.status === "billed" ? h("small", {}, h("b", {}, "Bill issued")) : null, t.status === "cleaning" ? h("small", {}, h("b", {}, "Being cleaned"), " ", h("a", { href: "#", onclick: (e) => { e.stopPropagation(); e.preventDefault(); guarded(async () => { await api("POST", `/api/v1/tables/${t.id}/clean`, {}); load(); }); } }, "Mark clean")) : null,
        t.order ? h("small", {}, rs(t.order.totalPaise)) : null, t.order?.captain ? h("small", {}, t.order.captain) : null))) : h("p", { class: "muted" }, "No tables in this section."))) :
      h("div", { class: "card" }, h("p", {}, "No tables yet. "), perms.has("tables.manage") ? h("button", { onclick: () => showShell("Tables") }, "Set up tables") : null));
    const other = open.filter((o) => o.type !== "dine_in");
    mount(boards, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Takeaway and delivery"),
      other.length ? table([{ label: "Token", render: (o) => (o.tokenNo ? `#${o.tokenNo}` : "(on sync)") }, { label: "Type", key: "type" }, { label: "Customer", render: (o) => o.customerName || o.customerPhone || "-" },
        { label: "Items", render: (o) => o.lines.filter((l) => l.status !== "cancelled").length }, { label: "Total", render: (o) => rs(o.subtotalPaise) },
        { label: "", render: (o) => h("button", { class: "secondary", onclick: () => showOrder(o.id) }, "Open") }], other) : h("p", { class: "muted" }, "None open")));
  };
  reloadFloor = () => { if (current === "Floor") guarded(load); };
  const tapTable = (t) => t.order ? showOrder(t.order.id) : t.status === "cleaning" && !confirm(`Table ${t.number} is being cleaned. Press OK to seat guests now, or Cancel if it is still being cleaned.`) ? null : guarded(async () => {
    const pax = Number(prompt(`Guests at table ${t.number}?`, String(Math.min(2, t.capacity)))); if (!pax) return;
    const base = { id: crypto.randomUUID(), outletId, type: "dine_in", tableId: t.id, pax };
    if (net.up) {
      try { const o = await api("POST", "/api/v1/orders", base, { "idempotency-key": base.id }); return showOrder(o.id); }
      catch (e) { if (e.name !== "NetworkError") throw e; }                                      // the connection just dropped: carry on from this device
    }
    await openLocal({ ...base, tableNumber: t.number }); showOrder(base.id);
  });
  const newOrder = (type) => guarded(async () => {
    const body = { outletId, type };
    if (type === "delivery") { body.customerPhone = prompt("Customer phone (with country code or 10 digits)"); body.deliveryAddress = prompt("Delivery address"); if (!body.customerPhone || !body.deliveryAddress) return; }
    else { const n = prompt("Customer name (optional)"); if (n) body.customerName = n; }
    body.id = crypto.randomUUID();
    if (net.up) {
      try { const o = await api("POST", "/api/v1/orders", body, { "idempotency-key": body.id }); return showOrder(o.id); }
      catch (e) { if (e.name !== "NetworkError") throw e; }
    }
    await openLocal(body); showOrder(body.id);
  });
  mount(main, h("div", { class: "row", style: "align-items:center;margin-bottom:12px" }, h("h2", { style: "margin:0;flex:0" }, "Floor"), sel,
    h("span", { style: "flex:0" }, h("span", { id: "live", class: "live" }), h("span", { class: "muted" }, "live")),
    h("button", { class: "secondary", onclick: () => newOrder("takeaway") }, "New takeaway"), h("button", { class: "secondary", onclick: () => newOrder("delivery") }, "New delivery")), grid, boards);
  await load();
  setLive(!!ws && ws.readyState === 1);
}

async function showOrder(orderId) {
  current = "Order"; reloadFloor = null;
  const main = document.querySelector("main"); await guarded(() => viewOrder(main, orderId));
}

async function viewOrder(main, orderId) {
  currentOrderId = orderId;
  let order, bills = [];
  const mine = await off.localOrders.get(store, orderId);                                              // an order with changes that are still waiting to sync
  if (mine && (mine.local || await outbox.hasOps(orderId))) order = mine;
  else {
    try { [order, bills] = await Promise.all([api("GET", `/api/v1/orders/${orderId}`), api("GET", `/api/v1/orders/${orderId}/bills`)]); off.cache.put(store, `order:${orderId}`, order); }
    catch (e) { if (e.name !== "NetworkError") throw e; const c = await off.cache.get(store, `order:${orderId}`); if (!c) throw e; order = c.value; }
  }
  let menu;
  try { menu = await api("GET", `/api/v1/menu?outletId=${order.outletId}`); off.cache.put(store, `menu:${order.outletId}`, menu); }
  catch (e) { if (e.name !== "NetworkError") throw e; const c = await off.cache.get(store, `menu:${order.outletId}`); if (!c) throw new Error("No connection, and this device has not stored the menu yet. Open the Floor page once while online."); menu = c.value; }
  let cat = menu.categories[0]?.id; const left = h("div"), right = h("div"), dialog = h("div");
  syncHook = (r) => { if (currentOrderId === orderId && dialog.childNodes.length === 0 && (r.synced.length || r.merged.length)) showOrder(r.merged.find((m) => m.from === orderId)?.to ?? orderId); };
  const apply = (o) => { order = o; draw(); };
  const act = (fn) => guarded(async () => apply(await fn()));
  const refresh = async () => { [order, bills] = await Promise.all([api("GET", `/api/v1/orders/${orderId}`), api("GET", `/api/v1/orders/${orderId}/bills`)]); draw(); };
  reloadFloor = null;

  // Anything done offline (or on an order that still has changes waiting) is saved on this device and queued. The same line id is used
  // if a connection drops halfway, so the server never adds an item twice.
  const useLocal = async () => !net.up || order.local || (await outbox.hasOps(orderId));
  const saveLocal = async () => { await off.localOrders.save(store, order); await updateNet(); };
  const localAdd = async (it, sel, lineId) => {
    order = off.addLocalLine({ ...order, local: true }, it, sel, lineId);                                  // refuses the same mistakes as the server
    await outbox.enqueue({ ...off.ops.add(orderId, lineId, it.id, sel), by: me.id }); await saveLocal(); draw(); kickFlush();
  };
  const addLine = (it, sel) => guarded(async () => {
    const lineId = crypto.randomUUID();
    if (await useLocal()) return localAdd(it, sel, lineId);
    try { apply(await api("POST", `/api/v1/orders/${orderId}/items`, { lineId, itemId: it.id, ...sel }, { "idempotency-key": lineId })); }
    catch (e) { if (e.name === "NetworkError") return localAdd(it, sel, lineId); throw e; }
  });
  const changeQty = (l, qty) => guarded(async () => {
    if (qty < 1) return;
    if (l.unsynced) { await outbox.setQty(l.id, qty); order = off.editLocalLine(order, l.id, { qty }); await saveLocal(); return draw(); }
    if (await useLocal()) throw new Error("This item is already saved. Changing it needs a connection.");
    apply(await api("PATCH", `/api/v1/orders/${orderId}/items/${l.id}`, { qty }));
  });
  const removeLine = (l) => guarded(async () => {
    if (l.unsynced) { if (!(await outbox.dropAdd(l.id))) throw new Error("This item is being sent right now. Try again in a moment."); order = off.editLocalLine(order, l.id, { remove: true }); await saveLocal(); return draw(); }
    if (await useLocal()) throw new Error("This item is already saved. Removing it needs a connection.");
    apply(await api("DELETE", `/api/v1/orders/${orderId}/items/${l.id}`));
  });
  const choose = (it) => {
    if (!it.variants.length && !it.addonGroups.length) return addLine(it, { qty: 1 });
    const variant = it.variants.length ? h("select", {}, it.variants.map((v) => h("option", { value: v.id }, `${v.name} - ${rs(v.pricePaise)}`))) : null;
    const qty = h("input", { type: "number", min: 1, max: 99, value: 1, style: "width:80px" }), note = h("input", { placeholder: "Note for kitchen (optional)" });
    const groupUi = it.addonGroups.map((g) => {
      const single = g.max === 1, name = `g-${g.id}`;
      const inputs = g.addons.map((a) => h("input", { type: single ? "radio" : "checkbox", name, value: a.id, disabled: !a.available, style: "width:auto" }));
      return { g, inputs, el: h("div", {}, h("label", {}, `${g.name} (choose ${g.min === g.max ? g.min : `${g.min} to ${g.max}`})`),
        h("div", { class: "perm-grid" }, g.addons.map((a, i) => h("label", {}, inputs[i], `${a.name}${a.pricePaise ? ` +${rs(a.pricePaise)}` : ""}${a.available ? "" : " (unavailable)"}`)))) };
    });
    mount(dialog, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, it.name), variant ? h("div", {}, h("label", {}, "Size"), variant) : null, groupUi.map((x) => x.el),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Quantity"), qty), h("div", {}, h("label", {}, "Note"), note)),
      h("p", {}, h("button", { onclick: () => { const addonIds = groupUi.flatMap((x) => x.inputs.filter((i) => i.checked).map((i) => i.value));
        mount(dialog); addLine(it, { qty: Number(qty.value), note: note.value || undefined, variantId: variant?.value, addonIds }); } }, "Add to order"), " ",
        h("button", { class: "secondary", onclick: () => mount(dialog) }, "Cancel"))));
  };

  function draw() {
    const items = menu.categories.find((c) => c.id === cat)?.items || [];
    const title = order.type === "dine_in" ? `Table ${order.tableNumber}` : `${order.type === "delivery" ? "Delivery" : "Takeaway"} #${order.tokenNo}`;
    mount(left, h("div", { class: "row", style: "margin-bottom:10px" }, menu.categories.map((c) => h("button", { class: c.id === cat ? "" : "secondary", onclick: () => { cat = c.id; draw(); } }, c.name))),
      dialog, items.length ? h("div", { class: "items" }, items.map((it) => h("button", { class: `ibtn${it.available ? "" : " off"}`, disabled: !it.available || order.status !== "open", onclick: () => choose(it) },
        it.name, h("small", {}, it.available ? rs(it.pricePaise) : "Not available")))) : h("p", { class: "muted" }, "No items in this category."));
    const open = order.status === "open";
    mount(right, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, title, " ", pill(order.status, open ? "ok" : "bad")),
      order.local ? h("p", { class: "banner", style: "margin:0 0 8px" }, "Saved on this device. Not on the server yet.") : null,
      h("p", { class: "muted" }, [order.pax ? `${order.pax} guests` : "", order.captainName ? `captain ${order.captainName}` : "", order.customerName || order.customerPhone || ""].filter(Boolean).join(" - ")),
      order.lines.length ? order.lines.map((l) => h("div", { class: `line${l.status === "cancelled" ? " cancelled" : ""}` },
        h("div", {}, h("b", {}, `${l.qty} x ${l.name}`), l.variantName ? ` (${l.variantName})` : "", l.addons.length ? h("small", { class: "muted" }, h("br"), "+ " + l.addons.map((a) => a.name).join(", ")) : null,
          l.kotQueued ? h("small", { style: "color:var(--bad)" }, h("br"), "Kitchen has NOT received this yet") : l.status === "sent" ? h("small", { class: "muted" }, h("br"), `sent - KOT #${l.kotNo}`) : null,
          l.unsynced && !l.kotQueued ? h("small", { class: "muted" }, h("br"), "saved on this device only") : null, l.voidReason ? h("small", { class: "muted" }, h("br"), `voided: ${l.voidReason}`) : null,
          l.note ? h("small", { class: "muted" }, h("br"), `"${l.note}"`) : null),
        h("div", { style: "text-align:right;white-space:nowrap" }, rs(l.lineTotalPaise), open && l.status === "pending" ? h("div", { class: "qty" },
          h("button", { class: "secondary", onclick: () => changeQty(l, l.qty - 1) }, "-"), " ",
          h("button", { class: "secondary", onclick: () => changeQty(l, l.qty + 1) }, "+"), " ",
          h("button", { class: "danger", onclick: () => removeLine(l) }, "x")) : null,
          open && l.status === "sent" ? h("div", {}, h("button", { class: "secondary", onclick: () => voidLine(l) }, "Void")) : null))) : h("p", { class: "muted" }, "No items yet. Tap an item to add it."),
      h("p", { style: "font-size:18px;text-align:right" }, h("b", {}, `Subtotal ${rs(order.subtotalPaise)}`), h("br"), h("small", { class: "muted" }, "Before tax and charges")),
      h("button", { disabled: !open || !order.lines.some((l) => l.status === "pending"), onclick: sendKot }, "Send to kitchen")),
      perms.has("bills.create") && open && !order.local ? h("div", { class: "card" }, h("button", { disabled: !order.lines.some((l) => l.status === "sent" && !l.billId), onclick: billDialog }, "Generate bill"),
        order.lines.some((l) => l.status === "pending") ? h("p", { class: "muted" }, "Send the new items to the kitchen first.") : null) : null,
      bills.length ? h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Bills"), bills.map((b) => h("div", { class: "line" },
        h("div", {}, h("b", {}, b.invoice_no), " ", pill(b.status, b.status === "cancelled" || b.status === "credited" ? "bad" : "ok"), h("br"), h("small", { class: "muted" }, fmtDate(b.issued_at))),
        h("div", { style: "text-align:right" }, rs(b.total_paise), b.status === "issued" && b.paid_paise ? h("div", { class: "muted" }, `paid ${rs(b.paid_paise)}`) : null, h("div", {},
          perms.has("bills.create") && b.status === "issued" ? h("button", { onclick: () => payDialog(b) }, "Take payment") : null, " ",
          perms.has("bills.create") && b.status === "paid" ? h("button", { class: "secondary", onclick: () => refundBill(b) }, "Refund") : null, " ", h("button", { class: "secondary", onclick: () => viewBillHtml(b.id) }, "View"), " ",
          perms.has("bills.create") && b.status !== "cancelled" ? h("button", { class: "secondary", onclick: () => printBill(b.id) }, "Print") : null, " ",
          perms.has("bills.create") && b.status === "issued" && !b.paid_paise ? h("button", { class: "danger", onclick: () => cancelBill(b) }, "Cancel") : null))))) : null,
      open && !order.local ? h("div", { class: "card" }, h("div", { class: "row" },
        order.type === "dine_in" ? h("button", { class: "secondary", onclick: transfer }, "Move table") : null,
        order.type === "dine_in" ? h("button", { class: "secondary", onclick: merge }, "Merge table") : null,
        h("button", { class: "danger", onclick: cancelOrder }, "Cancel order"))) : null,
      h("p", {}, h("button", { class: "secondary", onclick: () => showShell("Floor") }, "< Back to floor")));
  }

  const transfer = () => guarded(async () => {
    const floor = await api("GET", `/api/v1/outlets/${order.outletId}/floor`);
    const free = floor.sections.flatMap((s) => s.tables).filter((t) => t.status === "vacant" && t.active);
    const n = prompt(`Move to which table? Free: ${free.map((t) => t.number).join(", ") || "none"}`); const t = free.find((x) => x.number === n?.trim());
    if (n && !t) throw new Error("That table is not free"); if (t) apply(await api("POST", `/api/v1/orders/${orderId}/transfer`, { toTableId: t.id }));
  });
  const merge = () => guarded(async () => {
    const floor = await api("GET", `/api/v1/outlets/${order.outletId}/floor`);
    const running = floor.sections.flatMap((s) => s.tables).filter((t) => t.order && t.order.id !== orderId);
    const n = prompt(`Merge which table into this one? Running: ${running.map((t) => t.number).join(", ") || "none"}`); const t = running.find((x) => x.number === n?.trim());
    if (n && !t) throw new Error("That table has no open order");
    if (t && confirm(`Merge table ${t.number} into this order? Its items and guests move here.`)) apply(await api("POST", `/api/v1/orders/${orderId}/merge`, { fromOrderId: t.order.id }));
  });
  const sendKot = () => guarded(async () => {
    const queue = async () => {                                         // no connection: remember the request. The kitchen gets nothing until it is sent.
      order = off.markKotQueued({ ...order, local: true }); await outbox.enqueue({ ...off.ops.kot(orderId), by: me.id }); await saveLocal(); draw(); kickFlush();
      toast("Saved on this device. The KITCHEN HAS NOT RECEIVED IT. Tell them, or wait for the connection to return.", true);
    };
    if (await useLocal()) return queue();
    try {
      const r = await api("POST", `/api/v1/orders/${orderId}/kot`, {}, { "idempotency-key": crypto.randomUUID() });
      toast(`Sent: ${r.kots.map((k) => `${k.section} #${k.kotNo}`).join(", ")}`); r.warnings.forEach((w) => toast(w, true)); apply(r.order);
    } catch (e) { if (e.name === "NetworkError") return queue(); throw e; }
  });
  // Items already in the kitchen need a manager. A manager voids directly; anyone else gets a one-time approval with a manager's PIN.
  async function approvalIfNeeded(perm = "orders.void", action = "order.void") {
    if (perms.has(perm)) return {};
    const approvers = (await api("GET", "/api/v1/approvers")).filter((a) => a.has_pin);
    if (!approvers.length) throw new Error("No manager has set an approval PIN yet");
    const who = prompt(`Manager approval needed. Who is approving?\n${approvers.map((a, i) => `${i + 1}. ${a.full_name}`).join("\n")}`); const a = approvers[Number(who) - 1];
    if (!a) throw new Error("Approval cancelled");
    const pin = prompt(`${a.full_name}, enter your PIN`); if (!pin) throw new Error("Approval cancelled");
    return { approvalId: (await api("POST", "/api/v1/approvals", { approverId: a.id, pin, action })).approvalId };
  }
  const voidLine = (l) => act(async () => {
    const reason = prompt(`Reason for voiding ${l.qty} x ${l.name}?`); if (!reason) throw new Error("Void cancelled");
    return api("POST", `/api/v1/orders/${orderId}/items/${l.id}/void`, { reason, ...(await approvalIfNeeded()) });
  });
  const cancelOrder = () => guarded(async () => {
    const reason = prompt("Reason for cancelling this order?"); if (!reason) return;
    const extra = order.lines.some((l) => l.status === "sent") ? await approvalIfNeeded() : {};
    await api("POST", `/api/v1/orders/${orderId}/cancel`, { reason, ...extra }); toast("Order cancelled"); showShell("Floor");
  });



  // ----- Payment and refund -----
  const refundBill = (b) => guarded(async () => {
    const reason = prompt(`Refund the whole of bill ${b.invoice_no} (${rs(b.total_paise)})? It goes back by the same payment modes. Reason?`); if (!reason) return;
    const extra = await approvalIfNeeded("bills.refund", "bill.refund");
    const r = await api("POST", `/api/v1/bills/${b.id}/credit-note`, { reason, ...extra }, { "idempotency-key": crypto.randomUUID() });
    toast(`Credit note ${r.noteNo}. Refund: ${r.refunds.map((x) => `${x.mode} ${rs(x.amountPaise)}`).join(", ")}`); await refresh();
  });
  const payDialog = (b) => guarded(async () => {
    const info = await api("GET", `/api/v1/bills/${b.id}/payments`);
    const mode = h("select", {}, [["cash", "Cash"], ["card", "Card"], ["upi", "UPI"]].map(([v, l]) => h("option", { value: v }, l)));
    const amount = h("input", { value: toRupees(info.balancePaise) }), tendered = h("input", { placeholder: "Cash received" }), ref = h("input", { placeholder: "Card approval code / UPI reference" });
    const change = h("p", { style: "font-size:18px" }), qr = h("div");
    const parts = () => { const a = toPaise(amount.value); const t = toPaise(tendered.value || amount.value); return { a, t }; };
    const upd = () => {
      const { a, t } = parts(); const cash = mode.value === "cash";
      tendered.parentElement.style.display = cash ? "" : "none"; ref.parentElement.style.display = cash ? "none" : "";
      mount(change, cash && a !== null && t !== null ? (t >= a ? h("b", {}, `Change to give back: ${rs(t - a)}`) : h("span", { style: "color:var(--bad)" }, "Cash received is less than the amount")) : null);
      mount(qr);
    };
    const showQr = () => guarded(async () => {
      const r = await api("GET", `/api/v1/bills/${b.id}/upi-qr`);
      mount(qr, h("img", { class: "qr", alt: "UPI QR", src: `data:image/svg+xml;utf8,${encodeURIComponent(r.svg)}` }), h("p", { class: "muted" }, `Scan to pay ${rs(r.amountPaise)}. Check your phone for the payment, then enter its reference above.`));
    });
    const submit = () => guarded(async () => {
      const { a, t } = parts(); if (a === null || a <= 0) throw new Error("Enter the amount");
      const body = { mode: mode.value, amountPaise: a };
      if (mode.value === "cash") body.tenderedPaise = t ?? a; else body.reference = ref.value;
      const r = await api("POST", `/api/v1/bills/${b.id}/payments`, body, { "idempotency-key": crypto.randomUUID() });
      mount(dialog);
      toast(r.settled ? `Paid.${r.changePaise ? ` Give ${rs(r.changePaise)} change.` : ""}${r.tableFreed ? " Table is now being cleaned." : ""}` : `Received ${rs(a)}. ${rs(r.balancePaise)} still to pay.`);
      if (r.settled && r.tableFreed) showShell("Floor"); else await refresh();
    });
    mount(dialog, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, `Payment for ${b.invoice_no}`),
      h("p", {}, `Bill ${rs(info.totalPaise)} - paid ${rs(info.paidPaise)} - `, h("b", {}, `to pay ${rs(info.balancePaise)}`)),
      info.payments.length ? h("p", { class: "muted" }, info.payments.map((x) => `${x.mode} ${rs(x.amountPaise)}`).join(", ")) : null,
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Mode"), mode), h("div", {}, h("label", {}, "Amount (Rs). Lower it to split the payment"), amount),
        h("div", {}, h("label", {}, "Cash received (Rs)"), tendered), h("div", {}, h("label", {}, "Reference"), ref)),
      change, h("p", {}, h("button", { onclick: submit }, "Record payment"), " ", h("button", { class: "secondary", onclick: showQr, title: "Needs the UPI ID in Tax and charges" }, "Show UPI QR"), " ", h("button", { class: "secondary", onclick: () => mount(dialog) }, "Cancel")), qr));
    for (const el of [mode, amount, tendered]) el.addEventListener("input", upd); upd();
  });

  // ----- Billing -----
  const viewBillHtml = (id) => guarded(async () => {
    const res = await fetch(`/api/v1/bills/${id}/html`, { headers: { authorization: `Bearer ${S.get()}` } });
    if (!res.ok) throw new Error("Could not open the bill");
    window.open(URL.createObjectURL(await res.blob()), "_blank", "noopener");
  });
  const printBill = (id) => guarded(async () => { await api("POST", `/api/v1/bills/${id}/print`, {}); toast("Sent to the printer"); });
  const cancelBill = (b) => guarded(async () => {
    const reason = prompt(`Reason for cancelling bill ${b.invoice_no}? The number stays in the series, marked cancelled.`); if (!reason) return;
    await api("POST", `/api/v1/bills/${b.id}/cancel`, { reason, ...(await approvalIfNeeded("orders.void", "order.void")) }); toast("Bill cancelled"); await refresh();
  });
  const billDialog = () => guarded(async () => {
    const sc = h("input", { type: "checkbox", style: "width:auto" });
    const dk = h("select", {}, [["", "No discount"], ["percent", "Percent"], ["flat", "Flat amount (Rs)"]].map(([v, l]) => h("option", { value: v }, l)));
    const dv = h("input", { type: "number", min: 0, step: "0.01", placeholder: "Value" }), dr = h("input", { placeholder: "Reason (required for a discount)" });
    const cn = h("input", { placeholder: "Customer name (optional)" }), cg = h("input", { placeholder: "Customer GSTIN (for a business invoice)" });
    const out = h("div");
    const lineIds = order.lines.filter((l) => l.status === "sent" && !l.billId).map((l) => l.id);
    const split = h("div");
    const picks = lineIds.length > 1 ? order.lines.filter((l) => lineIds.includes(l.id)).map((l) => ({ l, box: h("input", { type: "checkbox", checked: true, style: "width:auto" }) })) : [];
    if (picks.length) mount(split, h("label", {}, "Items on this bill (untick to bill them separately)"), h("div", { class: "perm-grid" }, picks.map((x) => h("label", {}, x.box, `${x.l.qty} x ${x.l.name} ${rs(x.l.lineTotalPaise)}`))));
    const body = () => {
      const b = { serviceCharge: sc.checked };
      if (picks.length) { const ids = picks.filter((x) => x.box.checked).map((x) => x.l.id); if (!ids.length) throw new Error("Tick at least one item"); if (ids.length < picks.length) b.lineIds = ids; }
      if (dk.value) { const v = dk.value === "flat" ? toPaise(dv.value) : Number(dv.value); if (v === null || !(v >= 0)) throw new Error("Enter a valid discount"); b.discount = { kind: dk.value, value: v, reason: dr.value }; }
      if (cn.value || cg.value) b.customer = { ...(cn.value ? { name: cn.value } : {}), ...(cg.value ? { gstin: cg.value.trim().toUpperCase() } : {}) };
      return b;
    };
    const row = (l, v, cls = "") => h("tr", { class: cls }, h("td", {}, l), h("td", {}, v));
    const preview = async () => {
      try {
        const r = await api("POST", `/api/v1/orders/${orderId}/bills/preview`, body());
        mount(out, h("table", { class: "sum" }, h("tbody", {}, row("Subtotal", rs(r.subtotalPaise)), r.discountPaise ? row("Discount", `-${rs(r.discountPaise)}`) : null,
          r.serviceChargePaise ? row("Service charge", rs(r.serviceChargePaise)) : null, r.packagingPaise ? row("Packaging", rs(r.packagingPaise)) : null, r.deliveryPaise ? row("Delivery", rs(r.deliveryPaise)) : null,
          r.composition ? null : row("CGST", rs(r.cgstPaise)), r.composition ? null : row("SGST", rs(r.sgstPaise)), r.roundOffPaise ? row("Round off", `${r.roundOffPaise < 0 ? "-" : ""}${rs(Math.abs(r.roundOffPaise))}`) : null,
          row("Total", rs(r.totalPaise), "total"))));
      } catch (e) { mount(out, h("p", { style: "color:var(--bad)" }, e.message)); }
    };
    const first = await api("POST", `/api/v1/orders/${orderId}/bills/preview`, { serviceCharge: undefined });
    sc.checked = first.serviceChargePaise > 0;
    for (const el of [sc, dk, dv, dr, cn, cg]) el.addEventListener("input", preview);
    for (const x of picks) x.box.addEventListener("input", preview);
    const issue = () => guarded(async () => {
      const b = body(); let extra = {};
      if (b.discount) { if (b.discount.reason.trim().length < 3) throw new Error("Give a reason for the discount"); extra = await approvalIfNeeded("bills.discount", "bill.discount"); b.discount = { ...b.discount, ...extra }; }
      const r = await api("POST", `/api/v1/orders/${orderId}/bills`, b, { "idempotency-key": crypto.randomUUID() });
      toast(`Bill ${r.invoiceNo} issued: ${rs(r.totalPaise)}`); mount(dialog); await refresh();
      if (confirm("Print the bill now?")) printBill(r.id).catch?.(() => {});
    });
    mount(dialog, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Generate bill"), split,
      h("label", { style: "display:flex;gap:8px;align-items:center" }, sc, "Service charge"),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Discount"), dk), h("div", {}, h("label", {}, "Value"), dv), h("div", {}, h("label", {}, "Reason"), dr)),
      h("div", { class: "row" }, h("div", {}, cn), h("div", {}, cg)), out,
      h("p", {}, h("button", { onclick: issue }, "Issue bill"), " ", h("button", { class: "secondary", onclick: () => mount(dialog) }, "Cancel"))));
    await preview();
  });

  mount(main, h("div", { class: "pos" }, left, right)); draw();
}

async function viewTables(main) {
  current = "Tables";
  const sel = await pickOutlet(), body = h("div");
  const load = async () => {
    if (!outletId) return mount(body, h("p", { class: "muted" }, "Add an outlet first."));
    const [secs, floor] = await Promise.all([api("GET", `/api/v1/outlets/${outletId}/sections`), api("GET", `/api/v1/outlets/${outletId}/floor`)]);
    const secName = h("input", { placeholder: "e.g. AC Hall, Garden, Rooftop" });
    const secSel = h("select", {}, secs.map((x) => h("option", { value: x.id }, x.name)));
    const prefix = h("input", { placeholder: "T", value: "T" }), from = h("input", { type: "number", min: 1, value: 1 }), to = h("input", { type: "number", min: 1, value: 10 }), cap = h("input", { type: "number", min: 1, value: 4 });
    mount(body, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Add a section"), h("div", { class: "row" }, h("div", {}, secName),
      h("button", { onclick: () => guarded(async () => { await api("POST", `/api/v1/outlets/${outletId}/sections`, { name: secName.value }); load(); }) }, "Add section"))),
      secs.length ? h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Add tables"), h("div", { class: "row" }, h("div", {}, h("label", {}, "Section"), secSel), h("div", {}, h("label", {}, "Prefix"), prefix),
        h("div", {}, h("label", {}, "From number"), from), h("div", {}, h("label", {}, "To number"), to), h("div", {}, h("label", {}, "Seats"), cap),
        h("button", { onclick: () => guarded(async () => { await api("POST", `/api/v1/outlets/${outletId}/tables`, { sectionId: secSel.value, prefix: prefix.value, from: Number(from.value), to: Number(to.value), capacity: Number(cap.value) }); toast("Tables added"); load(); }) }, "Add"))) : null,
      floor.sections.map((sec) => h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, sec.name), sec.tables.length ? table([{ label: "Table", key: "number" },
        { label: "Seats", key: "capacity" }, { label: "Status", render: (t) => pill(!t.active ? "hidden" : t.status, !t.active ? "bad" : t.status === "vacant" ? "ok" : "") },
        { label: "", render: (t) => h("span", {}, h("button", { class: "secondary", onclick: () => { const c = Number(prompt("Seats", t.capacity)); if (c) guarded(async () => { await api("PATCH", `/api/v1/tables/${t.id}`, { capacity: c }); load(); }); } }, "Seats"), " ",
          h("button", { class: "secondary", onclick: () => guarded(async () => { await api("PATCH", `/api/v1/tables/${t.id}`, { active: !t.active }); load(); }) }, t.active ? "Hide" : "Show")) }], sec.tables) : h("p", { class: "muted" }, "No tables"))));
  };
  mount(main, h("div", { class: "row", style: "align-items:center;margin-bottom:12px" }, h("h2", { style: "margin:0;flex:0" }, "Tables"), sel), body);
  await load();
}

// ---------- Kitchen screen ----------
async function viewKitchen(main) {
  current = "Kitchen"; connectLive();
  const sel = await pickOutlet(), board = h("div");
  const sections = await api("GET", "/api/v1/kitchen-sections"); let section = "";
  const canCook = perms.has("kitchen.update");
  const load = async () => {
    const list = await api("GET", `/api/v1/kitchen?outletId=${outletId}${section ? `&section=${encodeURIComponent(section)}` : ""}`);
    const move = (t, status) => guarded(async () => { await api("PATCH", `/api/v1/kots/${t.id}/status`, { status }); load(); });
    const card = (t) => h("div", { class: "card", style: t.kind === "void" ? "border-color:#c0392b;background:#fff3f1" : "" },
      h("b", {}, t.kind === "void" ? `CANCEL - ${t.where}` : t.where), h("span", { class: "muted" }, `  KOT #${t.kotNo} - ${t.section} - ${new Date(t.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`),
      t.lines.map((l) => h("div", { class: "line" }, h("div", {}, h("b", {}, `${l.qty} x ${l.name}`), l.variant ? ` (${l.variant})` : "", l.addons.length ? h("small", { class: "muted" }, h("br"), "+ " + l.addons.join(", ")) : null, l.note ? h("small", { class: "muted" }, h("br"), `"${l.note}"`) : null))),
      h("p", {}, t.kind === "void" ? h("button", { onclick: () => move(t, "served") }, "Seen") :
        t.status === "new" && canCook ? h("button", { onclick: () => move(t, "preparing") }, "Start") :
        t.status === "preparing" && canCook ? h("button", { onclick: () => move(t, "ready") }, "Ready") :
        t.status === "ready" ? h("button", { onclick: () => move(t, "served") }, "Served") : pill(t.status)));
    const col = (title, status) => h("div", {}, h("h3", {}, `${title} (${list.filter((t) => t.status === status).length})`), list.filter((t) => t.status === status).map(card));
    mount(board, h("div", { class: "cards", style: "grid-template-columns:repeat(auto-fit,minmax(280px,1fr));align-items:start" }, col("New", "new"), col("Preparing", "preparing"), col("Ready", "ready")));
  };
  liveHandler = (m) => { if (current === "Kitchen" && (m.type === "kitchen.changed" || m.type === "floor.changed")) guarded(load); };
  const secSel = h("select", { style: "width:auto" }, [h("option", { value: "" }, "All sections"), ...sections.map((x) => h("option", { value: x.name }, x.name))]);
  secSel.addEventListener("change", () => { section = secSel.value; guarded(load); });
  mount(main, h("div", { class: "row", style: "align-items:center;margin-bottom:12px" }, h("h2", { style: "margin:0;flex:0" }, "Kitchen"), sel, secSel,
    h("span", { style: "flex:0" }, h("span", { id: "live", class: "live" }), h("span", { class: "muted" }, "live"))), board);
  await load(); setLive(!!ws && ws.readyState === 1);
}

// ---------- Printers ----------
async function viewPrinters(main) {
  current = "Printers"; connectLive();
  const sel = await pickOutlet(), body = h("div");
  const load = async () => {
    if (!outletId) return mount(body, h("p", { class: "muted" }, "Add an outlet first."));
    const [data, sections, tokens, jobs] = await Promise.all([api("GET", `/api/v1/outlets/${outletId}/printers`), api("GET", "/api/v1/kitchen-sections"),
      api("GET", `/api/v1/outlets/${outletId}/agent-tokens`), api("GET", `/api/v1/outlets/${outletId}/print-jobs`)]);
    const f = { name: h("input", { placeholder: "Main kitchen" }), host: h("input", { placeholder: "192.168.1.50" }), port: h("input", { type: "number", value: 9100 }),
      paper: h("select", {}, [80, 58].map((n) => h("option", { value: n }, `${n} mm`))), sec: h("select", {}, [h("option", { value: "" }, "Default for the outlet"), ...sections.map((x) => h("option", { value: x.id }, x.name))]) };
    const tokenOut = h("div");
    mount(body,
      h("div", { class: "card" }, h("p", {}, data.agentOnline ? pill("Print agent online", "ok") : pill("Print agent offline - tickets wait in the queue", "bad")),
        h("p", { class: "muted" }, "A small program on a computer in the restaurant prints the tickets. Create a token below, then follow apps/print-agent/README.md.")),
      h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Printers"), table([{ label: "Name", key: "name" }, { label: "Address", render: (p) => `${p.host}:${p.port}` }, { label: "Paper", render: (p) => `${p.paper_mm} mm` },
        { label: "Prints", render: (p) => p.section || "Default" }, { label: "", render: (p) => h("span", {}, h("button", { class: "secondary", onclick: () => guarded(async () => { const r = await api("POST", `/api/v1/printers/${p.id}/test`, {}); toast(r.agentOnline ? "Test print sent" : "Queued. The agent is offline."); setTimeout(load, 1500); }) }, "Test print"), " ",
          h("button", { class: "secondary", onclick: () => guarded(async () => { await api("PATCH", `/api/v1/printers/${p.id}`, { active: !p.active }); load(); }) }, p.active ? "Disable" : "Enable")) }], data.printers, "No printers yet"),
        h("h3", {}, "Add a printer"), h("div", { class: "row" }, h("div", {}, h("label", {}, "Name"), f.name), h("div", {}, h("label", {}, "Network address"), f.host), h("div", {}, h("label", {}, "Port"), f.port),
          h("div", {}, h("label", {}, "Paper"), f.paper), h("div", {}, h("label", {}, "Prints tickets for"), f.sec),
          h("button", { onclick: () => guarded(async () => { await api("POST", `/api/v1/outlets/${outletId}/printers`, { name: f.name.value, host: f.host.value, port: Number(f.port.value), paperMm: Number(f.paper.value), kitchenSectionId: f.sec.value || null }); load(); }) }, "Add"))),
      h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Print agent tokens"), tokenOut, table([{ label: "Name", key: "name" }, { label: "Last seen", render: (t) => fmtDate(t.last_seen) },
        { label: "Status", render: (t) => pill(t.revoked_at ? "revoked" : "active", t.revoked_at ? "bad" : "ok") },
        { label: "", render: (t) => t.revoked_at ? "" : h("button", { class: "danger", onclick: () => confirm("Revoke this token? The agent using it stops printing.") && guarded(async () => { await api("DELETE", `/api/v1/agent-tokens/${t.id}`); load(); }) }, "Revoke") }], tokens, "No tokens yet"),
        h("p", {}, h("button", { onclick: () => guarded(async () => { const name = prompt("Name for this computer, e.g. Front desk PC"); if (!name) return; const r = await api("POST", `/api/v1/outlets/${outletId}/agent-tokens`, { name });
          mount(tokenOut, h("div", { class: "banner" }, "Copy this token now. It is shown only once: ", h("code", {}, r.token))); }) }, "Create token"))),
      h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Recent print jobs"), table([{ label: "When", render: (j) => fmtDate(j.created_at) }, { label: "Ticket", key: "title" }, { label: "Printer", key: "printer" },
        { label: "Status", render: (j) => pill(j.status, j.status === "printed" ? "ok" : j.status === "failed" ? "bad" : "") }, { label: "Problem", render: (j) => j.last_error || "" },
        { label: "", render: (j) => h("button", { class: "secondary", onclick: () => guarded(async () => { await api("POST", `/api/v1/print-jobs/${j.id}/reprint`, {}); toast("Queued again"); setTimeout(load, 1500); }) }, "Reprint") }], jobs.jobs, "Nothing printed yet")));
  };
  liveHandler = (m) => { if (current === "Printers" && (m.type === "agent.changed" || m.type === "print.failed")) guarded(load); };
  mount(main, h("div", { class: "row", style: "align-items:center;margin-bottom:12px" }, h("h2", { style: "margin:0;flex:0" }, "Printers"), sel), body);
  await load();
}

// ---------- Day open and close ----------
async function viewDay(main) {
  current = "Day"; connectLive();
  const sel = await pickOutlet(), body = h("div");
  const canClose = perms.has("day.close");
  const load = async () => {
    if (!outletId) return mount(body, h("p", { class: "muted" }, "Add an outlet first."));
    const d = await api("GET", `/api/v1/outlets/${outletId}/day`);
    const history = canClose ? await api("GET", `/api/v1/outlets/${outletId}/days`) : [];
    const float = h("input", { placeholder: "0.00", value: d.last ? "" : "0.00" }), counted = h("input", { placeholder: "Cash counted in the drawer" }), note = h("input", { placeholder: "Note (needed if the drawer does not match)" });
    const result = h("div");
    const cards = d.open ? [
      h("div", { class: "card" }, h("p", {}, pill("Day is open", "ok"), ` since ${fmtDate(d.open.openedAt)}. Opening float ${rs(d.open.openingFloatPaise)}.`),
        h("div", { class: "cards" }, stat(d.open.bills, "Bills today"), stat(rs(d.open.collected.cash), "Cash"), stat(rs(d.open.collected.card), "Card"), stat(rs(d.open.collected.upi), "UPI")),
        d.open.unpaidBills || d.open.openOrders ? h("p", { class: "muted" }, `Before closing: ${d.open.unpaidBills} unpaid bill(s), ${d.open.openOrders} open order(s).`) : null),
      canClose ? h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Close the day"), h("p", { class: "muted" }, "Count the cash in the drawer first. The expected amount is shown after you close."),
        h("div", { class: "row" }, h("div", {}, h("label", {}, "Cash counted (Rs)"), counted), h("div", {}, h("label", {}, "Note"), note),
          h("button", { class: "danger", onclick: () => confirm("Close the day? This cannot be undone.") && guarded(async () => {
            const c = toPaise(counted.value); if (c === null) throw new Error("Enter the counted cash like 1500 or 1500.50");
            const r = await api("POST", `/api/v1/outlets/${outletId}/day/close`, { countedCashPaise: c, note: note.value || undefined }); toast("Day closed"); await load(); showReport(r.report, r.id);
          }) }, "Close day"))) : h("div", { class: "card" }, h("p", { class: "muted" }, "A manager closes the day."))
    ] : [h("div", { class: "card" }, h("p", {}, pill("Day is closed", "bad"), d.last ? ` Last closed ${fmtDate(d.last.closed_at)}.` : ""), h("p", { class: "muted" }, "Payments cannot be taken until the day is opened."),
      h("div", { class: "row" }, h("div", {}, h("label", {}, "Opening float: cash already in the drawer (Rs)"), float),
        h("button", { onclick: () => guarded(async () => { const f = toPaise(float.value); if (f === null) throw new Error("Enter the float like 1000 or 1000.50");
          await api("POST", `/api/v1/outlets/${outletId}/day/open`, { openingFloatPaise: f }); toast("Day opened"); load(); }) }, "Open day")))];
    const showReport = (r, dayId) => mount(result, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Day-end report"),
      h("div", { class: "cards" }, stat(rs(r.net.totalPaise), "Net sales"), stat(r.sales.bills, "Bills"), stat(rs(r.cash.expectedPaise), "Cash expected"),
        stat(r.cash.variancePaise == null ? "-" : r.cash.variancePaise === 0 ? "Matches" : `${r.cash.variancePaise < 0 ? "Short " : "Over "}${rs(Math.abs(r.cash.variancePaise))}`, "Drawer")),
      table([{ label: "Collected", render: (x) => x.k }, { label: "Amount", render: (x) => rs(x.v) }], ["cash", "card", "upi"].map((k) => ({ k: k.toUpperCase(), v: r.collected[k] }))),
      table([{ label: "Tax rate", render: (t) => `${t.ratePercent}%` }, { label: "Taxable", render: (t) => rs(t.taxablePaise) }, { label: "CGST", render: (t) => rs(t.cgstPaise) }, { label: "SGST", render: (t) => rs(t.sgstPaise) }], r.taxes.filter((t) => t.ratePercent > 0)),
      h("p", { class: "muted" }, `Discounts ${rs(r.sales.discountPaise)} (${r.sales.discountCount}) - Credit notes ${r.creditNotes.count} (${rs(r.creditNotes.totalPaise)}) - Cancelled bills ${r.cancelledBills} - Cancelled orders ${r.cancelledOrders} - Voided items ${r.voidedLines}`),
      dayId ? h("p", {}, h("button", { class: "secondary", onclick: () => guarded(async () => { await api("POST", `/api/v1/days/${dayId}/print`, {}); toast("Sent to the printer"); }) }, "Print report")) : null));
    mount(body, cards, result, canClose && history.length ? h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Previous days"), table([{ label: "Opened", render: (x) => fmtDate(x.opened_at) },
      { label: "Closed", render: (x) => fmtDate(x.closed_at) }, { label: "Drawer", render: (x) => x.status === "open" ? pill("open") : x.variance_paise === 0 ? pill("matched", "ok") : pill(`${x.variance_paise < 0 ? "short" : "over"} ${rs(Math.abs(x.variance_paise))}`, "bad") },
      { label: "", render: (x) => h("button", { class: "secondary", onclick: () => guarded(async () => showReport(await api("GET", `/api/v1/days/${x.id}/report`), x.status === "closed" ? x.id : null)) }, "Report") }], history)) : null);
  };
  mount(main, h("div", { class: "row", style: "align-items:center;margin-bottom:12px" }, h("h2", { style: "margin:0;flex:0" }, "Day"), sel), body);
  await load();
}

// ---------- Reports ----------
const REPORTS = {
  "Sales by day": ["sales", "groupBy=day"], "Sales by item": ["sales", "groupBy=item"], "Sales by category": ["sales", "groupBy=category"], "Sales by kitchen section": ["sales", "groupBy=section"],
  "Sales by captain": ["sales", "groupBy=waiter"], "Payments by mode": ["sales", "groupBy=payment"],
  "GST summary by rate": ["gst", "view=summary"], "GST invoice register": ["gst", "view=invoices"], "GST credit notes": ["gst", "view=credit-notes"],
  "Discounts given": ["exceptions", "type=discounts"], "Voided items": ["exceptions", "type=voids"], "Cancelled bills": ["exceptions", "type=cancelled-bills"], "Cash drawer differences": ["exceptions", "type=cash-variance"],
};
async function viewReports(main) {
  current = "Reports";
  const iso = (d) => d.toISOString().slice(0, 10), now = new Date();
  const from = h("input", { type: "date", value: iso(new Date(now - 6 * 86400000)) }), to = h("input", { type: "date", value: iso(now) });
  const kind = h("select", {}, Object.keys(REPORTS).map((k) => h("option", { value: k }, k)));
  const outlets = await api("GET", "/api/v1/outlets");
  const outlet = h("select", {}, [h("option", { value: "" }, "All outlets"), ...outlets.map((o) => h("option", { value: o.id }, o.name))]);
  const out = h("div");
  const url = (format) => { const [r, extra] = REPORTS[kind.value]; return `/api/v1/reports/${r}?from=${from.value}&to=${to.value}&${extra}${outlet.value ? `&outletId=${outlet.value}` : ""}&format=${format}`; };
  const fmt = (c, v) => v == null ? "" : c.money && typeof v === "number" ? rs(v) : String(v);
  const show = () => guarded(async () => {
    const t = await api("GET", url("json"));
    const rows = t.rows.map((r) => Object.fromEntries(t.columns.map((c) => [c.key, fmt(c, r[c.key])])));
    mount(out, h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, kind.value, h("small", { class: "muted" }, `  ${from.value} to ${to.value}`)),
      t.rows.length ? table(t.columns.map((c) => ({ label: c.label, key: c.key })), rows) : h("p", { class: "muted" }, "Nothing in this period."),
      t.totals ? h("p", {}, h("b", {}, "Total: "), t.columns.filter((c) => t.totals[c.key] !== undefined && c.key !== t.columns[0].key).map((c) => `${c.label} ${fmt(c, t.totals[c.key])}`).join("  -  ")) : null,
      t.documents ? h("p", { class: "muted" }, `GSTIN ${t.documents.gstin} - SAC ${t.documents.sac} - invoices ${t.documents.firstInvoice} to ${t.documents.lastInvoice} (${t.documents.issued} issued, ${t.documents.cancelled} cancelled, ${t.documents.businessInvoices} to businesses)`) : null));
  });
  const download = () => guarded(async () => {
    const res = await fetch(url("csv"), { headers: { authorization: `Bearer ${S.get()}` } }); if (!res.ok) throw new Error((await res.json()).error || "Download failed");
    h("a", { href: URL.createObjectURL(await res.blob()), download: `${kind.value.toLowerCase().replace(/ /g, "-")}-${from.value}-to-${to.value}.csv` }).click();
  });
  mount(main, h("h2", {}, "Reports"), h("div", { class: "card" }, h("div", { class: "row" }, h("div", {}, h("label", {}, "Report"), kind), h("div", {}, h("label", {}, "From"), from), h("div", {}, h("label", {}, "To"), to), h("div", {}, h("label", {}, "Outlet"), outlet),
    h("button", { onclick: show }, "Show"), h("button", { class: "secondary", onclick: download }, "Download for Excel"))), out);
  await show();
}

boot();
