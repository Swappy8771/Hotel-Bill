import { chromium } from "playwright-core";
import { req, login } from "./seed.mjs";

const URL = "http://demo-hotel.localhost:3100/";
const log = (...a) => console.log(...a);
const fail = (m) => { console.log("FAIL:", m); process.exitCode = 1; };
const check = (cond, m) => (cond ? log("  ok  ", m) : fail(m));

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
const context = await browser.newContext();
const page = await context.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("console", (m) => m.type() === "error" && !/ERR_INTERNET_DISCONNECTED/.test(m.text()) && errors.push(m.text()));
page.on("dialog", async (d) => { log("  (dialog)", d.message().split("\n")[0]); await d.accept(d.type() === "prompt" ? "2" : undefined); });

log("1. sign in");
await page.goto(URL);
await page.fill('input[type="email"]', "owner@demo.test"); await page.fill('input[type="password"]', "demo-owner-123"); await page.click("text=Sign in");
await page.waitForSelector("text=Floor", { timeout: 8000 });
await page.waitForSelector(".tcard", { timeout: 8000 });
check((await page.textContent("#net")).trim() === "Online", "shows Online");
await page.waitForTimeout(1500);                                                       // lets the menu cache and the service worker settle
const sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); await navigator.serviceWorker.ready; return !!r; });
check(sw, "service worker registered");

log("2. connection drops");
await context.setOffline(true);
await page.evaluate(() => window.dispatchEvent(new Event("offline")));
await page.waitForFunction(() => document.getElementById("net")?.textContent.startsWith("Offline"), null, { timeout: 4000 });
check(await page.isVisible("#offline-banner"), "offline banner is shown");

log("3. take an order with no connection");
await page.click(".tcard.vacant >> nth=0");                                           // prompt answered with 2 guests
await page.waitForSelector(".ibtn", { timeout: 6000 });                               // menu came from the device cache
check((await page.textContent(".pos")).includes("Saved on this device"), "order is marked as saved on this device");
const itemName = await page.textContent(".ibtn >> nth=0");
await page.click(".ibtn >> nth=0");
await page.waitForSelector(".line");
check((await page.textContent(".line")).includes("saved on this device only"), "item line says it is saved on this device only");
await page.click("text=Send to kitchen");
await page.waitForSelector("text=KITCHEN HAS NOT RECEIVED IT", { timeout: 3000 });
check((await page.textContent(".pos")).includes("Kitchen has NOT received this yet"), "line warns the kitchen has not received it");
check((await page.textContent("#net")).includes("waiting"), `badge shows items waiting: "${(await page.textContent("#net")).trim()}"`);
const billBtn = await page.$("text=Generate bill"); check(!billBtn, "no billing button on an unsynced order");

log("4. reload the page while still offline");
await page.reload();
await page.waitForSelector("text=Floor", { timeout: 8000 });
await page.waitForSelector(".tcard", { timeout: 8000 });
check((await page.textContent("main")).includes("Offline: showing the floor"), "floor loads from the device with an offline notice");
check((await page.textContent("main")).includes("Not synced yet"), "the table with unsynced work is marked");

log("5. connection returns");
await context.setOffline(false);
await page.evaluate(() => window.dispatchEvent(new Event("online")));
await page.waitForFunction(() => document.getElementById("net")?.textContent.trim() === "Online", null, { timeout: 15000 });
check(true, "badge back to Online (queue drained)");

log("6. the server has it");
const A = await login();
const outlet = (await req("GET", "/api/v1/outlets", null, A)).json[0];
const open = (await req("GET", `/api/v1/orders?outletId=${outlet.id}&status=open`, null, A)).json;
const mine = open.find((o) => o.lines.some((l) => itemName.startsWith(l.name)));
check(!!mine, "order exists on the server");
check(mine && mine.pax === 2 && mine.lines.length === 1 && mine.lines[0].status === "sent", `order has 2 guests and its item is sent to the kitchen (${mine?.lines[0]?.name})`);
await page.click("text=Sync"); await page.waitForSelector("text=Everything is saved on the server");
check(true, "Sync page shows nothing waiting");

check(errors.length === 0, `no browser errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
