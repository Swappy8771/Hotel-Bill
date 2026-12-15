import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setupDb, twoTenants } from "./helpers.js";
import { withTenant, closePools } from "../src/db.js";
import { setFlagOverride, setPlan } from "../src/platform.js";
import { getFlags, resolveFlag, rolloutBucket } from "../src/flags.js";
import { getConfig, setConfig } from "../src/tenantConfig.js";

let A: { id: string }, B: { id: string };
beforeAll(async () => { await setupDb(); ({ a: A, b: B } = await twoTenants()); });
afterAll(closePools);

describe("feature flags", () => {
  it("plan decides module access", async () => {
    expect((await withTenant(A.id, getFlags))["module.inventory"]).toBe(false);
    await setPlan(A.id, "pro");
    expect((await withTenant(A.id, getFlags))["module.inventory"]).toBe(true);
    expect((await withTenant(A.id, getFlags))["module.rooms"]).toBe(false);
  });

  it("override wins over plan and affects only that tenant", async () => {
    await setFlagOverride(A.id, "module.inventory", false);
    await setFlagOverride(B.id, "module.rooms", true);
    expect((await withTenant(A.id, getFlags))["module.inventory"]).toBe(false);
    expect((await withTenant(B.id, getFlags))["module.rooms"]).toBe(true);
    expect((await withTenant(A.id, getFlags))["module.rooms"]).toBe(false);
  });

  it("rollout percent is sticky and roughly proportional", () => {
    const flag = { key: "x", default_enabled: false, plans: [], rollout_percent: 30 };
    expect(rolloutBucket("t1", "x")).toBe(rolloutBucket("t1", "x"));
    let on = 0;
    for (let i = 0; i < 2000; i++) if (resolveFlag(flag, { tenantId: `tenant-${i}`, plan: "basic" })) on++;
    expect(on).toBeGreaterThan(450);
    expect(on).toBeLessThan(750);
  });

  it("app role cannot change flag overrides", async () => {
    await expect(withTenant(A.id, (q) =>
      q.query("INSERT INTO tenant_feature_overrides (tenant_id,key,enabled) VALUES ($1,'module.qr_menu',true)", [A.id]),
    )).rejects.toThrow(/permission denied/);
  });
});

describe("tenant config", () => {
  it("returns defaults, then the tenant's own value, isolated per tenant", async () => {
    expect((await withTenant(A.id, getConfig))["billing.service_charge_percent"]).toBe(0);
    await withTenant(A.id, (q) => setConfig(q, A.id, null, "billing.service_charge_percent", 10));
    expect((await withTenant(A.id, getConfig))["billing.service_charge_percent"]).toBe(10);
    expect((await withTenant(B.id, getConfig))["billing.service_charge_percent"]).toBe(0);
  });

  it("rejects unknown keys and wrong types", async () => {
    await expect(withTenant(A.id, (q) => setConfig(q, A.id, null, "custom.hack", 1))).rejects.toThrow(/Unknown config key/);
    await expect(withTenant(A.id, (q) => setConfig(q, A.id, null, "billing.service_charge_percent", "ten"))).rejects.toThrow(/must be a number/);
  });

  it("writes an audit entry when config changes", async () => {
    const r = await withTenant(A.id, (q) => q.query("SELECT count(*)::int n FROM audit_logs WHERE action='config.changed'"));
    expect(r.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});
