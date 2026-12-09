import { z } from "zod";

/** `NAME=` in a .env file means "not set". */
const blankIsUnset = <T extends z.ZodType>(inner: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), inner);

const GATEWAY_MODES = ["none", "fake", "sandbox", "live"] as const;

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /**
   * OPS-06 (D-235): a streaming read replica that reports and analytics read from; unset = the
   * main database. Its sessions are read-only.
   */
  DATABASE_REPLICA_URL: blankIsUnset(z.url().optional()),
  /** Past this lag (seconds) reports go back to the main database until the replica catches up. */
  DATABASE_REPLICA_MAX_LAG_SECONDS: z.coerce.number().int().min(5).max(3600).default(120),
  /**
   * OPS-06 (D-235): a tablespace on cheaper storage, made by the DBA, that old monthly partitions
   * move to (job `partition-archive`); unset = partitions stay where they are.
   */
  ARCHIVE_TABLESPACE: blankIsUnset(
    z
      .string()
      // e.g. "archive_hdd"; https://regex101.com/r/0d7kXo/1
      .regex(/^[a-z_][a-z0-9_]{0,62}$/, { error: "A lower-case Postgres name" })
      .optional(),
  ),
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
  /**
   * Where uploaded files live (D-037, D-245): `local` disk (development, tests) or an
   * S3-compatible bucket (`s3`, required in production). The bucket stays private: every file,
   * public ones too, is served through the API.
   */
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_DIR: z.string().min(1).default("./storage"),
  /** The S3-compatible service; unset = Amazon S3 itself. */
  S3_ENDPOINT: blankIsUnset(z.url().optional()),
  S3_REGION: z.string().trim().min(1).default("us-east-1"),
  S3_BUCKET: blankIsUnset(z.string().trim().min(3).max(63).optional()),
  S3_ACCESS_KEY_ID: blankIsUnset(z.string().min(1).optional()),
  S3_SECRET_ACCESS_KEY: blankIsUnset(z.string().min(1).optional()),
  /** Most S3-compatible services want `bucket` in the path, not the host name. */
  S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Encryption at rest by the storage service; `none` only for a service that refuses it. */
  S3_SERVER_SIDE_ENCRYPTION: z.enum(["AES256", "none"]).default("AES256"),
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
  /** INT-04 (D-166): a second SMS gateway, tried when the first one fails; `none` = no failover. */
  SMS_FALLBACK_PROVIDER: z.enum(["none", "sslwireless", "bulksmsbd"]).default("none"),
  SMS_FALLBACK_API_URL: blankIsUnset(z.url().optional()),
  SMS_FALLBACK_API_TOKEN: blankIsUnset(z.string().min(1).optional()),
  SMS_FALLBACK_SENDER_ID: blankIsUnset(z.string().min(1).optional()),
  /** INT-04: e-mail. `none` = not set up (logged as skipped); `log` = development only. */
  EMAIL_PROVIDER: z.enum(["none", "log", "smtp"]).default("none"),
  /** `smtps://user:password@smtp.example.com:465` */
  SMTP_URL: blankIsUnset(z.url().optional()),
  EMAIL_FROM: blankIsUnset(z.string().min(3).optional()),
  /** INT-04: push through Firebase Cloud Messaging (HTTP v1, a service account). */
  PUSH_PROVIDER: z.enum(["none", "log", "fcm"]).default("none"),
  FCM_PROJECT_ID: blankIsUnset(z.string().min(1).optional()),
  FCM_CLIENT_EMAIL: blankIsUnset(z.string().min(3).optional()),
  /** The service account's PEM key; `\n` in the value stands for line breaks. */
  FCM_PRIVATE_KEY: blankIsUnset(z.string().min(20).optional()),
  /** INT-04: WhatsApp Business through Meta's Cloud API. */
  WHATSAPP_PROVIDER: z.enum(["none", "log", "cloud"]).default("none"),
  WHATSAPP_API_URL: z.url().default("https://graph.facebook.com/v21.0"),
  WHATSAPP_PHONE_NUMBER_ID: blankIsUnset(z.string().min(1).optional()),
  WHATSAPP_TOKEN: blankIsUnset(z.string().min(1).optional()),
  /** Signs the webhook calls (X-Hub-Signature-256). */
  WHATSAPP_APP_SECRET: blankIsUnset(z.string().min(1).optional()),
  /** Answers Meta's webhook verification. */
  WHATSAPP_VERIFY_TOKEN: blankIsUnset(z.string().min(8).optional()),
  /**
   * ONL-29 (D-210): masked calls through a click-to-call voice bridge. `http` posts
   * `{reference, from, to, callerId, maxSeconds}` to `${VOICE_API_URL}/calls` (Bearer
   * `VOICE_API_TOKEN`); the provider calls back `POST /api/v1/webhooks/voice`, signed with
   * `VOICE_WEBHOOK_SECRET` (HMAC-SHA256 hex of the raw body in `X-Voice-Signature`).
   */
  VOICE_PROVIDER: z.enum(["none", "log", "http"]).default("none"),
  VOICE_API_URL: blankIsUnset(z.url().optional()),
  VOICE_API_TOKEN: blankIsUnset(z.string().min(1).optional()),
  VOICE_WEBHOOK_SECRET: blankIsUnset(z.string().min(16).optional()),
  /**
   * CUS-08 (D-197): the SMS gateway sends replies to the shop's number to
   * `POST /api/v1/webhooks/sms` with this in `X-Sms-Inbound-Secret`. Unset: the hook is off.
   */
  SMS_INBOUND_SECRET: blankIsUnset(z.string().min(16).optional()),
  /**
   * INT-01 (D-170): where gateways send the customer back and post their notifications: this
   * API's address as the internet sees it.
   */
  PUBLIC_API_URL: z.url().default("http://localhost:4000"),
  /**
   * INT-05 (D-183): outbound webhooks go only to https addresses on the public internet. `true`
   * also allows http and private or loopback addresses — development and tests only.
   */
  WEBHOOK_ALLOW_PRIVATE_HOSTS: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * INT-01 gateways. `none` = not offered; `fake` = development and tests only (pays when told
   * to, never moves money); `sandbox` = the gateway's test system; `live` = real money.
   */
  BKASH_MODE: z.enum(GATEWAY_MODES).default("none"),
  BKASH_APP_KEY: blankIsUnset(z.string().min(1).optional()),
  BKASH_APP_SECRET: blankIsUnset(z.string().min(1).optional()),
  BKASH_USERNAME: blankIsUnset(z.string().min(1).optional()),
  BKASH_PASSWORD: blankIsUnset(z.string().min(1).optional()),
  NAGAD_MODE: z.enum(GATEWAY_MODES).default("none"),
  NAGAD_MERCHANT_ID: blankIsUnset(z.string().min(1).optional()),
  /** The merchant's Nagad account number (01XXXXXXXXX). */
  NAGAD_MERCHANT_NUMBER: blankIsUnset(z.string().min(11).optional()),
  /** PEM or bare base64 keys; `\n` in the value stands for line breaks. */
  NAGAD_MERCHANT_PRIVATE_KEY: blankIsUnset(z.string().min(20).optional()),
  NAGAD_PG_PUBLIC_KEY: blankIsUnset(z.string().min(20).optional()),
  SSLCOMMERZ_MODE: z.enum(GATEWAY_MODES).default("none"),
  SSLCOMMERZ_STORE_ID: blankIsUnset(z.string().min(1).optional()),
  SSLCOMMERZ_STORE_PASSWORD: blankIsUnset(z.string().min(1).optional()),
  /**
   * INT-02: the shared secret the Bangla QR acquirer signs its payment callbacks with
   * (HMAC-SHA256 of the raw body, hex, in `X-Signature`). Unset: callbacks are refused and the
   * cashier confirms QR payments with the transaction id.
   */
  BANGLA_QR_CALLBACK_SECRET: blankIsUnset(z.string().min(16).optional()),
  /**
   * INT-03 couriers (D-171). Same modes as the gateways: `fake` books pretend parcels for
   * development and tests; `sandbox` and `live` talk to the courier.
   */
  STEADFAST_MODE: z.enum(GATEWAY_MODES).default("none"),
  STEADFAST_API_KEY: blankIsUnset(z.string().min(1).optional()),
  STEADFAST_SECRET_KEY: blankIsUnset(z.string().min(1).optional()),
  PATHAO_MODE: z.enum(GATEWAY_MODES).default("none"),
  PATHAO_CLIENT_ID: blankIsUnset(z.string().min(1).optional()),
  PATHAO_CLIENT_SECRET: blankIsUnset(z.string().min(1).optional()),
  PATHAO_USERNAME: blankIsUnset(z.string().min(1).optional()),
  PATHAO_PASSWORD: blankIsUnset(z.string().min(1).optional()),
  PATHAO_STORE_ID: blankIsUnset(z.string().min(1).optional()),
  REDX_MODE: z.enum(GATEWAY_MODES).default("none"),
  REDX_API_TOKEN: blankIsUnset(z.string().min(1).optional()),
  PAPERFLY_MODE: z.enum(GATEWAY_MODES).default("none"),
  PAPERFLY_USERNAME: blankIsUnset(z.string().min(1).optional()),
  PAPERFLY_PASSWORD: blankIsUnset(z.string().min(1).optional()),
  PAPERFLY_KEY: blankIsUnset(z.string().min(1).optional()),
  PAPERFLY_MERCHANT_CODE: blankIsUnset(z.string().min(1).optional()),
  ECOURIER_MODE: z.enum(GATEWAY_MODES).default("none"),
  ECOURIER_USER_ID: blankIsUnset(z.string().min(1).optional()),
  ECOURIER_API_KEY: blankIsUnset(z.string().min(1).optional()),
  ECOURIER_API_SECRET: blankIsUnset(z.string().min(1).optional()),
  /** The eCourier package (rate plan) code from the merchant panel. */
  ECOURIER_PACKAGE_CODE: blankIsUnset(z.string().min(1).optional()),
  /**
   * The secret couriers send with status webhooks (Bearer, X-PATHAO-Signature or ?token). A
   * webhook only prompts us to ask the courier again; it is never trusted on its own. Unset:
   * webhooks are refused and the tracking job polls.
   */
  COURIER_WEBHOOK_SECRET: blankIsUnset(z.string().min(24).optional()),
  /** Pathao checks this header on our webhook answer when its integration is set up. */
  PATHAO_WEBHOOK_INTEGRATION_SECRET: blankIsUnset(z.string().min(1).optional()),
  /** INT-11 map search for addresses. The key stays on the server. */
  MAPS_MODE: z.enum(["none", "fake", "google", "barikoi"]).default("none"),
  GOOGLE_MAPS_API_KEY: blankIsUnset(z.string().min(1).optional()),
  BARIKOI_API_KEY: blankIsUnset(z.string().min(1).optional()),
  /** INT-15 (D-216): reads addresses into admin levels; works beside either map service. */
  GEOCODER_MODE: z.enum(["none", "fake", "barikoi"]).default("none"),
  /**
   * AIA-01, 02 (D-226): the staff assistant. `anthropic` calls the Claude API from this server
   * only (D-026); the key never reaches a client. `none` = the assistant is unavailable.
   */
  AI_PROVIDER: z.enum(["none", "anthropic"]).default("none"),
  ANTHROPIC_API_KEY: blankIsUnset(z.string().min(1).optional()),
  AI_MODEL: z.string().min(1).default("claude-opus-5-5"),
  /**
   * D-227: sign-in codes one network address may ask for in an hour, for end-to-end test runs
   * only (every test shopper signs in from 127.0.0.1). Unset: the real limit (10). Refused at
   * boot in production; the per-number and per-day limits never change.
   */
  OTP_IP_HOURLY_LIMIT: blankIsUnset(z.coerce.number().int().min(1).max(10_000).optional()),
  /**
   * 8.5 (D-242): where rate-limit counters live. `postgres` (default) is shared by every API
   * instance; `memory` is for tests and a one-process development server only.
   */
  RATE_LIMIT_STORE: z.enum(["postgres", "memory"]).default("postgres"),
  /**
   * 8.5 (D-242): API processes this server runs (Node cluster), one per core the database can
   * spare. Each instance behind a load balancer may run several.
   */
  API_WORKERS: z.coerce.number().int().min(1).max(64).default(1),
  /** ADM-05 (D-230): the release shown on the system health page; set by the deploy. */
  APP_VERSION: z.string().trim().min(1).max(64).default("dev"),
  /** OPS-02 (D-233): where unexpected errors are reported (Sentry DSN). Unset: not reported. */
  SENTRY_DSN: blankIsUnset(z.url().optional()),
  /** The environment name on reported errors; defaults to NODE_ENV (e.g. `staging`). */
  SENTRY_ENVIRONMENT: blankIsUnset(z.string().trim().min(1).max(64).optional()),
  /**
   * OPS-02 (D-233): the bearer token Prometheus sends to `GET /metrics`. Unset: `/metrics`
   * answers 404, so the endpoint is closed until the operator sets it.
   */
  METRICS_TOKEN: blankIsUnset(z.string().min(32).optional()),
});

