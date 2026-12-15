// Tiny shared helpers. All text goes through textContent, so data can never inject markup.
export function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export function mount(node, ...kids) { node.replaceChildren(...kids.flat().filter(Boolean)); }

export function toast(msg, err = false) {
  const t = h("div", { class: "toast" + (err ? " err" : "") }, msg);
  document.body.append(t); setTimeout(() => t.remove(), 3500);
}

export function makeApi(storageKey, onUnauth, { refresh, onNet } = {}) {
  const get = () => sessionStorage.getItem(storageKey);
  let renewing = null;
  const send = async (method, url, body, headers) => {
    try {
      const res = await fetch(url, {
        method, headers: { "content-type": "application/json", ...(get() ? { authorization: `Bearer ${get()}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      onNet?.(true); return res;
    } catch { onNet?.(false); throw Object.assign(new Error("No connection. This needs the internet."), { name: "NetworkError" }); }
  };
  async function api(method, url, body, headers = {}) {
    let res = await send(method, url, body, headers);
    if (res.status === 401 && get() && refresh) {                       // the 15-minute login ran out: renew it once, quietly
      renewing ??= refresh().finally(() => { renewing = null; });
      if (await renewing) res = await send(method, url, body, headers);
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && get()) { sessionStorage.removeItem(storageKey); onUnauth?.(); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }
  return { api, get, set: (t) => sessionStorage.setItem(storageKey, t), clear: () => sessionStorage.removeItem(storageKey) };
}

export const fmtDate = (d) => (d ? new Date(d).toLocaleString() : "-");
export async function guarded(fn) { try { return await fn(); } catch (e) { toast(e.message, true); } }

export function table(cols, rows, emptyText = "Nothing here yet") {
  if (!rows.length) return h("p", { class: "muted" }, emptyText);
  return h("table", {}, h("thead", {}, h("tr", {}, cols.map((c) => h("th", {}, c.label)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, cols.map((c) => h("td", {}, c.render ? c.render(r) : r[c.key] ?? ""))))));
}
export const pill = (text, kind = "") => h("span", { class: `pill ${kind}` }, text);
