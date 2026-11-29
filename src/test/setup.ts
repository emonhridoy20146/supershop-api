import { afterAll, beforeAll } from "vitest";
import { closeDatabase } from "../db/client";
import { resetDatabase } from "./reset";

// Every test file starts from empty tables; HTTP tests may commit freely within their file.
beforeAll(async () => {
  await resetDatabase();
});

// Each test file gets its own module graph and therefore its own pool; close it when the file ends.
afterAll(async () => {
  await closeDatabase();
});
