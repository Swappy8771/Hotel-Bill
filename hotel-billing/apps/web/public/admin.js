import { h, $, mount, toast, makeApi, fmtDate, guarded, table, pill } from "/assets/common.js";

const root = document.getElementById("root");
const S = makeApi("hb_platform_token", () => showLogin());
const { api } = S;
let me = { role: "", name: "" };

function showLogin() {
  const email = h("input", { type: "email", autocomplete: "username" });
  const pw = h("input", { type: "password", autocomplete: "current-password" });
  const code = h("input", { inputmode: "numeric", maxlength: 6, placeholder: "6-digit code", autocomplete: "one-time-code" });
  const go = async () => guarded(async () => {
    const r = await api("POST", "/platform/v1/auth/login", { email: email.value, password: pw.value, code: code.value });
    S.set(r.token); me = { role: r.role, name: r.name }; sessionStorage.setItem("hb_platform_me", JSON.stringify(me)); showShell();
  });
  mount(root, h("div", { class: "login card" }, h("h2", {}, "Super Admin"),
    h("label", {}, "Email"), email, h("label", {}, "Password"), pw, h("label", {}, "Authenticator code"), code,
    h("p", {}, h("button", { onclick: go }, "Sign in")), h("p", { class: "muted" }, "Two-factor authentication is required.")));
}

const VIEWS = { Tenants: viewTenants, "GST rates": viewGst, Audit: viewAudit };
function showShell(active = "Tenants") {
  me = JSON.parse(sessionStorage.getItem("hb_platform_me") || "{}");
  const main = h("main");
  const nav = h("nav", {}, Object.keys(VIEWS).map((k) => h("a", { class: k === active ? "active" : "", onclick: () => showShell(k) }, k)));
  mount(root, h("header", {}, h("h1", {}, "Super Admin"), h("span", {}, `${me.name || ""} (${me.role || ""})`),
    h("button", { onclick: () => { S.clear(); showLogin(); } }, "Sign out")), h("div", { class: "layout" }, nav, main));
  guarded(() => VIEWS[active](main));
}

async function viewTenants(main) {
  const list = await api("GET", "/platform/v1/tenants");
  const canWrite = me.role === "super_admin";
  mount(main, h("h2", {}, "Hotels"),
    canWrite ? h("div", { class: "card" }, h("h3", { style: "margin-top:0" }, "Onboard a new hotel"), onboardForm(() => showShell("Tenants"))) : null,
    h("div", { class: "card" }, table([
      { label: "Hotel", render: (t) => h("a", { href: "#", onclick: (e) => { e.preventDefault(); guarded(() => viewTenant(main, t.id)); } }, t.name) },
      { label: "Address", render: (t) => `${t.slug}` }, { label: "Plan", key: "plan" },
      { label: "Status", render: (t) => pill(t.status, t.status === "active" ? "ok" : "bad") },
      { label: "Outlets", key: "outlets" }, { label: "Users", key: "users" }, { label: "Last active", render: (t) => fmtDate(t.last_active) },
    ], list, "No hotels yet")));
}

function onboardForm(done) {
  const f = {};
  const field = (key, label, attrs = {}) => { f[key] = h("input", attrs); return h("div", {}, h("label", {}, label), f[key]); };
  f.plan = h("select", {}, ["basic", "pro", "enterprise"].map((p) => h("option", { value: p }, p)));
  const submit = () => guarded(async () => {
    const body = { slug: f.slug.value.trim(), name: f.name.value.trim(), plan: f.plan.value, ownerEmail: f.ownerEmail.value.trim(),
      ownerName: f.ownerName.value.trim(), ownerPassword: f.ownerPassword.value };
    if (f.gstin.value.trim()) body.gstin = f.gstin.value.trim().toUpperCase();
    if (f.service.value.trim()) body.config = { "billing.service_charge_percent": Number(f.service.value) };
    await api("POST", "/platform/v1/tenants", body); toast("Hotel created"); done();
  });
  return h("div", {}, h("div", { class: "row" }, field("name", "Hotel name"), field("slug", "Address (slug)", { placeholder: "grand-hotel" }), h("div", {}, h("label", {}, "Plan"), f.plan)),
    h("div", { class: "row" }, field("gstin", "GSTIN (optional)"), field("service", "Service charge % (optional)", { type: "number", min: 0 })),
    h("div", { class: "row" }, field("ownerName", "Owner name"), field("ownerEmail", "Owner email", { type: "email" }),
      field("ownerPassword", "Temporary password (8+)", { type: "password" })),
    h("p", {}, h("button", { onclick: submit }, "Create hotel")));
}

