import { runAgent } from "./agent.js";

const url = process.env.HB_URL, token = process.env.HB_TOKEN;
if (!url || !token) {
  console.error("Set HB_URL (your hotel address, e.g. https://grand-hotel.example.com) and HB_TOKEN (from Hotel Admin > Printers).");
  process.exit(1);
}
const serverUrl = url.replace(/^http/, "ws").replace(/\/$/, "") + "/agent/ws";
runAgent({ serverUrl, token, log: (m) => console.log(new Date().toISOString(), m) });
console.log("Print agent started. Leave this running on a computer in the restaurant.");
