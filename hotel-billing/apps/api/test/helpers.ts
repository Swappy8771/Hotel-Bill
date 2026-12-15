import { migrate } from "../src/migrate.js";
import { createTenant } from "../src/platform.js";
import { getOwnerPool } from "../src/db.js";

export async function setupDb() {
  await migrate();
  // Clean slate for tests (owner connection bypasses RLS).
  await getOwnerPool().query("TRUNCATE platform_audit_logs, platform_users, approvals, sessions, role_permissions, audit_logs, tenant_feature_overrides, tenant_config, users, outlets, tenants RESTART IDENTITY CASCADE");
}

export async function twoTenants() {
  const a = await createTenant({ slug: "grand-hotel", name: "Grand Hotel", ownerEmail: "owner@grand.test", ownerName: "Owner A", ownerPassword: "owner-pass-A1" });
  const b = await createTenant({ slug: "sea-view", name: "Sea View", ownerEmail: "owner@sea.test", ownerName: "Owner B", ownerPassword: "owner-pass-B1" });
  return { a, b };
}

import type { FastifyInstance } from "fastify";

export const HOST_A = "grand-hotel.localhost";
export const HOST_B = "sea-view.localhost";

export async function loginAs(app: FastifyInstance, host: string, email: string, password: string) {
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: { host }, payload: { email, password } });
  return { status: res.statusCode, ...(res.json() as { accessToken: string; refreshToken: string }) };
}

export const authed = (host: string, token: string) => ({ host, authorization: `Bearer ${token}` });
