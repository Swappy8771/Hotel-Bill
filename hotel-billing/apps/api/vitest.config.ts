import { defineConfig } from "vitest/config";
import { existsSync } from "node:fs";

if (existsSync("../../.env")) process.loadEnvFile("../../.env");

// Tests run against their own database, because they wipe tables. Your dev data is never touched.
const TEST_DB = "hotelbilling_test";
const swapDb = (url?: string) => url?.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);
process.env.DATABASE_OWNER_URL = swapDb(process.env.DATABASE_OWNER_URL);
process.env.DATABASE_APP_URL = swapDb(process.env.DATABASE_APP_URL);
process.env.JWT_SECRET ??= "test-only-secret-test-only-secret-0123456789";

export default defineConfig({
  test: { fileParallelism: false, testTimeout: 20000, hookTimeout: 30000, globalSetup: ["./test/global-setup.ts"] },
});
