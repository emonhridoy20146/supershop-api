/**
 * INT-01 (task 7.8, D-170): one small interface per online payment gateway (docs/02 §4 adapter
 * pattern). The services never see a gateway's protocol, and the gateways never see our tables.
 * Keys, tokens and card data never reach logs, errors or the stored `raw` answers.
 */
import type { PaymentGateway } from "@supershop/shared";

export interface CheckoutRequest {
  /** Our unique reference for the attempt (sent as the merchant invoice / order / tran id). */
  readonly reference: string;
  readonly amountPaisa: number;
  /** Where the gateway sends the customer back (and posts, for SSLCOMMERZ). */
  readonly returnUrl: string;
  /** SSLCOMMERZ's server-to-server notification. */
  readonly notifyUrl: string;
  readonly customer: { readonly name: string; readonly phone: string };
  readonly description: string;
}

export interface CheckoutResult {
  /** The gateway's id of this checkout (bKash paymentID, Nagad payment reference, SSL session). */
  readonly providerPaymentId: string;
  /** Where the customer is sent to pay. */
  readonly redirectUrl: string;
}

/** What the gateway says about a payment, after we asked it ourselves (never from the browser). */
export type PaymentCheck =
  | {
      readonly status: "paid";
      readonly transactionId: string;
      readonly amountPaisa: number;
      readonly raw: Record<string, unknown>;
    }
  | { readonly status: "pending"; readonly raw: Record<string, unknown> }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly raw: Record<string, unknown>;
    };

export interface CompleteInput {
  readonly reference: string;
  readonly providerPaymentId: string | null;
  /** The query or form fields the gateway sent the customer (or its notification) back with. */
  readonly params: Readonly<Record<string, string>>;
}

export interface RefundInput {
  /** Our refund id (sent where the gateway takes one, so a retry is not paid twice). */
  readonly refundId: string;
  readonly providerPaymentId: string | null;
  readonly transactionId: string;
  readonly amountPaisa: number;
  /** The payment's full amount (Nagad asks for it). */
  readonly originalAmountPaisa: number;
  readonly paidAt: Date;
  readonly reason: string;
}

export type RefundResult =
  | { readonly status: "succeeded"; readonly providerRef: string | null }
  /** Accepted; the money moves later (SSLCOMMERZ) — asked again by `refundStatus`. */
  | { readonly status: "processing"; readonly providerRef: string | null }
  | { readonly status: "failed"; readonly error: string };

export interface GatewayProvider {
  readonly name: PaymentGateway;
  readonly mode: "fake" | "sandbox" | "live";
  createCheckout(request: CheckoutRequest): Promise<CheckoutResult>;
  /**
   * After the customer comes back, or a notification arrives: finish the payment where the
   * gateway needs it (bKash execute) and confirm it with the gateway (query / verify / validate).
   * Idempotent: asking again about a paid payment answers paid.
   */
  complete(input: CompleteInput): Promise<PaymentCheck>;
  refund(input: RefundInput): Promise<RefundResult>;
  /** For a refund that answered `processing`. */
  refundStatus(input: RefundInput & { readonly providerRef: string | null }): Promise<RefundResult>;
}

/** A gateway that could not be reached or answered nonsense: retried, never treated as paid. */
export class GatewayUnavailableError extends Error {
  constructor(gateway: string, what: string) {
    super(`${gateway} ${what}`);
    this.name = "GatewayUnavailableError";
  }
}

export const GATEWAY_TIMEOUT_MS = 15_000;

/**
 * Field names never stored from a gateway's answer. Matches "id_token", "store_passwd",
 * "sensitiveData", "card_no"; leaves "trxID", "amount".
 * https://regex101.com/?regex=token%7Csecret%7Cpassword%7Cpasswd%7Ckey%7Csignature%7Csensitive%7Ccard_no%7Ccardno%7Cpan&flags=i&testString=id_token%0AtrxID
 */
const SECRET_FIELD = /token|secret|password|passwd|key|signature|sensitive|card_no|cardno|pan/i;
const STORED_TEXT_MAX = 200;

function storable(field: unknown): string | number | boolean | undefined {
  if (typeof field === "string") return field.slice(0, STORED_TEXT_MAX);
  if (typeof field === "number" || typeof field === "boolean") return field;
  return undefined;
}

/** Removes anything secret-looking before an answer is stored. */
export function redact(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) => {
      const kept = SECRET_FIELD.test(key) ? undefined : storable(field);
      return kept === undefined ? [] : [[key, kept] as const];
    }),
  );
}

/** POSTs JSON and reads JSON, with a timeout; network failures become `GatewayUnavailableError`. */
export async function postJson(
  gateway: string,
  url: string,
  body: unknown,
  headers: Readonly<Record<string, string>>,
): Promise<Record<string, unknown>> {
  return readJson(gateway, url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export async function readJson(
  gateway: string,
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS) });
  } catch (error) {
    const reason = error instanceof Error ? error.name : "error";
    throw new GatewayUnavailableError(gateway, `unreachable (${reason})`);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new GatewayUnavailableError(gateway, `answered ${String(response.status)} without JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GatewayUnavailableError(gateway, `answered ${String(response.status)} oddly`);
  }
  return parsed as Record<string, unknown>;
}

export function text(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" ? String(value) : "";
}
