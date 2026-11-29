import { passwordSchema } from "@supershop/shared";
import { describe, expect, it } from "vitest";
import {
  generatePassword,
  hashSecret,
  secretNeedsRehash,
  verifyAgainstDummy,
  verifySecret,
} from "./password";

describe("password hashing", () => {
  it("hashes with argon2id at the required cost and verifies", async () => {
    const hash = await hashSecret("correct horse battery");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifySecret(hash, "correct horse battery")).toBe(true);
    expect(await verifySecret(hash, "correct horse batterY")).toBe(false);
    expect(secretNeedsRehash(hash)).toBe(false);
  });

  it("salts every hash", async () => {
    expect(await hashSecret("same secret")).not.toBe(await hashSecret("same secret"));
  });

  it("treats a malformed hash as a failed verification", async () => {
    expect(await verifySecret("not-a-hash", "anything")).toBe(false);
  });

  it("flags weaker hashes for rehash", () => {
    const weaker = "$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2g";
    expect(secretNeedsRehash(weaker)).toBe(true);
  });

  it("the dummy verification always fails", async () => {
    expect(await verifyAgainstDummy("anything")).toBe(false);
  });

  it("generates passwords that pass the staff policy", () => {
    for (let index = 0; index < 20; index += 1) {
      const password = generatePassword();
      expect(passwordSchema.safeParse(password).success).toBe(true);
    }
  });
});
