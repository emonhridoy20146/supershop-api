/**
 * SSLCOMMERZ (INT-01, D-170): cards, internet banking and wallets through one hosted page. A
 * session (v4 API) gives the page; the customer's return and the IPN both carry a `val_id`, which
 * only counts once the validation API answers VALID / VALIDATED for our tran id and amount.
 * Refunds are initiated by the refund API and finish later (asked again by refund id).
 */
import { formatTakaPlain, paisa, parseTaka, type Paisa } from "@supershop/shared";
import {
  GatewayUnavailableError,
  readJson,
  redact,
  text,
  type GatewayProvider,
  type PaymentCheck,
  type RefundResult,
} from "./types";

export interface SslcommerzConfig {
  readonly mode: "sandbox" | "live";
  readonly storeId: string;
  readonly storePassword: string;
}

const BASE_URLS = {
  sandbox: "https://sandbox.sslcommerz.com",
  live: "https://securepay.sslcommerz.com",
} as const;

/** SSLCOMMERZ's limits on the customer and product fields. */
const NAME_MAX = 50;
const PRODUCT_MAX = 100;
const REMARKS_MAX = 100;

function amountOf(value: unknown): Paisa | null {
  try {
    return parseTaka(text(value));
  } catch {
    return null;
  }
}

export function sslcommerzGateway(config: SslcommerzConfig): GatewayProvider {
  const base = BASE_URLS[config.mode];
  const credentials = { store_id: config.storeId, store_passwd: config.storePassword };

  const get = (path: string, params: Record<string, string>) =>
    readJson("SSLCOMMERZ", `${base}${path}?${new URLSearchParams(params).toString()}`, {
      method: "GET",
      headers: { accept: "application/json" },
    });

  function refundAnswer(answer: Record<string, unknown>, known: string | null): RefundResult {
    const status = text(answer.status).toLowerCase();
    const ref = text(answer.refund_ref_id) || known;
    if (text(answer.APIConnect) !== "DONE") {
      return {
        status: "failed",
        error: text(answer.errorReason) || "SSLCOMMERZ refused the refund",
      };
    }
    if (status === "refunded") return { status: "succeeded", providerRef: ref };
    if (status === "success" || status === "processing") {
      return { status: "processing", providerRef: ref };
    }
    return { status: "failed", error: text(answer.errorReason) || `SSLCOMMERZ: ${status}` };
  }

  return {
    name: "sslcommerz",
    mode: config.mode,
    async createCheckout(request) {
      const form = new URLSearchParams({
        ...credentials,
        total_amount: formatTakaPlain(paisa(request.amountPaisa)),
        currency: "BDT",
        tran_id: request.reference,
        success_url: request.returnUrl,
        fail_url: request.returnUrl,
        cancel_url: request.returnUrl,
        ipn_url: request.notifyUrl,
        cus_name: request.customer.name.slice(0, NAME_MAX) || "Customer",
        cus_email: "customer@example.invalid",
        cus_phone: request.customer.phone || "01700000000",
        cus_add1: "Bangladesh",
        cus_city: "Dhaka",
        cus_country: "Bangladesh",
        shipping_method: "NO",
        product_name: request.description.slice(0, PRODUCT_MAX),
        product_category: "Groceries",
        product_profile: "general",
      });
      const answer = await readJson("SSLCOMMERZ", `${base}/gwprocess/v4/api.php`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
      });
      const url = text(answer.GatewayPageURL);
      if (text(answer.status) !== "SUCCESS" || url === "") {
        throw new GatewayUnavailableError(
          "SSLCOMMERZ",
          `refused the session (${text(answer.failedreason) || "no reason"})`,
        );
      }
      return { providerPaymentId: text(answer.sessionkey), redirectUrl: url };
    },
    async complete(input): Promise<PaymentCheck> {
      const valId = input.params.val_id ?? "";
      if (valId === "") {
        // Failed or cancelled at the gateway: no validation id is given.
        const status = (input.params.status ?? "").toUpperCase();
        return status === "" || status === "PENDING"
          ? { status: "pending", raw: {} }
          : { status: "failed", reason: `SSLCOMMERZ: ${status.toLowerCase()}`, raw: {} };
      }
      const answer = await get("/validator/api/validationserverAPI.php", {
        val_id: valId,
        ...credentials,
        format: "json",
      });
      const raw = redact(answer);
      const status = text(answer.status);
      const amount = amountOf(answer.amount);
      const bankTran = text(answer.bank_tran_id);
      if ((status === "VALID" || status === "VALIDATED") && amount !== null && bankTran !== "") {
        if (text(answer.tran_id) !== input.reference || text(answer.currency_type) !== "BDT") {
          return { status: "failed", reason: "SSLCOMMERZ validated a different payment", raw };
        }
        return { status: "paid", transactionId: bankTran, amountPaisa: amount, raw };
      }
      return { status: "failed", reason: `SSLCOMMERZ: ${status.toLowerCase() || "invalid"}`, raw };
    },
    async refund(input): Promise<RefundResult> {
      const answer = await get("/validator/api/merchantTransIDvalidationAPI.php", {
        bank_tran_id: input.transactionId,
        refund_trans_id: input.refundId,
        refund_amount: formatTakaPlain(paisa(input.amountPaisa)),
        refund_remarks: input.reason.slice(0, REMARKS_MAX),
        refe_id: input.refundId,
        ...credentials,
        format: "json",
      });
      return refundAnswer(answer, null);
    },
    async refundStatus(input): Promise<RefundResult> {
      if (!input.providerRef) return { status: "processing", providerRef: null };
      const answer = await get("/validator/api/merchantTransIDvalidationAPI.php", {
        refund_ref_id: input.providerRef,
        ...credentials,
        format: "json",
      });
      return refundAnswer(answer, input.providerRef);
    },
  };
}