const REQUIRED_FOR: readonly {
  readonly key:
    | "SMS_FALLBACK_PROVIDER"
    | "EMAIL_PROVIDER"
    | "PUSH_PROVIDER"
    | "WHATSAPP_PROVIDER"
    | "VOICE_PROVIDER"
    | "BKASH_MODE"
    | "NAGAD_MODE"
    | "SSLCOMMERZ_MODE"
    | "STEADFAST_MODE"
    | "PATHAO_MODE"
    | "REDX_MODE"
    | "PAPERFLY_MODE"
    | "ECOURIER_MODE"
    | "MAPS_MODE"
    | "GEOCODER_MODE"
    | "AI_PROVIDER";
  readonly value: string;
  readonly needs: readonly (keyof z.infer<typeof schema>)[];
}[] = [
  {
    key: "SMS_FALLBACK_PROVIDER",
    value: "sslwireless",
    needs: ["SMS_FALLBACK_API_URL", "SMS_FALLBACK_API_TOKEN", "SMS_FALLBACK_SENDER_ID"],
  },
  {
    key: "SMS_FALLBACK_PROVIDER",
    value: "bulksmsbd",
    needs: ["SMS_FALLBACK_API_URL", "SMS_FALLBACK_API_TOKEN", "SMS_FALLBACK_SENDER_ID"],
  },
  { key: "EMAIL_PROVIDER", value: "smtp", needs: ["SMTP_URL", "EMAIL_FROM"] },
  {
    key: "PUSH_PROVIDER",
    value: "fcm",
    needs: ["FCM_PROJECT_ID", "FCM_CLIENT_EMAIL", "FCM_PRIVATE_KEY"],
  },
  {
    key: "WHATSAPP_PROVIDER",
    value: "cloud",
    needs: [
      "WHATSAPP_PHONE_NUMBER_ID",
      "WHATSAPP_TOKEN",
      "WHATSAPP_APP_SECRET",
      "WHATSAPP_VERIFY_TOKEN",
    ],
  },
  {
    key: "VOICE_PROVIDER",
    value: "http",
    needs: ["VOICE_API_URL", "VOICE_API_TOKEN", "VOICE_WEBHOOK_SECRET"],
  },
  ...(["sandbox", "live"] as const).flatMap((value) => [
    {
      key: "BKASH_MODE" as const,
      value,
      needs: ["BKASH_APP_KEY", "BKASH_APP_SECRET", "BKASH_USERNAME", "BKASH_PASSWORD"] as const,
    },
    {
      key: "NAGAD_MODE" as const,
      value,
      needs: [
        "NAGAD_MERCHANT_ID",
        "NAGAD_MERCHANT_NUMBER",
        "NAGAD_MERCHANT_PRIVATE_KEY",
        "NAGAD_PG_PUBLIC_KEY",
      ] as const,
    },
    {
      key: "SSLCOMMERZ_MODE" as const,
      value,
      needs: ["SSLCOMMERZ_STORE_ID", "SSLCOMMERZ_STORE_PASSWORD"] as const,
    },
    {
      key: "STEADFAST_MODE" as const,
      value,
      needs: ["STEADFAST_API_KEY", "STEADFAST_SECRET_KEY"] as const,
    },
    {
      key: "PATHAO_MODE" as const,
      value,
      needs: [
        "PATHAO_CLIENT_ID",
        "PATHAO_CLIENT_SECRET",
        "PATHAO_USERNAME",
        "PATHAO_PASSWORD",
        "PATHAO_STORE_ID",
      ] as const,
    },
    { key: "REDX_MODE" as const, value, needs: ["REDX_API_TOKEN"] as const },
    {
      key: "PAPERFLY_MODE" as const,
      value,
      needs: [
        "PAPERFLY_USERNAME",
        "PAPERFLY_PASSWORD",
        "PAPERFLY_KEY",
        "PAPERFLY_MERCHANT_CODE",
      ] as const,
    },
    {
      key: "ECOURIER_MODE" as const,
      value,
      needs: [
        "ECOURIER_USER_ID",
        "ECOURIER_API_KEY",
        "ECOURIER_API_SECRET",
        "ECOURIER_PACKAGE_CODE",
      ] as const,
    },
  ]),
  { key: "MAPS_MODE", value: "google", needs: ["GOOGLE_MAPS_API_KEY"] },
  { key: "MAPS_MODE", value: "barikoi", needs: ["BARIKOI_API_KEY"] },
  { key: "GEOCODER_MODE", value: "barikoi", needs: ["BARIKOI_API_KEY"] },
  { key: "AI_PROVIDER", value: "anthropic", needs: ["ANTHROPIC_API_KEY"] },
];

