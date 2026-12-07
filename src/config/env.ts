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
   * INT-01 (D-170): where gateways send the customer back and post their notifications: this
   * API's address as the internet sees it.
   */
  PUBLIC_API_URL: z.url().default("http://localhost:4000"),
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
});

const REQUIRED_FOR: readonly {
  readonly key:
    | "SMS_FALLBACK_PROVIDER"
    | "EMAIL_PROVIDER"
    | "PUSH_PROVIDER"
    | "WHATSAPP_PROVIDER"
    | "BKASH_MODE"
    | "NAGAD_MODE"
    | "SSLCOMMERZ_MODE";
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
  ...(["sandbox", "live"] as const).flatMap((value) => [
    {
      key: "BKASH_MODE" as const,
      value,
      needs: [
        "BKASH_APP_KEY",
        "BKASH_APP_SECRET",
        "BKASH_USERNAME",
        "BKASH_PASSWORD",
      ] as const,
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
  ]),
];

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
  for (const rule of REQUIRED_FOR) {
    if (value[rule.key] !== rule.value) continue;
    for (const key of rule.needs) {
      if (!value[key]) {
        ctx.addIssue({ code: "custom", path: [key], message: `required for ${rule.value}` });
      }
    }
  }
  if (value.NODE_ENV === "production") {
    for (const key of ["EMAIL_PROVIDER", "PUSH_PROVIDER", "WHATSAPP_PROVIDER"] as const) {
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
    for (const key of ["BKASH_MODE", "NAGAD_MODE", "SSLCOMMERZ_MODE"] as const) {
      if (value[key] === "fake") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "the fake gateway never takes money: use sandbox, live or none",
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
