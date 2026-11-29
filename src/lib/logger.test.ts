import { describe, expect, it } from "vitest";
import { serializeError } from "./logger";

describe("serializeError", () => {
  it("keeps SQL parameters of a failed query out of the logs", () => {
    const driver = new Error("invalid byte sequence for encoding");
    const error = Object.assign(
      new Error(
        'Failed query: insert into "users" ("phone", "password_hash") values ($1, $2)\nparams: 01712345678,$argon2id$v=19$secret-hash',
        { cause: driver },
      ),
      { query: 'insert into "users"', params: ["01712345678", "$argon2id$v=19$secret-hash"] },
    );
    const logged = JSON.stringify(serializeError(error));
    expect(logged).toContain("Failed query");
    expect(logged).toContain("invalid byte sequence");
    expect(logged).not.toContain("01712345678");
    expect(logged).not.toContain("secret-hash");
  });

  it("passes other values through", () => {
    expect(serializeError("plain")).toBe("plain");
  });
});
