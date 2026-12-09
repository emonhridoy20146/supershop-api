import { defineConfig } from "vitest/config";

/**
 * Exit checks (`pnpm exit:phase8`): they build and run the release image against a fresh
 * PostgreSQL cluster, so they need root, Docker and pgBackRest and stay out of `pnpm check`.
 * Steps depend on each other and run in order.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/exit/*.check.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    bail: 1,
    testTimeout: 20 * 60_000,
    hookTimeout: 5 * 60_000,
  },
});
