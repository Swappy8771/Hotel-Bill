import Fastify from "fastify";
import websocket from "@fastify/websocket";
import rateLimit from "@fastify/rate-limit";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "./config.js";
import { withTenant } from "./db.js";
import { findTenantBySlug } from "./platform.js";
import { getFlags } from "./flags.js";
import { getConfig } from "./tenantConfig.js";
import { registerRoutes } from "./routes.js";
import { requireAuth } from "./auth.js";
import { registerPlatformRoutes } from "./platformRoutes.js";
import { registerHotelAdminRoutes } from "./hotelAdminRoutes.js";
import { registerMenuRoutes } from "./menuRoutes.js";
import { registerOrderRoutes } from "./orderRoutes.js";
import { registerRealtime } from "./realtime.js";
import { registerKitchenRoutes } from "./kitchenRoutes.js";
import { registerBillRoutes } from "./billRoutes.js";
import { registerPaymentRoutes } from "./paymentRoutes.js";
import { registerDayRoutes } from "./dayRoutes.js";
import { registerReportRoutes } from "./reportRoutes.js";
import { registerOnboardingRoutes } from "./onboardingRoutes.js";
import { registerExportRoutes } from "./exportRoutes.js";
import { registerPrinting } from "./printing.js";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "public");
const ASSETS: Record<string, string> = {
  "common.js": "text/javascript", "style.css": "text/css", "admin.js": "text/javascript", "app.js": "text/javascript", "offline.js": "text/javascript",
};

declare module "fastify" {
  interface FastifyRequest { tenantId?: string }
  interface FastifyInstance { heavyLimit: { max: number; timeWindow: string }; loginLimit: { max: number; timeWindow: string; keyGenerator: (req: FastifyRequest) => string } }
}

export type ServerOptions = { rateLimit?: { perTenantPerMinute?: number; loginPerMinute?: number } };

export function buildServer(opts: ServerOptions = {}) {
  const inTest = process.env.NODE_ENV === "test";
  const limits = {
    perTenant: opts.rateLimit?.perTenantPerMinute ?? Number(process.env.RATE_LIMIT_PER_TENANT_PER_MIN ?? (inTest ? 1_000_000 : 1200)),
    login: opts.rateLimit?.loginPerMinute ?? Number(process.env.RATE_LIMIT_LOGIN_PER_MIN ?? (inTest ? 1_000_000 : 20)),
  };
  const app = Fastify({
    logger: process.env.NODE_ENV === "test" ? false : { level: process.env.LOG_LEVEL ?? "info" },
  });

  app.register(websocket, { options: { maxPayload: 4096 } });

  // Host decides the audience: admin.<domain> is the Super Admin panel, <slug>.<domain> is a hotel.
  // The tenant is never read from a query string, body or custom header. A login token must also match it.
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    const suffix = `.${config.baseDomain}`;
    if (!host.endsWith(suffix)) return reply.code(404).send({ error: "Unknown tenant" });
    const sub = host.slice(0, -suffix.length);
    if (sub === "admin") {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
      req.isPlatform = true;
      return;
    }
    if (req.url.startsWith("/platform/")) return reply.code(404).send({ error: "Not found" });
    const tenant = await findTenantBySlug(sub);
    if (!tenant || tenant.status !== "active") return reply.code(404).send({ error: "Unknown tenant" });
    req.tenantId = tenant.id;
    req.log = req.log.child({ tenant_id: tenant.id });   // every log line carries the tenant id
  });

  // Fair use: every hotel has its own budget, so one busy or misbehaving hotel cannot slow the others down.
  // The key is the hotel, never the visitor's address, because a whole restaurant sits behind one IP.
  app.register(rateLimit, {
    global: true, max: limits.perTenant, timeWindow: "1 minute",
    keyGenerator: (req) => (req.tenantId ? `t:${req.tenantId}` : `ip:${req.ip}`),
    allowList: (req) => req.url === "/health" || req.url === "/favicon.ico" || req.url.startsWith("/assets/") || req.url === "/",
    errorResponseBuilder: (_req, ctx) => Object.assign(new Error(`Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} seconds.`), { statusCode: 429 }),
  });
  app.decorate("heavyLimit", { max: Number(process.env.RATE_LIMIT_HEAVY_PER_MIN ?? (inTest ? 1_000_000 : 30)), timeWindow: "1 minute" });
  app.decorate("loginLimit", { max: limits.login, timeWindow: "1 minute", keyGenerator: (req: import("fastify").FastifyRequest) => `login:${req.tenantId ?? "platform"}:${req.ip}` });

  // Everything below loads after the plugins above, so the rate limit and WebSocket support apply to every route.
  app.register(async (app) => {
    // Screens: one small page per audience, chosen by host.
    const sendFile = async (reply: import("fastify").FastifyReply, name: string, type: string) =>
      reply.type(type).header("cache-control", "no-store").send(await readFile(join(WEB_DIR, name)));
    app.get("/", async (req, reply) =>
      sendFile(reply, req.isPlatform ? "admin.html" : "app.html", "text/html; charset=utf-8"));
    // The offline helper must be served from the site root so it can cover every page. Only hotels use it, not the admin panel.
    app.get("/sw.js", async (req, reply) => {
      if (req.isPlatform) return reply.code(404).send({ error: "Not found" });
      return reply.type("text/javascript; charset=utf-8").header("service-worker-allowed", "/").header("cache-control", "no-store").send(await readFile(join(WEB_DIR, "sw.js")));
    });
    app.get("/assets/:file", async (req, reply) => {
      const { file } = req.params as { file: string };
      const type = ASSETS[file];
      if (!type) return reply.code(404).send({ error: "Not found" });
      return sendFile(reply, file, `${type}; charset=utf-8`);
    });

    app.get("/favicon.ico", async (_req, reply) => reply.code(204).send());

    app.get("/health", async () => ({ ok: true }));

    app.get("/api/v1/tenant/me", { preHandler: requireAuth() }, async (req) =>
      withTenant(req.tenantId!, async (q) => {
        const t = await q.query("SELECT id, slug, name FROM tenants");
        const o = await q.query("SELECT id, name, type FROM outlets ORDER BY created_at");
        return { tenant: t.rows[0], outlets: o.rows };
      }),
    );

    app.get("/api/v1/tenant/flags", { preHandler: requireAuth() }, async (req) => withTenant(req.tenantId!, (q) => getFlags(q)));
    app.get("/api/v1/tenant/config", { preHandler: requireAuth("settings.manage") }, async (req) => withTenant(req.tenantId!, (q) => getConfig(q)));

    registerRoutes(app);
    registerHotelAdminRoutes(app);
    registerMenuRoutes(app);
    registerOrderRoutes(app);
    registerKitchenRoutes(app);
    registerBillRoutes(app);
    registerPaymentRoutes(app);
    registerDayRoutes(app);
    registerReportRoutes(app);
    registerOnboardingRoutes(app);
    registerExportRoutes(app);
    app.register(async (scope) => { registerRealtime(scope); registerPrinting(scope); });   // load after the websocket plugin
    registerPlatformRoutes(app);

    app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
      req.log.error({ err }, "request failed");
      const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
      reply.code(status).send(status === 500 ? { error: "Internal error" } : { error: err.message, ...(err as { extra?: object }).extra });
    });
  });

  return app;
}
