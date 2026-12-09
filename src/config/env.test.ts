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

describe("environment (D-245 file storage)", () => {
  const s3 = {
    STORAGE_DRIVER: "s3",
    S3_BUCKET: "supershop-files",
    S3_ACCESS_KEY_ID: "key-id",
    S3_SECRET_ACCESS_KEY: "secret",
  };

  it("needs the bucket and both keys for the s3 driver", () => {
    for (const key of ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) {
      expect(issuesOn({ ...s3, [key]: undefined }, key)).not.toEqual([]);
    }
    const parsed = envSchema.parse({ ...process.env, ...s3 });
    expect(parsed.S3_FORCE_PATH_STYLE).toBe(true);
    expect(parsed.S3_SERVER_SIDE_ENCRYPTION).toBe("AES256");
    expect(envSchema.parse({ ...process.env, ...s3, S3_FORCE_PATH_STYLE: "false" })).toMatchObject({
      S3_FORCE_PATH_STYLE: false,
    });
  });

  it("refuses local disk storage in production", () => {
    expect(
      issuesOn({ NODE_ENV: "production", STORAGE_DRIVER: "local" }, "STORAGE_DRIVER"),
    ).not.toEqual([]);
    expect(issuesOn({ NODE_ENV: "production", ...s3 }, "STORAGE_DRIVER")).toEqual([]);
  });
});