/** The environment schema with its cross-field rules (exported for its tests). */
export const envSchema = schema.superRefine((value, ctx) => {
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
  for (const rule of REQUIRED_FOR) {
    if (value[rule.key] !== rule.value) continue;
    for (const key of rule.needs) {
      if (!value[key]) {
        ctx.addIssue({ code: "custom", path: [key], message: `required for ${rule.value}` });
      }
    }
  }
  if (value.NODE_ENV === "production") {
    for (const key of [
      "EMAIL_PROVIDER",
      "PUSH_PROVIDER",
      "WHATSAPP_PROVIDER",
      "VOICE_PROVIDER",
    ] as const) {
      if (value[key] === "log") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "use a real provider or none in production",
        });
      }
    }
  }
  if (value.NODE_ENV === "production") {
    for (const key of [
      "BKASH_MODE",
      "NAGAD_MODE",
      "SSLCOMMERZ_MODE",
      "STEADFAST_MODE",
      "PATHAO_MODE",
      "REDX_MODE",
      "PAPERFLY_MODE",
      "ECOURIER_MODE",
      "MAPS_MODE",
      "GEOCODER_MODE",
    ] as const) {
      if (value[key] === "fake") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "the fake adapter never reaches the real service: use a real mode or none",
        });
      }
    }
  }
  if (
    value.RATE_LIMIT_STORE === "memory" &&
    (value.API_WORKERS > 1 || value.NODE_ENV === "production")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["RATE_LIMIT_STORE"],
      message:
        "in-memory counters are per process: use postgres in production or with several workers",
    });
  }
  if (value.NODE_ENV === "production" && value.OTP_IP_HOURLY_LIMIT !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["OTP_IP_HOURLY_LIMIT"],
      message: "the test-run sign-in budget is refused in production: unset it",
    });
  }
  if (value.STORAGE_DRIVER === "s3") {
    for (const key of ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const) {
      if (!value[key]) ctx.addIssue({ code: "custom", path: [key], message: "required for s3" });
    }
  }
  if (value.NODE_ENV === "production" && value.STORAGE_DRIVER === "local") {
    ctx.addIssue({
      code: "custom",
      path: ["STORAGE_DRIVER"],
      message: "production keeps files in an S3-compatible bucket (s3), not on one server's disk",
    });
  }
  if (value.NODE_ENV === "production" && value.SMS_PROVIDER === "log") {
    ctx.addIssue({
      code: "custom",
      path: ["SMS_PROVIDER"],
      message: "production must send SMS through a gateway, not the log provider",
    });
  }
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast: a misconfigured server must not start.
  console.error("Invalid environment configuration:\n" + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
