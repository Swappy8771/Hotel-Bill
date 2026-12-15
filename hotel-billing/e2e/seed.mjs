import http from "node:http";
const HOST = "demo-hotel.localhost:3100";
export const req = (method, path, body, extra = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: "127.0.0.1", port: 3100, method, path, headers: { host: HOST, "content-type": "application/json", ...extra } }, (res) => {
    let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(s); } catch { return null; } })() })); });
  r.on("error", reject); if (body) r.write(JSON.stringify(body)); r.end(); });
export async function login() { const l = (await req("POST", "/api/v1/auth/login", { email: "owner@demo.test", password: "demo-owner-123" })).json; return { Authorization: `Bearer ${l.accessToken}`, authorization: `Bearer ${l.accessToken}` }; }
const A = await login();
const outlet = (await req("GET", "/api/v1/outlets", null, A)).json[0];
const secs = (await req("GET", `/api/v1/outlets/${outlet.id}/sections`, null, A)).json;
if (!secs.length) {
  const s = (await req("POST", `/api/v1/outlets/${outlet.id}/sections`, { name: "Hall" }, A)).json;
  await req("POST", `/api/v1/outlets/${outlet.id}/tables`, { sectionId: s.id, prefix: "T", from: 1, to: 6, capacity: 4 }, A);
}
const floor = (await req("GET", `/api/v1/outlets/${outlet.id}/floor`, null, A)).json;
console.log("seeded: tables", floor.sections.flatMap((s) => s.tables).map((t) => `${t.number}:${t.status}`).join(" "));
