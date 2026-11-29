import { afterAll } from "vitest";
import { closeDatabase } from "../db/client";

// Each test file gets its own module graph and therefore its own pool; close it when the file ends.
afterAll(async () => {
  await closeDatabase();
});
