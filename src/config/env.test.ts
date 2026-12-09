import { describe, expect, it } from "vitest";
import { OTP_IP_HOURLY_LIMIT } from "../middleware/rate-limit";
import { env, envSchema } from "./env";

/** The issues a configuration raises on one variable. */
function issuesOn(overrides: Record<string, string | undefined>, key: string): string[] {
  const result = envSchema.safeParse({ ...process.env, ...overrides });
  return result.success
    ? []
    : result.error.issues.filter((issue) => issue.path[0] === key).map((issue) => issue.message);
}

describe("environment (D-227 sign-in budget for test runs)", () => {
  it("keeps the real per-network limit unless the variable is set", () => {
    expect(OTP_IP_HOURLY_LIMIT).toBe(10);
    const parsed = envSchema.parse({ ...process.env, OTP_IP_HOURLY_LIMIT: "" });
    expect(parsed.OTP_IP_HOURLY_LIMIT).toBeUndefined();
    expect(env.OTP_IP_HOURLY_LIMIT).toBeUndefined();
  });

  it("takes a test-run budget outside production", () => {
    for (const NODE_ENV of ["development", "test"]) {
      const parsed = envSchema.parse({ ...process.env, NODE_ENV, OTP_IP_HOURLY_LIMIT: "200" });
      expect(parsed.OTP_IP_HOURLY_LIMIT).toBe(200);
    }
    expect(issuesOn({ OTP_IP_HOURLY_LIMIT: "0" }, "OTP_IP_HOURLY_LIMIT")).not.toEqual([]);
  });

  it("refuses to start in production with the budget set, at any value", () => {
    for (const value of ["10", "200"]) {
      expect(
        issuesOn({ NODE_ENV: "production", OTP_IP_HOURLY_LIMIT: value }, "OTP_IP_HOURLY_LIMIT"),
      ).toEqual(["the test-run sign-in budget is refused in production: unset it"]);
    }
    expect(
      issuesOn({ NODE_ENV: "production", OTP_IP_HOURLY_LIMIT: undefined }, "OTP_IP_HOURLY_LIMIT"),
    ).toEqual([]);
  });
});
