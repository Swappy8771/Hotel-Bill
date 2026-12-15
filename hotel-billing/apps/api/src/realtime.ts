import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { authenticateToken } from "./auth.js";

// In-memory rooms, one per hotel. A hotel's events only ever reach that hotel's sockets.
// With more than one API instance this becomes Redis pub/sub (planned for the scale-out work).
const rooms = new Map<string, Set<WebSocket>>();

export function publish(tenantId: string, event: { type: string; outletId?: string; [k: string]: unknown }) {
  const msg = JSON.stringify(event);
  for (const s of rooms.get(tenantId) ?? []) if (s.readyState === 1) s.send(msg);
}
export const connectionCount = (tenantId: string) => rooms.get(tenantId)?.size ?? 0;

export function registerRealtime(app: FastifyInstance) {
  app.get("/ws", { websocket: true }, (socket, req) => {
    const tenantId = req.tenantId;
    if (!tenantId) return socket.close(4404, "Unknown tenant");
    // A browser cannot send an Authorization header on a WebSocket, so the token comes as the first
    // message (never in the URL, where it would end up in logs). No token within 5 seconds: closed.
    const timer = setTimeout(() => socket.close(4401, "Auth timeout"), 5000);
    let joined = false;
    socket.on("message", async (raw: Buffer) => {
      if (joined || raw.length > 4096) return;
      let msg: { type?: string; token?: string };
      try { msg = JSON.parse(raw.toString()); } catch { return socket.close(4400, "Bad message"); }
      if (msg.type !== "auth" || typeof msg.token !== "string") return socket.close(4401, "Auth required");
      const a = await authenticateToken(msg.token, tenantId);
      if (!a || !a.perms.has("orders.create")) return socket.close(4401, "Not allowed");
      clearTimeout(timer); joined = true;
      if (!rooms.has(tenantId)) rooms.set(tenantId, new Set());
      rooms.get(tenantId)!.add(socket);
      socket.send(JSON.stringify({ type: "ready" }));
    });
    socket.on("close", () => { clearTimeout(timer); rooms.get(tenantId)?.delete(socket); });
  });
}
