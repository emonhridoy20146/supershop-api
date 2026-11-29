import { expect } from "vitest";
import { db, type Tx } from "../db/client";
import { pgError } from "../db/errors";

class Rollback extends Error {}

/**
 * Runs `fn` inside a transaction that is always rolled back, so the test leaves no rows behind.
 * Use for service and repository tests; HTTP tests commit and rely on unique test data.
 */
export async function withRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let outcome: { value: T } | undefined;
  try {
    await db.transaction(async (tx) => {
      outcome = { value: await fn(tx) };
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (!outcome) throw new Error("withRollback: the callback did not complete");
  return outcome.value;
}

/**
 * Asserts that `fn` fails with the given PostgreSQL error code. Runs it in a savepoint so the
 * surrounding test transaction stays usable.
 */
export async function expectPgError(
  tx: Tx,
  code: string,
  fn: (savepoint: Tx) => Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await tx.transaction(async (savepoint) => {
      await fn(savepoint);
    });
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected PostgreSQL error ${code}`).toBeDefined();
  expect(pgError(caught)?.code).toBe(code);
}
