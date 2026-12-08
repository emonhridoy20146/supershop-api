/**
 * bKash tokenized checkout (INT-01, D-170): grant a token (cached until shortly before it
 * expires), create the payment, send the customer to bKash, then execute it when they come back
 * and confirm with "payment status". Refunds go through the refund API with our refund id as SKU,
 * so a retried refund is recognised.
 */
import { formatTakaPlain, paisa, parseTaka, type Paisa } from "@supershop/shared";
import {
  GatewayUnavailableError,
  postJson,
  redact,
  text,
  type AgreementCheck,
  type AgreementProvider,
  type AuthorizationProvider,
  type GatewayProvider,
  type PaymentCheck,
  type RefundResult,
} from "./types";

export interface BkashConfig {
  readonly mode: "sandbox" | "live";
  readonly appKey: string;
  readonly appSecret: string;
  readonly username: string;
  readonly password: string;
}

const BASE_URLS = {
  sandbox: "https://tokenized.sandbox.bka.sh/v1.2.0-beta/tokenized/checkout",
  live: "https://tokenized.pay.bka.sh/v1.2.0-beta/tokenized/checkout",
} as const;

/** bKash's "successful" status code. */
const OK = "0000";
/** Renew the grant token this long before bKash says it expires. */
const TOKEN_MARGIN_MS = 300_000;
const MS_PER_SECOND = 1000;
/** When bKash does not say how long the token lasts (it grants an hour). */
const DEFAULT_TOKEN_SECONDS = 3600;
/** bKash's limit on the refund reason. */
const REASON_MAX = 255;
/** bKash answers this while the customer has not finished. */
const NOT_DONE = new Set(["Initiated", "Inprogress", "Pending"]);

function amountOf(value: unknown): Paisa | null {
  const raw = text(value);
  if (raw === "") return null;
  try {
    return parseTaka(raw);
  } catch {
    return null;
  }
}

