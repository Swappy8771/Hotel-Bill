import net from "node:net";
import WebSocket from "ws";

export type AgentOptions = {
  serverUrl: string;                 // e.g. wss://grand-hotel.example.com/agent/ws
  token: string;                     // created in the Hotel Admin panel, shown once
  hostHeader?: string;               // only for local testing
  log?: (msg: string) => void;
};

/** Sends raw ESC/POS bytes to a network printer (port 9100) and waits until they are written. */
export function printToNetwork(host: string, port: number, data: Buffer, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const fail = (e: Error) => { sock.destroy(); reject(e); };
    sock.setTimeout(timeoutMs, () => fail(new Error(`Printer ${host}:${port} did not respond`)));
    sock.once("error", (e) => fail(new Error(`Printer ${host}:${port}: ${e.message}`)));
    sock.once("connect", () => sock.end(data, () => resolve()));
  });
}

/**
 * Connects to the cloud, prints each job it is given, and confirms the result.
 * The cloud decides what to print and where; this program only moves bytes to the printer.
 * It reconnects by itself if the internet drops. Jobs wait safely in the cloud queue meanwhile.
 */
export function runAgent(opts: AgentOptions) {
  const log = opts.log ?? (() => {});
  let stopped = false, ws: WebSocket | null = null, backoff = 1000, queue: Promise<void> = Promise.resolve();
  let readyResolve: () => void; const ready = new Promise<void>((r) => (readyResolve = r));

  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(opts.serverUrl, { headers: opts.hostHeader ? { host: opts.hostHeader } : {} });
    ws.on("open", () => ws!.send(JSON.stringify({ type: "auth", token: opts.token })));
    ws.on("message", (raw) => {
      let m: { type: string; id?: string; title?: string; printer?: { host: string; port: number }; data?: string };
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === "ready") { backoff = 1000; log("connected"); readyResolve(); }
      if (m.type === "job" && m.id && m.printer && m.data) {
        const { id, printer, data, title } = m;
        queue = queue.then(async () => {                       // one job at a time, so tickets never interleave
          try { await printToNetwork(printer.host, printer.port, Buffer.from(data, "base64")); log(`printed: ${title}`); ws?.send(JSON.stringify({ type: "ack", id, ok: true })); }
          catch (e) { log(`failed: ${title}: ${(e as Error).message}`); ws?.send(JSON.stringify({ type: "ack", id, ok: false, error: (e as Error).message })); }
        });
      }
    });
    ws.on("close", (code) => {
      if (stopped) return;
      if (code === 4401) { log("The server rejected this token. Create a new one in the admin panel."); }
      setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000);
    });
    ws.on("error", (e) => log(`connection problem: ${e.message}`));
  };
  connect();
  return { ready, stop: () => { stopped = true; ws?.close(); } };
}
