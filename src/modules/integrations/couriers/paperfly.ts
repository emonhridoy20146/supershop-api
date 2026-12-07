/**
 * Paperfly (INT-03, D-171): merchant API with HTTP basic auth and the `paperflykey` header;
 * order placement by our reference, tracking by reference, cancel by reference. Paperfly does
 * not call back, so its parcels are followed by the tracking job only.
 */
import { postJson, text } from "../payments/types";
import {
  CourierUnavailableError,
  kgOf,
  paisaOfTaka,
  takaOf,
  type CourierAdapter,
  type ParcelState,
} from "./types";

const BASE_URL = {
  sandbox: "https://sandbox.paperflybd.com",
  live: "https://api.paperfly.com.bd",
} as const;
const OK = 200;

const STATUS: Readonly<Record<string, ParcelState["status"]>> = {
  Pick: "picked_up",
  "In Transit": "in_transit",
  "Received at Point": "in_transit",
  "On the way to delivery": "in_transit",
  Delivered: "delivered",
  "Partial Delivered": "delivered",
  Returned: "returned",
  "Return to Merchant": "returned",
  Cancelled: "cancelled",
};

export function paperflyCourier(config: {
  readonly mode: "sandbox" | "live";
  readonly username: string;
  readonly password: string;
  readonly key: string;
  readonly merchantCode: string;
}): CourierAdapter {
  const base = BASE_URL[config.mode];
  const headers = {
    authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
    paperflykey: config.key,
  };
  return {
    name: "paperfly",
    mode: config.mode,
    async book(request) {
      const answer = await postJson(
        "Paperfly",
        `${base}/OrderPlacement`,
        {
          merOrderRef: request.reference,
          pickMerchantName: config.merchantCode,
          productSizeWeight: "standard",
          productBrief: `Order ${request.orderNumber}`,
          packagePrice: String(takaOf(request.codPaisa)),
          max_weight: String(kgOf(request.weightGrams)),
          deliveryOption: "regular",
          custname: request.recipient.name,
          custaddress: request.recipient.address,
          customerThana: request.recipient.upazila ?? request.recipient.area ?? "",
          customerDistrict: request.recipient.district ?? "",
          custPhone: request.recipient.phone,
        },
        headers,
      );
      const success = answer.success as Record<string, unknown> | undefined;
      const tracking = text(success?.tracking_number);
      if (Number(answer.response_code) !== OK || !tracking) {
        const error = answer.error as Record<string, unknown> | undefined;
        throw new Error(text(error?.message) || "Paperfly did not book the parcel");
      }
      // Paperfly tracks and cancels by our reference.
      return { consignmentId: request.reference, trackingCode: tracking, chargePaisa: null };
    },
    async track(consignmentId) {
      const answer = await postJson(
        "Paperfly",
        `${base}/API-Order-Tracking`,
        { ReferenceNumber: consignmentId, merchantCode: config.merchantCode },
        headers,
      );
      const success = answer.success as Record<string, unknown> | undefined;
      const history = Array.isArray(success?.trackingStatus)
        ? (success.trackingStatus as Record<string, unknown>[])
        : [];
      const latest = history.at(-1);
      if (!latest) throw new CourierUnavailableError("Paperfly", "parcel not found");
      const word = Object.keys(STATUS)
        .filter((key) => text(latest[key]).length > 0 || text(latest.status) === key)
        .at(-1);
      return {
        status: word ? (STATUS[word] ?? null) : null,
        collectedPaisa: paisaOfTaka(latest.collectedAmount),
        chargePaisa: paisaOfTaka(latest.deliveryCharge),
        note: word ?? null,
      };
    },
    async cancel(consignmentId) {
      const answer = await postJson(
        "Paperfly",
        `${base}/api/v1/cancel-order/`,
        { order_id: consignmentId, merchant_code: config.merchantCode },
        headers,
      );
      if (Number(answer.response_code) !== OK) {
        throw new Error("Paperfly refused to cancel the parcel");
      }
    },
    trackingUrl: (code) => `https://go.paperfly.com.bd/track/order/${encodeURIComponent(code)}`,
  };
}
