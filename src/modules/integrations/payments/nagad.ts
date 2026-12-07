/**
 * Nagad online payment (INT-01, D-170), API v-0.2.0: every request's sensitive part is encrypted
 * with Nagad's public key and signed (SHA256withRSA) with the merchant's private key; Nagad's
 * answers are decrypted with the merchant's private key. Initialize → complete gives the page the
 * customer pays on; after they come back, "verify payment" decides. Refunds are "purchase cancel".
 */
import { constants, createSign, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";
import { formatTakaPlain, paisa, parseTaka, type Paisa } from "@supershop/shared";
import {
  GatewayUnavailableError,
  postJson,
  readJson,
  redact,
  text,
  type GatewayProvider,
  type PaymentCheck,
  type RefundResult,
} from "./types";

export interface NagadConfig {
  readonly mode: "sandbox" | "live";
  readonly merchantId: string;
  readonly merchantNumber: string;
  readonly merchantPrivateKey: string;
  readonly pgPublicKey: string;
}

const BASE_URLS = {
  sandbox: "http://sandbox.mynagad.com:10080/remote-payment-gateway-1.0/api/dfs",
  live: "https://api.mynagad.com/api/dfs",
} as const;

const API_HEADERS = {
  "x-km-api-version": "v-0.2.0",
  "x-km-client-type": "PC_WEB",
  "x-km-ip-v4": "127.0.0.1",
} as const;

/** Bangladesh Standard Time, UTC+6 all year. */
const DHAKA_OFFSET_MS = 21_600_000;
const CHALLENGE_BYTES = 20;
/** "2026-12-07T10:15:30.000Z" → "20261207161530" (Dhaka time). */
const DATE_TIME_LENGTH = 14;
const DATE_LENGTH = 8;
/** Nagad's limits on the description and the refund message. */
const DESCRIPTION_MAX = 20;
const MESSAGE_MAX = 40;
/**
 * Whitespace runs. Matches " " and "\n"; leaves "MIIB".
 * https://regex101.com/?regex=%5Cs%2B&testString=MII%20B%0AC
 */
const WHITESPACE = /\s+/g;
/**
 * A PEM line of up to 64 characters. Matches "MIIBIjAN…" in 64-character pieces.
 * https://regex101.com/?regex=.%7B1%2C64%7D&testString=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA
 */
const PEM_LINE = /.{1,64}/g;
/**
 * Anything but a digit. Matches "-", "T", ":"; leaves "2026".
 * https://regex101.com/?regex=%5CD&testString=2026-12-07T10%3A15%3A30.000Z
 */
const NON_DIGIT = /\D/g;

/** Keys arrive as PEM, or as the bare base64 body Nagad's portal shows. */
export function pem(key: string, kind: "PUBLIC KEY" | "PRIVATE KEY"): string {
  const value = key.replaceAll("\\n", "\n").trim();
  if (value.startsWith("-----BEGIN")) return value;
  const body = value.replace(WHITESPACE, "").match(PEM_LINE)?.join("\n") ?? "";
  return `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----`;
}

export function dhakaDateTime(at: Date): string {
  return new Date(at.getTime() + DHAKA_OFFSET_MS)
    .toISOString()
    .replace(NON_DIGIT, "")
    .slice(0, DATE_TIME_LENGTH);
}

function amountOf(value: unknown): Paisa | null {
  try {
    return parseTaka(text(value));
  } catch {
    return null;
  }
}

export function nagadGateway(config: NagadConfig): GatewayProvider {
  const base = BASE_URLS[config.mode];
  const privateKey = pem(config.merchantPrivateKey, "PRIVATE KEY");
  const publicKey = pem(config.pgPublicKey, "PUBLIC KEY");

  const encrypt = (data: object) =>
    publicEncrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(JSON.stringify(data)),
    ).toString("base64");
  const sign = (data: object) =>
    createSign("SHA256").update(JSON.stringify(data)).sign(privateKey, "base64");
  const decrypt = (value: unknown): Record<string, unknown> => {
    try {
      const plain = privateDecrypt(
        { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(text(value), "base64"),
      ).toString("utf8");
      const parsed: unknown = JSON.parse(plain);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      throw new GatewayUnavailableError("Nagad", "answered with data we cannot read");
    }
  };
  const sealed = (data: object) => ({ sensitiveData: encrypt(data), signature: sign(data) });

  function verified(answer: Record<string, unknown>, reference: string): PaymentCheck {
    const raw = redact(answer);
    const status = text(answer.status);
    const amount = amountOf(answer.amount);
    const trx = text(answer.issuerPaymentRefNo) || text(answer.paymentRefId);
    if (status === "Success" && amount !== null && trx !== "") {
      if (text(answer.orderId) !== reference) {
        return { status: "failed", reason: "Nagad paid a different order", raw };
      }
      return { status: "paid", transactionId: trx, amountPaisa: amount, raw };
    }
    if (status === "Initiated" || status === "Ready" || status === "InProgress") {
      return { status: "pending", raw };
    }
    return { status: "failed", reason: text(answer.message) || "Nagad did not complete it", raw };
  }

  return {
    name: "nagad",
    mode: config.mode,
    async createCheckout(request) {
      const dateTime = dhakaDateTime(new Date());
      const challenge = randomBytes(CHALLENGE_BYTES).toString("hex");
      const initialized = await postJson(
        "Nagad",
        `${base}/check-out/initialize/${config.merchantId}/${request.reference}?locale=EN`,
        {
          accountNumber: config.merchantNumber,
          dateTime,
          ...sealed({
            merchantId: config.merchantId,
            datetime: dateTime,
            orderId: request.reference,
            challenge,
          }),
        },
        API_HEADERS,
      );
      const opened = decrypt(initialized.sensitiveData);
      const paymentRef = text(opened.paymentReferenceId);
      if (paymentRef === "") throw new GatewayUnavailableError("Nagad", "refused the payment");
      const completed = await postJson(
        "Nagad",
        `${base}/check-out/complete/${paymentRef}`,
        {
          ...sealed({
            merchantId: config.merchantId,
            orderId: request.reference,
            currencyCode: "050",
            amount: formatTakaPlain(paisa(request.amountPaisa)),
            challenge: text(opened.challenge),
          }),
          merchantCallbackURL: request.returnUrl,
          additionalMerchantInfo: { description: request.description.slice(0, DESCRIPTION_MAX) },
        },
        API_HEADERS,
      );
      const url = text(completed.callBackUrl);
      if (text(completed.status) !== "Success" || url === "") {
        throw new GatewayUnavailableError("Nagad", "did not open the payment page");
      }
      return { providerPaymentId: paymentRef, redirectUrl: url };
    },
    async complete(input) {
      const paymentRef = input.params.payment_ref_id ?? input.providerPaymentId ?? "";
      if (paymentRef === "") return { status: "failed", reason: "No Nagad payment", raw: {} };
      const answer = await readJson("Nagad", `${base}/verify/payment/${paymentRef}`, {
        method: "GET",
        headers: { accept: "application/json", ...API_HEADERS },
      });
      return verified(answer, input.reference);
    },
    async refund(input): Promise<RefundResult> {
      const answer = await postJson(
        "Nagad",
        `${base}/purchase/cancel?paymentRefId=${encodeURIComponent(input.providerPaymentId ?? "")}`,
        sealed({
          merchantId: config.merchantId,
          originalRequestDate: dhakaDateTime(input.paidAt).slice(0, DATE_LENGTH),
          originalAmount: formatTakaPlain(paisa(input.originalAmountPaisa)),
          cancelAmount: formatTakaPlain(paisa(input.amountPaisa)),
          referenceNo: input.refundId,
          referenceMessage: input.reason.slice(0, MESSAGE_MAX),
        }),
        API_HEADERS,
      );
      if (!answer.sensitiveData) {
        return { status: "failed", error: text(answer.message) || "Nagad refused the refund" };
      }
      const opened = decrypt(answer.sensitiveData);
      const ref = text(opened.cancelTrxId) || text(opened.cancelIssuerRefNo);
      return ref === ""
        ? { status: "failed", error: "Nagad did not confirm the refund" }
        : { status: "succeeded", providerRef: ref };
    },
    refundStatus(input): Promise<RefundResult> {
      // Nagad answers a cancel at once; nothing stays processing.
      return Promise.resolve({ status: "succeeded", providerRef: input.providerRef });
    },
  };
}
