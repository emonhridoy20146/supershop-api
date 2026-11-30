/**
 * NTF-01: the SMS gateway behind one interface. `log` records the message without sending it —
 * for development and tests (production refuses it, `config/env.ts`). `sslwireless` sends
 * through SSL Wireless SMS Plus, API v3 (`POST {SMS_API_URL}` with the token, sender id, number
 * in 880 form, text and our message id). The token never appears in logs or errors.
 */
import { maskPhone } from "@supershop/shared";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";

export interface SmsSendRequest {
  readonly messageId: string;
  /** National form, `01712345678`. */
  readonly to: string;
  readonly text: string;
  readonly template: string;
}

export type SmsSendResult =
  | { readonly ok: true; readonly providerRef: string | null }
  | { readonly ok: false; readonly error: string };

export interface SmsProvider {
  readonly name: string;
  send(request: SmsSendRequest): Promise<SmsSendResult>;
}

/** Messages the log provider took, newest last; kept only outside production (tests read them). */
const outbox: SmsSendRequest[] = [];
const OUTBOX_LIMIT = 200;

/** Development and tests: what the log provider would have sent. */
export function devOutbox(): readonly SmsSendRequest[] {
  return outbox;
}

const logProvider: SmsProvider = {
  name: "log",
  send(request) {
    if (env.NODE_ENV !== "production") {
      outbox.push(request);
      if (outbox.length > OUTBOX_LIMIT) outbox.shift();
    }
    if (env.NODE_ENV === "development") {
      // Development only: the text goes to the developer's console (never to the structured
      // log), so sign-in codes can be read without a gateway.
      process.stdout.write(`\n[dev SMS to ${request.to}] ${request.text}\n`);
    }
    logger.debug(
      { to: maskPhone(request.to), template: request.template },
      "sms recorded (log provider)",
    );
    return Promise.resolve({ ok: true, providerRef: null });
  },
};

const TIMEOUT_MS = 10_000;

interface SslWirelessResponse {
  readonly status?: string;
  readonly status_code?: number;
  readonly error_message?: string;
  readonly smsinfo?: readonly { readonly sms_status?: string; readonly reference_id?: string }[];
}

export function sslWirelessProvider(config: {
  readonly url: string;
  readonly token: string;
  readonly senderId: string;
}): SmsProvider {
  return {
    name: "sslwireless",
    async send(request) {
      try {
        const response = await fetch(config.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            api_token: config.token,
            sid: config.senderId,
            msisdn: `88${request.to}`,
            sms: request.text,
            csms_id: request.messageId.replace(/-/g, "").slice(0, 20),
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = (await response.json().catch(() => ({}))) as SslWirelessResponse;
        const info = body.smsinfo?.[0];
        if (response.ok && body.status === "SUCCESS" && info?.sms_status === "SUCCESS") {
          return { ok: true, providerRef: info.reference_id ?? null };
        }
        return {
          ok: false,
          error:
            `gateway refused (${body.status_code ?? response.status}): ${body.error_message ?? info?.sms_status ?? "unknown"}`.slice(
              0,
              300,
            ),
        };
      } catch (error) {
        const reason = error instanceof Error ? error.name : "error";
        return { ok: false, error: `gateway unreachable (${reason})` };
      }
    },
  };
}

let override: SmsProvider | null = null;

/** Tests: replace the gateway (null restores the configured one). */
export function setSmsProviderForTests(provider: SmsProvider | null): void {
  override = provider;
}

export function smsProvider(): SmsProvider {
  if (override) return override;
  if (
    env.SMS_PROVIDER === "sslwireless" &&
    env.SMS_API_URL &&
    env.SMS_API_TOKEN &&
    env.SMS_SENDER_ID
  ) {
    return sslWirelessProvider({
      url: env.SMS_API_URL,
      token: env.SMS_API_TOKEN,
      senderId: env.SMS_SENDER_ID,
    });
  }
  return logProvider;
}
