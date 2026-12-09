import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * The integration-test database. Override with TEST_DATABASE_URL (CI). Its name must end in
 * `_test`: src/test/global-setup.ts drops and recreates its schema on every run.
 */
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? "postgres://supershop:supershop@localhost:5432/supershop_test";
process.env.TEST_DATABASE_URL = testDatabaseUrl;

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test/global-setup.ts"],
    setupFiles: ["./src/test/setup.ts"],
    // Integration tests share one real PostgreSQL database, so files run one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: "test",
      RATE_LIMIT_STORE: "memory",
      DATABASE_URL: testDatabaseUrl,
      SESSION_SECRET: "test-secret-test-secret-test-secret-test",
      CORS_ORIGINS: "http://localhost:3000",
      LOG_LEVEL: "silent",
      STORAGE_DIR: path.join(os.tmpdir(), "supershop-test-storage"),
      BKASH_MODE: "fake",
      NAGAD_MODE: "fake",
      SSLCOMMERZ_MODE: "fake",
      BANGLA_QR_CALLBACK_SECRET: "test-bangla-qr-callback-secret",
      STEADFAST_MODE: "fake",
      PATHAO_MODE: "fake",
      ECOURIER_MODE: "fake",
      REDX_MODE: "fake",
      PAPERFLY_MODE: "fake",
      COURIER_WEBHOOK_SECRET: "test-courier-webhook-secret-0001",
      MAPS_MODE: "fake",
      GEOCODER_MODE: "fake",
      WEBHOOK_ALLOW_PRIVATE_HOSTS: "true",
    },
  },
});
