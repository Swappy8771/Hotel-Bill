import { chromium } from "playwright-core";
import { req, login } from "./seed.mjs";
const URL = "http://demo-hotel.localhost:3100/";
const log = (...a) => console.log(...a), fail = (m) => { console.log("FAIL:", m); process.exitCode = 1; };
const check = (c, m) => (c ? log("  ok  ", m) : fail(m));
const A = await login();
const outlet = (await req("GET", "/api/v1/outlets", null, A)).json[0];
const menu = (await req("GET", `/api/v1/menu?outletId=${outlet.id}`, null, A)).json.categories.flatMap((c) => c.items);
const dosa = menu.find((i) => i.name === "Masala Dosa");

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
const context = await browser.newContext(); const page = await context.newPage();
const errors = []; page.on("pageerror", (e) => errors.push(e.message)); page.on("console", (m) => m.type() === "error" && !/ERR_INTERNET_DISCONNECTED/.test(m.text()) && errors.push(m.text()));
page.on("dialog", (d) => d.accept(d.type() === "prompt" ? "2" : undefined));
await page.goto(URL); await page.fill('input[type="email"]', "owner@demo.test"); await page.fill('input[type="password"]', "demo-owner-123"); await page.click("text=Sign in");
await page.waitForSelector(".tcard"); await page.waitForTimeout(1200);

log("A. an item sells out while the device is offline");
await context.setOffline(true); await page.evaluate(() => window.dispatchEvent(new Event("offline")));
await page.click(".tcard.vacant >> nth=0"); await page.waitForSelector(".ibtn");
await page.click(`.ibtn:has-text("Masala Dosa")`); await page.waitForSelector(".line");
await page.click("text=< Back to floor"); await page.waitForSelector(".tcard");
await req("PATCH", `/api/v1/items/${dosa.id}/availability`, { available: false }, A);                    // the kitchen runs out
await context.setOffline(false); await page.evaluate(() => window.dispatchEvent(new Event("online")));
await page.waitForFunction(() => /need attention/.test(document.getElementById("net")?.textContent), null, { timeout: 15000 });
check(true, `badge flags the problem: "${(await page.textContent("#net")).trim()}"`);
await page.click("#net"); await page.waitForSelector("text=not available");
check((await page.textContent("main")).includes("Added Masala Dosa"), "Sync page names the item that failed and the reason");
await page.click("text=Discard"); await page.waitForSelector("text=Everything is saved on the server");
check(true, "discarding clears it");
await req("PATCH", `/api/v1/items/${dosa.id}/availability`, { available: true }, A);

log("B. the 15-minute login runs out");
await page.evaluate(() => sessionStorage.setItem("hb_tenant_token", "expired.garbage.token"));
await page.click("nav >> text=Floor"); await page.waitForSelector(".tcard", { timeout: 8000 });
check(true, "the app renewed the login by itself and carried on");
check((await page.evaluate(() => sessionStorage.getItem("hb_tenant_token"))) !== "expired.garbage.token", "a fresh token is in use");

log("C. signing out with unsent work warns first");
await context.setOffline(true); await page.evaluate(() => window.dispatchEvent(new Event("offline")));
await page.click(".tcard.vacant >> nth=0"); await page.waitForSelector(".ibtn");
let warned = ""; page.removeAllListeners("dialog"); page.on("dialog", async (d) => { warned = d.message(); await d.dismiss(); });
await page.click("text=Sign out"); await page.waitForTimeout(300);
check(/have not reached the server/.test(warned), `warns before sign-out: "${warned.slice(0, 60)}..."`);
check(!!(await page.$("#net")), "stays signed in when the warning is declined");
await context.setOffline(false); await page.evaluate(() => window.dispatchEvent(new Event("online")));
await page.waitForFunction(() => document.getElementById("net")?.textContent.trim() === "Online", null, { timeout: 15000 });
check(errors.length === 0, `no browser errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
