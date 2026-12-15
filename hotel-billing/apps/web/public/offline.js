// Offline support: a queue of changes made without a connection, and the logic that sends them later.
// This file has no browser-only code in its logic, so the same module is tested in Node against the real server.
//
// What works offline: opening a table, adding items, changing or removing items not yet synced, sending to the kitchen (queued).
// What cannot: billing and payment (invoice numbers come from the server), and kitchen tickets cannot print until the connection returns.

export class NetworkError extends Error { constructor(m = "No connection") { super(m); this.name = "NetworkError"; } }
const isNetwork = (e) => e instanceof NetworkError || e?.name === "NetworkError";

// ---------- storage ----------
// A store is a small key-value box: get, put, del, list(prefix). Two versions: memory (tests) and IndexedDB (browser).
export function memoryStore() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async del(k) { m.delete(k); },
    async list(prefix) { return [...m.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => ({ key, value: structuredClone(value) })); },
  };
}

export function idbStore(dbName = "hb-offline", factory = globalThis.indexedDB, KeyRange = globalThis.IDBKeyRange) {
  const open = () => new Promise((res, rej) => {
    const r = factory.open(dbName, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  let dbp; const db = () => (dbp ??= open());
  const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction("kv", mode); const out = fn(t.objectStore("kv")); t.oncomplete = () => res(out.result ?? out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); };
  return {
    async get(k) { const d = await db(); return new Promise((res, rej) => { const r = d.transaction("kv").objectStore("kv").get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
    async put(k, v) { await tx("readwrite", (s) => { s.put(v, k); return {}; }); },
    async del(k) { await tx("readwrite", (s) => { s.delete(k); return {}; }); },
    async list(prefix) {
      const d = await db();
      return new Promise((res, rej) => {
        const out = [], r = d.transaction("kv").objectStore("kv").openCursor(KeyRange.bound(prefix, prefix + "￿"));
        r.onsuccess = () => { const c = r.result; if (c) { out.push({ key: c.key, value: c.value }); c.continue(); } else res(out); };
        r.onerror = () => rej(r.error);
      });
    },
  };
}

// ---------- the outbox ----------
const pad = (n) => String(n).padStart(9, "0");

export function createOutbox(store, { uuid = () => crypto.randomUUID(), now = () => new Date() } = {}) {
  let chain = Promise.resolve();                         // one change at a time, so the order is always the order of the taps
  const serial = (fn) => (chain = chain.then(fn, fn));
  const api = {
    /** kind: "open" | "add" | "kot". The server address and body are built by the caller. */
    enqueue: (op) => serial(async () => {
      const seq = ((await store.get("meta:seq")) ?? 0) + 1; await store.put("meta:seq", seq);
      const full = { id: uuid(), status: "queued", attempts: 0, error: null, ...op, seq, queuedAt: now().toISOString() };
      await store.put(`op:${pad(seq)}`, full);
      return full;
    }),
    list: async () => (await store.list("op:")).map((x) => x.value),
    get: async (id) => (await api.list()).find((o) => o.id === id),
    update: (id, patch) => serial(async () => { const o = (await store.list("op:")).find((x) => x.value.id === id); if (o) await store.put(o.key, { ...o.value, ...patch }); }),
    remove: (id) => serial(async () => { const o = (await store.list("op:")).find((x) => x.value.id === id); if (o) await store.del(o.key); }),
    /** A line added offline and then deleted before it ever synced just disappears from the queue. Returns false if it was already sent. */
    dropAdd: (lineId) => serial(async () => { const o = (await store.list("op:")).find((x) => x.value.kind === "add" && x.value.lineId === lineId && x.value.status === "queued"); if (!o) return false; await store.del(o.key); return true; }),
    setQty: (lineId, qty) => serial(async () => { const o = (await store.list("op:")).find((x) => x.value.kind === "add" && x.value.lineId === lineId && x.value.status === "queued"); if (!o) return false; await store.put(o.key, { ...o.value, body: { ...o.value.body, qty } }); return true; }),
    setNote: (lineId, note) => serial(async () => { const o = (await store.list("op:")).find((x) => x.value.kind === "add" && x.value.lineId === lineId && x.value.status === "queued"); if (!o) return false; await store.put(o.key, { ...o.value, body: { ...o.value.body, note } }); return true; }),
    retry: (id) => api.update(id, { status: "queued", error: null }),
    /** Throws away everything waiting for one order (used when its "open" step failed for good). */
    discardOrder: (orderId) => serial(async () => { for (const o of await store.list("op:")) if (o.value.orderId === orderId) await store.del(o.key); }),
    counts: async () => { const l = await api.list(); return { queued: l.filter((o) => o.status === "queued").length, conflicts: l.filter((o) => o.status === "conflict").length, total: l.length }; },
    hasOps: async (orderId) => (await api.list()).some((o) => o.orderId === orderId),
  };
  return api;
}

/** The three kinds of change that can be queued, with the exact request each one makes. Shared by the app and the tests. */
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
export const ops = {
  open: (o) => ({ kind: "open", orderId: o.id, method: "POST", url: "/api/v1/orders",
    body: defined({ id: o.id, outletId: o.outletId, type: o.type, tableId: o.tableId, pax: o.pax, customerName: o.customerName, customerPhone: o.customerPhone, deliveryAddress: o.deliveryAddress }) }),
  add: (orderId, lineId, itemId, sel = {}) => ({ kind: "add", orderId, lineId, method: "POST", url: `/api/v1/orders/${orderId}/items`,
    body: defined({ lineId, itemId, qty: sel.qty ?? 1, variantId: sel.variantId, note: sel.note, addonIds: sel.addonIds ?? [] }) }),
  kot: (orderId) => ({ kind: "kot", orderId, method: "POST", url: `/api/v1/orders/${orderId}/kot`, body: {} }),
};

// ---------- sending ----------
/**
 * Sends the queue in order. `send(op)` makes the request and returns { status, body } or throws a NetworkError.
 * Safe to run again after any interruption: every change carries its own idempotency key, so the server ignores repeats.
 * Returns { synced, merged, conflicts, stopped } where stopped is null, "offline", "auth" or "server".
 */
export async function flush(outbox, { send, refreshAuth = async () => false, onEvent = () => {} }) {
  const result = { synced: [], merged: [], conflicts: [], stopped: null };
  const held = new Set();                                  // orders whose "open" failed: nothing else for them can work
  for (const listed of await outbox.list()) {
    const op = await outbox.get(listed.id);                 // read it fresh: an earlier step in this run may have redirected it to another order
    if (!op) continue;
    if (op.status === "conflict" && op.kind === "open") held.add(op.orderId);
    if (op.status !== "queued" || held.has(op.orderId)) continue;
    let res;
    try {
      res = await send(op);
      if (res.status === 401) { if (await refreshAuth()) res = await send(op); }
    } catch (e) { if (isNetwork(e)) { result.stopped = "offline"; break; } throw e; }
    if (res.status === 401) { result.stopped = "auth"; break; }
    if (res.status === 429 || res.status >= 500) { await outbox.update(op.id, { attempts: op.attempts + 1, error: `Server busy (${res.status})` }); result.stopped = "server"; break; }
    const message = res.body?.error ?? `Rejected (${res.status})`;

    if (res.status >= 200 && res.status < 300) { await outbox.remove(op.id); result.synced.push(op); onEvent({ type: "synced", op }); continue; }
    if (res.status === 409 && op.kind === "open" && res.body?.orderId) {
      // Another device opened this table first. Our items join the order that is already there.
      const to = res.body.orderId;
      for (const later of await outbox.list()) if (later.orderId === op.orderId && later.id !== op.id)
        await outbox.update(later.id, { orderId: to, url: later.url.replace(op.orderId, to) });
      await outbox.remove(op.id); result.merged.push({ from: op.orderId, to }); onEvent({ type: "merged", from: op.orderId, to });
      continue;
    }
    if (res.status === 409 && op.kind === "kot" && /Nothing new/i.test(message)) { await outbox.remove(op.id); onEvent({ type: "noop", op }); continue; }   // already sent from elsewhere
    await outbox.update(op.id, { status: "conflict", attempts: op.attempts + 1, error: message });
    if (op.kind === "open") held.add(op.orderId);
    result.conflicts.push({ ...op, status: "conflict", error: message }); onEvent({ type: "conflict", op, message });
  }
  return result;
}

// ---------- local orders: what the screen shows while offline ----------
/** The same rules the server applies to add-ons, so a waiter sees the same price and the same mistakes offline. */
export function priceSelection(item, sel = {}) {
  const errors = [], qty = sel.qty ?? 1, ids = sel.addonIds ?? [];
  if (!item.available) errors.push(`${item.name} is not available right now`);
  let unit = item.pricePaise, variantName = null;
  if (item.variants?.length) {
    const v = item.variants.find((x) => x.id === sel.variantId);
    if (!v) errors.push(`Choose a variant for ${item.name}`); else { unit = v.pricePaise; variantName = v.name; }
  } else if (sel.variantId) errors.push("This item has no variants");
  if (new Set(ids).size !== ids.length) errors.push("The same add-on was selected twice");
  const counts = new Map(); const addons = [];
  for (const id of new Set(ids)) {
    const g = (item.addonGroups ?? []).find((x) => x.addons.some((a) => a.id === id));
    if (!g) { errors.push("An add-on does not belong to this item"); continue; }
    const a = g.addons.find((x) => x.id === id);
    if (!a.available) errors.push(`${a.name} is not available`);
    counts.set(g.id, (counts.get(g.id) ?? 0) + 1); addons.push({ name: a.name, pricePaise: a.pricePaise });
  }
  for (const g of item.addonGroups ?? []) {
    const n = counts.get(g.id) ?? 0;
    if (n < g.min) errors.push(`${g.name}: choose at least ${g.min}`);
    if (n > g.max) errors.push(`${g.name}: choose at most ${g.max}`);
  }
  const perUnit = unit + addons.reduce((a, x) => a + x.pricePaise, 0);
  return { ok: errors.length === 0, errors, unitPricePaise: unit, variantName, addons, lineTotalPaise: perUnit * qty };
}

export const recalc = (order) => ({ ...order, subtotalPaise: order.lines.filter((l) => l.status !== "cancelled").reduce((a, l) => a + l.lineTotalPaise, 0) });

export function newLocalOrder({ id, outletId, type, tableId = null, tableNumber = null, pax = null, captainName = null }) {
  return { id, outletId, type, status: "open", tableId, tableNumber, tokenNo: null, pax, captainName, lines: [], subtotalPaise: 0, local: true, openedAt: new Date().toISOString() };
}

export function addLocalLine(order, item, sel, lineId) {
  const p = priceSelection(item, sel);
  if (!p.ok) throw Object.assign(new Error(p.errors.join("; ")), { errors: p.errors });
  const line = { id: lineId, itemId: item.id, name: item.name, variantName: p.variantName, qty: sel.qty ?? 1, note: sel.note ?? null, status: "pending", unsynced: true,
    unitPricePaise: p.unitPricePaise, addons: p.addons, lineTotalPaise: p.lineTotalPaise, kotNo: null, billId: null };
  return recalc({ ...order, lines: [...order.lines, line] });
}

export function editLocalLine(order, lineId, { qty, remove }) {
  const lines = order.lines.flatMap((l) => {
    if (l.id !== lineId) return [l];
    if (l.status !== "pending") throw new Error("This item was already sent to the kitchen");
    if (remove) return l.unsynced ? [] : [{ ...l, status: "cancelled", lineTotalPaise: l.lineTotalPaise }];
    const perUnit = l.unitPricePaise + l.addons.reduce((a, x) => a + x.pricePaise, 0);
    return [{ ...l, qty, lineTotalPaise: perUnit * qty }];
  });
  return recalc({ ...order, lines });
}

/** Marks pending items as handed to the kitchen. They are only really sent when the queue reaches the server. */
export const markKotQueued = (order) => ({ ...order, lines: order.lines.map((l) => (l.status === "pending" ? { ...l, status: "sent", kotQueued: true } : l)) });

// ---------- remembered copies of server data, for showing while offline ----------
export const cache = {
  put: (store, key, value) => store.put(`cache:${key}`, { value, takenAt: new Date().toISOString() }),
  get: (store, key) => store.get(`cache:${key}`),
};
export const localOrders = {
  save: (store, order) => store.put(`order:${order.id}`, order),
  get: (store, id) => store.get(`order:${id}`),
  del: (store, id) => store.del(`order:${id}`),
  list: async (store) => (await store.list("order:")).map((x) => x.value),
  /** Once nothing is waiting for an order, the server's copy is the truth and the local one is dropped. */
  prune: async (store, outbox) => { for (const o of await localOrders.list(store)) if (!(await outbox.hasOps(o.id))) await store.del(`order:${o.id}`); },
};
