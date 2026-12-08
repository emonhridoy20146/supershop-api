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
  /**
   * ONL-23 (D-206): `later` asks the gateway only to hold the amount (pre-authorisation); it is
   * taken by `authorizations.capture`. Only where the gateway has `authorizations`.
   */
  readonly capture?: "now" | "later";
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
  /** ONL-23: the amount is held on the customer's account (a `capture: "later"` checkout). */
  | {
      readonly status: "authorized";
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

/**
 * CRD-20 (D-202): a standing agreement that lets the shop charge the customer's wallet without
 * them at the checkout (bKash tokenized agreement; the merchant needs bKash's direct-charge
 * permission for the charge to complete without the customer).
 */
export interface AgreementRequest {
  /** Our reference for the set-up (the agreement row's). */
  readonly reference: string;
  readonly returnUrl: string;
  /** The customer's phone or our customer code, shown to bKash as the payer reference. */
  readonly payerReference: string;
}

export type AgreementCheck =
  | {
      readonly status: "active";
      readonly agreementId: string;
      /** The paying wallet number as the gateway gives it (masked before it is stored). */
      readonly payer: string | null;
      readonly raw: Record<string, unknown>;
    }
  | { readonly status: "pending"; readonly raw: Record<string, unknown> }
  | { readonly status: "failed"; readonly reason: string; readonly raw: Record<string, unknown> };

export interface AgreementChargeRequest {
  readonly agreementId: string;
  /** The repayment attempt's reference (merchant invoice number). */
  readonly reference: string;
  readonly amountPaisa: number;
  readonly returnUrl: string;
  readonly payerReference: string;
}

export interface AgreementProvider {
  createAgreement(request: AgreementRequest): Promise<CheckoutResult>;
  /** After the customer comes back from confirming it: execute and confirm with the gateway. */
  completeAgreement(input: CompleteInput): Promise<AgreementCheck>;
  /** Charges the wallet; answers with the gateway's own status of the payment. */
  charge(
    request: AgreementChargeRequest,
  ): Promise<{ readonly providerPaymentId: string | null; readonly check: PaymentCheck }>;
  cancelAgreement(agreementId: string): Promise<void>;
}

/** ONL-23 (D-206): a held payment, to take or release. */
export interface HeldPayment {
  readonly reference: string;
  readonly providerPaymentId: string | null;
  readonly transactionId: string;
  readonly authorizedPaisa: number;
}

/** ONL-23 (D-206): pre-authorisation — hold at checkout, take what is due later. */
export interface AuthorizationProvider {
  /** False: the gateway takes only the whole hold (the difference is refunded afterwards). */
  readonly partialCapture: boolean;
  /** Takes `amountPaisa` (the whole hold when partial capture is not offered). */
  capture(held: HeldPayment, amountPaisa: number): Promise<PaymentCheck>;
  /** Releases a hold that will not be taken. */
  release(held: HeldPayment): Promise<void>;
}

export interface GatewayProvider {
  readonly name: PaymentGateway;
  readonly mode: "fake" | "sandbox" | "live";
  /** CRD-20: present where the gateway takes standing agreements (bKash). */
  readonly agreements?: AgreementProvider;
  /** ONL-23: present where the gateway can hold an amount and take it later (bKash). */
  readonly authorizations?: AuthorizationProvider;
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
