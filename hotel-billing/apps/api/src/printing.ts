import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { WebSocket } from "ws";
import { z } from "zod";
import { withTenant } from "./db.js";
import { requireAuth } from "./auth.js";
import { randomToken, sha256 } from "./crypto.js";
import { renderTest } from "./escpos.js";
import { publish } from "./realtime.js";

const MAX_ATTEMPTS = 5;
const RETRY_AFTER_SECONDS = 10;      // a job not confirmed (or failed) is tried again after this long
const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw Object.assign(new Error(r.error.issues[0]?.message ?? "Invalid request"), { statusCode: 400 });
  return r.data;
};
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const id = z.string().uuid();

// ---------- Agent connections: one room per hotel outlet ----------
const agents = new Map<string, Set<WebSocket>>();
const roomKey = (tenantId: string, outletId: string) => `${tenantId}:${outletId}`;
export const agentOnline = (tenantId: string, outletId: string) => (agents.get(roomKey(tenantId, outletId))?.size ?? 0) > 0;

/** Finds the printer for a kitchen section: the printer assigned to it, else the outlet's default printer. */
export async function findPrinter(q: pg.PoolClient, outletId: string, section: string) {
  const r = await q.query(
    `SELECT p.id, p.paper_mm FROM printers p LEFT JOIN kitchen_sections ks ON ks.id=p.kitchen_section_id
     WHERE p.outlet_id=$1 AND p.active AND (lower(ks.name)=lower($2) OR p.kitchen_section_id IS NULL)
     ORDER BY (p.kitchen_section_id IS NULL) LIMIT 1`, [outletId, section]);
  return r.rows[0] as { id: string; paper_mm: 58 | 80 } | undefined;
}

