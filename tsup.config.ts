import { defineConfig } from "tsup";

export default defineConfig({
  // ops-cli: migrations and backup records in the production image (D-245).
  entry: ["src/server.ts", "src/worker.ts", "src/ops-cli.ts"],
  format: ["esm"],
  target: "node22",
  clean: true,
  sourcemap: true,
  // Workspace packages export TypeScript source, so they must be bundled.
  noExternal: [/^@supershop\//],
  // The migrator reads the SQL files and the journal next to the bundle (`dist/migrations`);
  // drizzle-kit's schema snapshots are for generating migrations only.
  onSuccess:
    "rm -rf dist/migrations && mkdir -p dist/migrations/meta && cp src/db/migrations/*.sql dist/migrations/ && cp src/db/migrations/meta/_journal.json dist/migrations/meta/",
});
