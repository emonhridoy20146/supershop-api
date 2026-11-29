import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    env: {
      NODE_ENV: "test",
      DATABASE_URL: "postgres://supershop:supershop@localhost:5432/supershop_test",
      SESSION_SECRET: "test-secret-test-secret-test-secret-test",
      CORS_ORIGINS: "http://localhost:3000",
      LOG_LEVEL: "silent",
    },
  },
});
