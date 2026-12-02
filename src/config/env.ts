import { z } from "zod";

/** `NAME=` in a .env file means "not set". */
const blankIsUnset = <T extends z.ZodType>(inner: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), inner);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  SESSION_SECRET: z.string().min(32),
  /** Where uploaded files live (local driver). Production storage arrives with task 8.6. */
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  STORAGE_DIR: z.string().min(1).default("./storage"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  /** Where customers open links sent to them (receipt links in SMS). */
  PUBLIC_WEB_URL: z.url().default("http://localhost:3000"),
  /**
   * NTF-01: the SMS gateway. `log` records messages without sending (development and tests);
   * `sslwireless` sends through SSL Wireless SMS Plus (API v3).
   */
  SMS_PROVIDER: z.enum(["log", "sslwireless"]).default("log"),
  SMS_API_URL: blankIsUnset(z.url().optional()),
  SMS_API_TOKEN: blankIsUnset(z.string().min(1).optional()),
  /** NTF-05: the masking sender (the shop's name) for codes and transactional messages. */
  SMS_SENDER_ID: blankIsUnset(z.string().min(1).optional()),
  /** NTF-05: the non-masking (numeric) sender for promotional messages; none = not sent. */
  SMS_NONMASKING_SENDER_ID: blankIsUnset(z.string().min(1).optional()),
  /** NTF-05: a separate token for the non-masking route, when the gateway gives one. */
  SMS_NONMASKING_API_TOKEN: blankIsUnset(z.string().min(1).optional()),
});

const checked = schema.superRefine((value, ctx) => {
  if (value.SMS_PROVIDER !== "log") {
    for (const key of ["SMS_API_URL", "SMS_API_TOKEN", "SMS_SENDER_ID"] as const) {
      if (!value[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `required for ${value.SMS_PROVIDER}`,
        });
      }
    }
  }
  if (value.NODE_ENV === "production" && value.SMS_PROVIDER === "log") {
    ctx.addIssue({
      code: "custom",
      path: ["SMS_PROVIDER"],
      message: "production must send SMS through a gateway, not the log provider",
    });
  }
});

const parsed = checked.safeParse(process.env);
if (!parsed.success) {
  // Fail fast: a misconfigured server must not start.
  console.error("Invalid environment configuration:\n" + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