export function bkashGateway(config: BkashConfig): GatewayProvider {
  const base = BASE_URLS[config.mode];
  let token: { value: string; until: number } | null = null;

  async function idToken(): Promise<string> {
    if (token && token.until > Date.now()) return token.value;
    const answer = await postJson(
      "bKash",
      `${base}/token/grant`,
      { app_key: config.appKey, app_secret: config.appSecret },
      { username: config.username, password: config.password },
    );
    const value = text(answer.id_token);
    if (value === "")
      throw new GatewayUnavailableError("bKash", "refused the merchant credentials");
    const seconds = Number(answer.expires_in) || DEFAULT_TOKEN_SECONDS;
    token = { value, until: Date.now() + seconds * MS_PER_SECOND - TOKEN_MARGIN_MS };
    return value;
  }

  async function call(path: string, body: Record<string, unknown>) {
    return postJson("bKash", `${base}${path}`, body, {
      authorization: await idToken(),
      "x-app-key": config.appKey,
    });
  }

  function check(answer: Record<string, unknown>, reference: string): PaymentCheck {
    const raw = redact(answer);
    const status = text(answer.transactionStatus);
    const trxId = text(answer.trxID);
    const amount = amountOf(answer.amount);
    if (status === "Completed" && trxId !== "" && amount !== null) {
      if (text(answer.merchantInvoiceNumber) !== reference) {
        return { status: "failed", reason: "bKash paid a different invoice", raw };
      }
      return { status: "paid", transactionId: trxId, amountPaisa: amount, raw };
    }
    // ONL-23: an "authorization" checkout executed — held, not yet taken.
    if (status === "Authorized" && trxId !== "" && amount !== null) {
      if (text(answer.merchantInvoiceNumber) !== reference) {
        return { status: "failed", reason: "bKash held a different invoice", raw };
      }
      return { status: "authorized", transactionId: trxId, amountPaisa: amount, raw };
    }
    if (NOT_DONE.has(status)) return { status: "pending", raw };
    return {
      status: "failed",
      reason:
        text(answer.statusMessage) || text(answer.errorMessage) || "bKash did not complete it",
      raw,
    };
  }

  /**
   * CRD-20 (D-202): tokenized agreements. Set-up: create (mode 0000), the customer confirms at
   * bKash, execute gives the agreement id. Charge: create with the agreement (mode 0001) and
   * execute at once — completing without the customer needs bKash's direct-charge permission;
   * otherwise bKash's status answer says it is not done and the charge counts as failed.
   */
  const agreements: AgreementProvider = {
    async createAgreement(request) {
      const answer = await call("/create", {
        mode: "0000",
        payerReference: request.payerReference,
        callbackURL: request.returnUrl,
      });
      const paymentId = text(answer.paymentID);
      const url = text(answer.bkashURL);
      if (text(answer.statusCode) !== OK || paymentId === "" || url === "") {
        throw new GatewayUnavailableError(
          "bKash",
          `refused the agreement (${text(answer.statusCode) || "no code"})`,
        );
      }
      return { providerPaymentId: paymentId, redirectUrl: url };
    },
    async completeAgreement(input): Promise<AgreementCheck> {
      const paymentId = input.providerPaymentId ?? input.params.paymentID ?? "";
      if (paymentId === "") return { status: "failed", reason: "No bKash agreement", raw: {} };
      if (input.params.status && input.params.status !== "success") {
        return {
          status: "failed",
          reason: input.params.status === "cancel" ? "Cancelled at bKash" : "Failed at bKash",
          raw: {},
        };
      }
      const executed = await call("/execute", { paymentID: paymentId });
      const raw = redact(executed);
      const agreementId = text(executed.agreementID);
      if (text(executed.agreementStatus) === "Completed" && agreementId !== "") {
        return {
          status: "active",
          agreementId,
          payer: text(executed.customerMsisdn) || null,
          raw,
        };
      }
      if (NOT_DONE.has(text(executed.agreementStatus))) return { status: "pending", raw };
      return {
        status: "failed",
        reason:
          text(executed.statusMessage) ||
          text(executed.errorMessage) ||
          "bKash did not confirm the agreement",
        raw,
      };
    },
    async charge(request) {
      const created = await call("/create", {
        mode: "0001",
        payerReference: request.payerReference,
        callbackURL: request.returnUrl,
        agreementID: request.agreementId,
        amount: formatTakaPlain(paisa(request.amountPaisa)),
        currency: "BDT",
        intent: "sale",
        merchantInvoiceNumber: request.reference,
      });
      const paymentId = text(created.paymentID);
      if (text(created.statusCode) !== OK || paymentId === "") {
        return {
          providerPaymentId: null,
          check: {
            status: "failed",
            reason:
              text(created.statusMessage) ||
              text(created.errorMessage) ||
              "bKash refused the charge",
            raw: redact(created),
          },
        };
      }
      const executed = check(await call("/execute", { paymentID: paymentId }), request.reference);
      if (executed.status === "paid") return { providerPaymentId: paymentId, check: executed };
      const status = check(
        await call("/payment/status", { paymentID: paymentId }),
        request.reference,
      );
      // Not completed straight away: without the customer it will not be.
      return {
        providerPaymentId: paymentId,
        check:
          status.status === "pending"
            ? { status: "failed", reason: "bKash did not complete the charge", raw: status.raw }
            : status,
      };
    },
    async cancelAgreement(agreementId) {
      const answer = await call("/agreement/cancel", { agreementID: agreementId });
      if (text(answer.statusCode) !== OK && text(answer.agreementStatus) !== "Cancelled") {
        throw new GatewayUnavailableError(
          "bKash",
          `did not cancel the agreement (${text(answer.statusCode) || "no code"})`,
        );
      }
    },
  };

  /**
   * ONL-23 (D-206): a checkout with intent "authorization" holds the amount; "confirm/capture"
   * takes the whole hold (bKash has no partial capture: the difference is refunded afterwards)
   * and "confirm/void" releases it.
   */
  const authorizations: AuthorizationProvider = {
    partialCapture: false,
    async capture(held) {
      const paymentId = held.providerPaymentId ?? "";
      const answer = await call("/payment/confirm/capture", { paymentID: paymentId });
      const result = check(answer, held.reference);
      if (result.status !== "failed") return result;
      return check(await call("/payment/status", { paymentID: paymentId }), held.reference);
    },
    async release(held) {
      const answer = await call("/payment/confirm/void", {
        paymentID: held.providerPaymentId ?? "",
      });
      const status = text(answer.transactionStatus);
      if (status !== "Cancelled" && status !== "Voided" && text(answer.statusCode) !== OK) {
        throw new GatewayUnavailableError(
          "bKash",
          `did not release the hold (${text(answer.statusCode) || "no code"})`,
        );
      }
    },
  };

  return {
    name: "bkash",
    mode: config.mode,
    agreements,
    authorizations,
    async createCheckout(request) {
      const answer = await call("/create", {
        mode: "0011",
        payerReference: request.customer.phone || request.reference,
        callbackURL: request.returnUrl,
        amount: formatTakaPlain(paisa(request.amountPaisa)),
        currency: "BDT",
        intent: request.capture === "later" ? "authorization" : "sale",
        merchantInvoiceNumber: request.reference,
      });
      const paymentId = text(answer.paymentID);
      const url = text(answer.bkashURL);
      if (text(answer.statusCode) !== OK || paymentId === "" || url === "") {
        throw new GatewayUnavailableError(
          "bKash",
          `refused the payment (${text(answer.statusCode) || "no code"})`,
        );
      }
      return { providerPaymentId: paymentId, redirectUrl: url };
    },
    async complete(input) {
      const paymentId = input.providerPaymentId ?? input.params.paymentID ?? "";
      if (paymentId === "") return { status: "failed", reason: "No bKash payment", raw: {} };
      // The customer's own answer only decides whether to execute; bKash's answer decides paid.
      if (input.params.status && input.params.status !== "success") {
        const queried = await call("/payment/status", { paymentID: paymentId });
        const result = check(queried, input.reference);
        if (result.status === "paid" || result.status === "authorized") return result;
        return {
          status: "failed",
          reason: input.params.status === "cancel" ? "Cancelled at bKash" : "Failed at bKash",
          raw: result.raw,
        };
      }
      const executed = await call("/execute", { paymentID: paymentId });
      const result = check(executed, input.reference);
      if (result.status !== "failed") return result;
      // Already executed (a second callback), or bKash timed out: its status is the truth.
      return check(await call("/payment/status", { paymentID: paymentId }), input.reference);
    },
    async refund(input): Promise<RefundResult> {
      const answer = await call("/payment/refund", {
        paymentID: input.providerPaymentId ?? "",
        trxID: input.transactionId,
        amount: formatTakaPlain(paisa(input.amountPaisa)),
        sku: input.refundId,
        reason: input.reason.slice(0, REASON_MAX),
      });
      if (text(answer.transactionStatus) === "Completed") {
        return { status: "succeeded", providerRef: text(answer.refundTrxID) || null };
      }
      return {
        status: "failed",
        error:
          text(answer.statusMessage) || text(answer.errorMessage) || "bKash refused the refund",
      };
    },
    async refundStatus(input): Promise<RefundResult> {
      const answer = await call("/payment/refund", {
        paymentID: input.providerPaymentId ?? "",
        trxID: input.transactionId,
      });
      if (text(answer.transactionStatus) === "Completed") {
        return { status: "succeeded", providerRef: text(answer.refundTrxID) || input.providerRef };
      }
      return { status: "processing", providerRef: input.providerRef };
    },
  };
}