export async function createPrintJob(q: pg.PoolClient, j: { tenantId: string; outletId: string; printerId: string; kind: "kot" | "bill" | "test" | "report"; refId?: string; title: string; data: Buffer }) {
  return (await q.query(
    "INSERT INTO print_jobs (tenant_id, outlet_id, printer_id, kind, ref_id, title, data) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [j.tenantId, j.outletId, j.printerId, j.kind, j.refId ?? null, j.title, j.data])).rows[0].id as string;
}

/** Sends waiting jobs to the outlet's connected print agent. Call after the transaction that created them has committed. */
export async function dispatch(tenantId: string, outletId: string) {
  const room = agents.get(roomKey(tenantId, outletId));
  if (!room?.size) return;                                                  // no agent online: jobs wait in the queue
  const jobs = await withTenant(tenantId, async (q) => (await q.query(
    `UPDATE print_jobs j SET status='sent', attempts=attempts+1, sent_at=now()
     FROM printers p WHERE j.id IN (
        SELECT id FROM print_jobs WHERE outlet_id=$1 AND status='queued' AND (sent_at IS NULL OR sent_at < now() - make_interval(secs => $2))
        ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED) AND p.id=j.printer_id
     RETURNING j.id, j.data, j.title, j.attempts, p.host, p.port`, [outletId, RETRY_AFTER_SECONDS])).rows);
  for (const j of jobs) {
    const msg = JSON.stringify({ type: "job", id: j.id, title: j.title, attempt: j.attempts, printer: { host: j.host, port: j.port }, data: Buffer.from(j.data).toString("base64") });
    for (const s of room) if (s.readyState === 1) { s.send(msg); break; }   // one agent prints each job
  }
}

/** Marks jobs that were sent but never confirmed, and retries them. Runs every few seconds while the server is up. */
export async function sweepPrintJobs() {
  for (const key of [...agents.keys()]) {
    if (!agents.get(key)?.size) continue;
    const [tenantId, outletId] = key.split(":") as [string, string];
    await withTenant(tenantId, async (q) => {
      const dead = await q.query(
        `UPDATE print_jobs SET status = CASE WHEN attempts >= $3 THEN 'failed' ELSE 'queued' END, last_error = COALESCE(last_error, 'Printer agent did not confirm')
         WHERE outlet_id=$1 AND status='sent' AND sent_at < now() - make_interval(secs => $2) RETURNING status`, [outletId, RETRY_AFTER_SECONDS * 2, MAX_ATTEMPTS]);
      if (dead.rows.some((r) => r.status === "failed")) publish(tenantId, { type: "print.failed", outletId });
    });
    await dispatch(tenantId, outletId);
  }
}
export function startPrintSweeper() { return setInterval(() => { sweepPrintJobs().catch(() => {}); }, 5000); }

export function registerPrinting(app: FastifyInstance) {
  // ---------- The print agent connects here (outbound from the restaurant, so no router setup is needed) ----------
  app.get("/agent/ws", { websocket: true }, (socket, req) => {
    const tenantId = req.tenantId;
    if (!tenantId) return socket.close(4404, "Unknown tenant");
    const timer = setTimeout(() => socket.close(4401, "Auth timeout"), 5000);
    let outletId: string | null = null;
    socket.on("message", async (raw: Buffer) => {
      if (raw.length > 4096) return;
      let msg: { type?: string; token?: string; id?: string; ok?: boolean; error?: string };
      try { msg = JSON.parse(raw.toString()); } catch { return socket.close(4400, "Bad message"); }
      if (!outletId) {
        if (msg.type !== "auth" || typeof msg.token !== "string") return socket.close(4401, "Auth required");
        const t = await withTenant(tenantId, async (q) => (await q.query(
          "UPDATE agent_tokens SET last_seen=now() WHERE token_hash=$1 AND revoked_at IS NULL RETURNING outlet_id", [sha256(msg.token!)])).rows[0]);
        if (!t) return socket.close(4401, "Invalid token");
        clearTimeout(timer); outletId = t.outlet_id;
        const k = roomKey(tenantId, outletId!);
        if (!agents.has(k)) agents.set(k, new Set());
        agents.get(k)!.add(socket);
        socket.send(JSON.stringify({ type: "ready", outletId }));
        publish(tenantId, { type: "agent.changed", outletId: outletId! });
        return void dispatch(tenantId, outletId!);          // flush anything that queued while the agent was offline
      }
      if (msg.type === "ack" && typeof msg.id === "string") {
        const failed = await withTenant(tenantId, async (q) => (await q.query(
          `UPDATE print_jobs SET status = CASE WHEN $3 THEN 'printed' WHEN attempts >= $5 THEN 'failed' ELSE 'queued' END,
             printed_at = CASE WHEN $3 THEN now() END, last_error = CASE WHEN $3 THEN NULL ELSE $4 END
           WHERE id=$1 AND outlet_id=$2 AND status='sent' RETURNING status`, [msg.id, outletId, msg.ok === true, String(msg.error ?? "Printer error").slice(0, 200), MAX_ATTEMPTS])).rows[0]?.status === "failed");
        if (failed) publish(tenantId, { type: "print.failed", outletId: outletId! });
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (outletId) { agents.get(roomKey(tenantId, outletId))?.delete(socket); publish(tenantId, { type: "agent.changed", outletId }); }
    });
  });

  // ---------- Printer and agent setup (settings permission) ----------
  const setup = requireAuth("settings.manage"), read = requireAuth("orders.create");
  const audit = (q: pg.PoolClient, req: FastifyRequest, action: string, entityId: string, details: unknown) =>
    q.query("INSERT INTO audit_logs (tenant_id, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,'printer',$4,$5)", [req.tenantId, req.user!.id, action, entityId, JSON.stringify(details)]);

  app.get("/api/v1/outlets/:outletId/printers", { preHandler: setup }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const rows = await withTenant(req.tenantId!, async (q) => (await q.query(
      `SELECT p.id, p.name, p.host, p.port, p.paper_mm, p.active, p.kitchen_section_id, ks.name AS section FROM printers p
       LEFT JOIN kitchen_sections ks ON ks.id=p.kitchen_section_id WHERE p.outlet_id=$1 ORDER BY p.name`, [outletId])).rows);
    return { printers: rows, agentOnline: agentOnline(req.tenantId!, outletId) };
  });

  const printerBody = { name: z.string().trim().min(1).max(40), host: z.string().trim().regex(/^[a-zA-Z0-9.\-]{1,100}$/, "Printer address looks invalid"),
    port: z.number().int().min(1).max(65535).default(9100), paperMm: z.union([z.literal(58), z.literal(80)]).default(80), kitchenSectionId: id.nullable().optional() };

  app.post("/api/v1/outlets/:outletId/printers", { preHandler: setup }, async (req, reply) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object(printerBody), req.body);
    try {
      const r = await withTenant(req.tenantId!, async (q) => {
        const row = (await q.query("INSERT INTO printers (tenant_id, outlet_id, name, host, port, paper_mm, kitchen_section_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name",
          [req.tenantId, outletId, b.name, b.host, b.port, b.paperMm, b.kitchenSectionId ?? null])).rows[0];
        await audit(q, req, "printer.created", row.id, b); return row;
      });
      return reply.code(201).send(r);
    } catch (e) { const c = (e as { code?: string }).code; throw c === "23505" ? fail(409, "A printer with that name exists") : c === "23503" ? fail(400, "Outlet or kitchen section not found") : e; }
  });

  app.patch("/api/v1/printers/:id", { preHandler: setup }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const b = parse(z.object(printerBody).partial().extend({ active: z.boolean().optional() }), req.body);
    return withTenant(req.tenantId!, async (q) => {
      const r = await q.query(`UPDATE printers SET name=COALESCE($2,name), host=COALESCE($3,host), port=COALESCE($4,port), paper_mm=COALESCE($5,paper_mm),
          kitchen_section_id=CASE WHEN $6 THEN $7 ELSE kitchen_section_id END, active=COALESCE($8,active) WHERE id=$1`,
        [p.id, b.name ?? null, b.host ?? null, b.port ?? null, b.paperMm ?? null, b.kitchenSectionId !== undefined, b.kitchenSectionId ?? null, b.active ?? null]);
      if (!r.rowCount) throw fail(404, "Printer not found");
      await audit(q, req, "printer.updated", p.id, b); return { ok: true };
    });
  });

  app.post("/api/v1/printers/:id/test", { preHandler: setup }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const pr = (await q.query("SELECT id, outlet_id, name, paper_mm FROM printers WHERE id=$1 AND active", [p.id])).rows[0];
      if (!pr) throw fail(404, "Printer not found");
      await createPrintJob(q, { tenantId: req.tenantId!, outletId: pr.outlet_id, printerId: pr.id, kind: "test", title: `Test: ${pr.name}`, data: renderTest(pr.name, pr.paper_mm) });
      return pr.outlet_id as string;
    });
    await dispatch(req.tenantId!, outletId);
    return { queued: true, agentOnline: agentOnline(req.tenantId!, outletId) };
  });

  // The token is shown once. Only its hash is stored, so a lost token means making a new one.
  app.post("/api/v1/outlets/:outletId/agent-tokens", { preHandler: setup }, async (req, reply) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const b = parse(z.object({ name: z.string().trim().min(1).max(40) }), req.body);
    const token = `hbagent_${randomToken()}`;
    try {
      const row = await withTenant(req.tenantId!, async (q) => {
        const r = (await q.query("INSERT INTO agent_tokens (tenant_id, outlet_id, name, token_hash) VALUES ($1,$2,$3,$4) RETURNING id", [req.tenantId, outletId, b.name, sha256(token)])).rows[0];
        await audit(q, req, "agent_token.created", r.id, { name: b.name, outletId }); return r;
      });
      return reply.code(201).send({ id: row.id, token });
    } catch (e) { if ((e as { code?: string }).code === "23503") throw fail(404, "Outlet not found"); throw e; }
  });
  app.get("/api/v1/outlets/:outletId/agent-tokens", { preHandler: setup }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    return withTenant(req.tenantId!, async (q) => (await q.query("SELECT id, name, last_seen, revoked_at FROM agent_tokens WHERE outlet_id=$1 ORDER BY created_at", [outletId])).rows);
  });
  app.delete("/api/v1/agent-tokens/:id", { preHandler: setup }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    return withTenant(req.tenantId!, async (q) => {
      if (!(await q.query("UPDATE agent_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL", [p.id])).rowCount) throw fail(404, "Token not found");
      await audit(q, req, "agent_token.revoked", p.id, {}); return { ok: true };
    });
  });

  // ---------- Print queue visibility ----------
  app.get("/api/v1/outlets/:outletId/print-jobs", { preHandler: read }, async (req) => {
    const { outletId } = parse(z.object({ outletId: id }), req.params);
    const { status } = parse(z.object({ status: z.enum(["queued", "sent", "printed", "failed"]).optional() }), req.query);
    const jobs = await withTenant(req.tenantId!, async (q) => (await q.query(
      `SELECT j.id, j.kind, j.title, j.status, j.attempts, j.last_error, j.created_at, p.name AS printer FROM print_jobs j JOIN printers p ON p.id=j.printer_id
       WHERE j.outlet_id=$1 AND ($2::text IS NULL OR j.status=$2) ORDER BY j.created_at DESC LIMIT 50`, [outletId, status ?? null])).rows);
    return { jobs, agentOnline: agentOnline(req.tenantId!, outletId) };
  });

  app.post("/api/v1/print-jobs/:id/reprint", { preHandler: read }, async (req) => {
    const p = parse(z.object({ id }), req.params);
    const outletId = await withTenant(req.tenantId!, async (q) => {
      const j = (await q.query("SELECT outlet_id, printer_id, kind, ref_id, title, data FROM print_jobs WHERE id=$1", [p.id])).rows[0];
      if (!j) throw fail(404, "Print job not found");
      await createPrintJob(q, { tenantId: req.tenantId!, outletId: j.outlet_id, printerId: j.printer_id, kind: j.kind, refId: j.ref_id ?? undefined, title: `${j.title} (reprint)`, data: j.data });
      return j.outlet_id as string;
    });
    await dispatch(req.tenantId!, outletId);
    return { queued: true };
  });
}