async function viewTenant(main, id) {
  const d = await api("GET", `/platform/v1/tenants/${id}`);
  const t = d.tenant, canWrite = me.role === "super_admin", canFlag = canWrite, canImp = ["super_admin", "support"].includes(me.role);
  const reload = () => guarded(() => viewTenant(main, id));
  const reason = h("input", { placeholder: "Reason (ticket number and why), min 10 characters" });
  const plan = h("select", {}, ["basic", "pro", "enterprise"].map((p) => h("option", { value: p, selected: p === t.plan }, p)));
  const impersonate = (userId) => guarded(async () => {
    const r = await api("POST", `/platform/v1/tenants/${id}/impersonate`, { reason: reason.value, userId });
    window.open(`${r.url}${location.port ? ":" + location.port : ""}/#imp=${encodeURIComponent(r.token)}`, "_blank", "noopener");
    toast(`Support session started (${r.expiresInMinutes} min). Logged.`);
  });
  mount(main, h("p", {}, h("a", { href: "#", onclick: (e) => { e.preventDefault(); showShell("Tenants"); } }, "< All hotels")),
    h("h2", {}, t.name, " ", pill(t.status, t.status === "active" ? "ok" : "bad")),
    h("div", { class: "card" }, h("p", { class: "muted" }, `Address ${t.slug} - GSTIN ${t.gstin || "-"} - created ${fmtDate(t.created_at)}`),
      canWrite ? h("div", { class: "row" }, h("div", {}, h("label", {}, "Plan"), plan),
        h("button", { onclick: () => guarded(async () => { await api("PATCH", `/platform/v1/tenants/${id}`, { plan: plan.value }); toast("Plan updated"); reload(); }) }, "Save plan"),
        t.status === "active"
          ? h("button", { class: "danger", onclick: () => confirm(`Suspend ${t.name}? Everyone is logged out.`) && guarded(async () => { await api("PATCH", `/platform/v1/tenants/${id}`, { status: "suspended" }); reload(); }) }, "Suspend")
          : h("button", { onclick: () => guarded(async () => { await api("PATCH", `/platform/v1/tenants/${id}`, { status: "active" }); reload(); }) }, "Reactivate")) : null),
    h("h3", {}, "Modules and feature flags"),
    h("div", { class: "card" }, table([
      { label: "Flag", render: (f) => h("span", {}, f.key, h("br"), h("span", { class: "muted" }, f.description)) },
      { label: "Included in plans", render: (f) => f.plans.join(", ") || "-" },
      { label: "Override", render: (f) => {
        const sel = h("select", { disabled: !canFlag }, [["", "Follow plan"], ["true", "Force on"], ["false", "Force off"]].map(([v, l]) =>
          h("option", { value: v, selected: v === (f.override == null ? "" : String(f.override)) }, l)));
        sel.addEventListener("change", () => guarded(async () => {
          await api("PUT", `/platform/v1/tenants/${id}/flags/${f.key}`, { enabled: sel.value === "" ? null : sel.value === "true" }); toast("Saved");
        }));
        return sel; } },
    ], d.flags)),
    h("h3", {}, "Staff"),
    h("div", { class: "card" }, canImp ? h("div", {}, h("label", {}, "Support session reason (required, audited)"), reason) : null,
      table([{ label: "Name", key: "full_name" }, { label: "Email", key: "email" }, { label: "Role", key: "role" },
        { label: "Active", render: (u) => pill(u.active ? "yes" : "no", u.active ? "ok" : "bad") },
        { label: "", render: (u) => canImp && u.active ? h("button", { class: "secondary", onclick: () => impersonate(u.id) }, "Sign in as") : "" }], d.users)),
    h("h3", {}, "Outlets"), h("div", { class: "card" }, table([{ label: "Name", key: "name" }, { label: "Type", key: "type" }], d.outlets)));
}

async function viewGst(main) {
  const rates = await api("GET", "/platform/v1/gst-rates");
  const canWrite = me.role === "super_admin";
  const code = h("input", { placeholder: "FOOD_5" }), pct = h("input", { type: "number", step: "0.01" }), date = h("input", { type: "date" });
  mount(main, h("h2", {}, "GST rate table"), h("p", { class: "muted" }, "Rates are data, not code. New rates start on a future date; past rates are never edited. Verify every rate with your CA."),
    canWrite ? h("div", { class: "card" }, h("div", { class: "row" }, h("div", {}, h("label", {}, "Code"), code), h("div", {}, h("label", {}, "Rate %"), pct),
      h("div", {}, h("label", {}, "Effective from (future date)"), date),
      h("button", { onclick: () => guarded(async () => { await api("POST", "/platform/v1/gst-rates", { code: code.value.trim(), ratePercent: Number(pct.value), effectiveFrom: date.value }); toast("Rate added"); showShell("GST rates"); }) }, "Add rate"))) : null,
    h("div", { class: "card" }, table([{ label: "Code", key: "code" }, { label: "Rate %", key: "rate_percent" }, { label: "Effective from", render: (r) => String(r.effective_from).slice(0, 10) }], rates)));
}

async function viewAudit(main) {
  const rows = await api("GET", "/platform/v1/audit");
  mount(main, h("h2", {}, "Platform audit log"), h("div", { class: "card" }, table([
    { label: "When", render: (r) => fmtDate(r.created_at) }, { label: "Action", key: "action" },
    { label: "Details", render: (r) => (r.details ? JSON.stringify(r.details) : "") }], rows)));
}

S.get() ? showShell() : showLogin();
