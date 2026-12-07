/**
 * Steadfast Courier (INT-03, D-171): API v1 at portal.packzy.com — `Api-Key` and `Secret-Key`
 * headers; create order by our invoice reference; status by consignment id; no cancel API (a
 * booking not yet picked up is cancelled from the Steadfast panel, then here).
 */
import { postJson, readJson, text } from "../payments/types";
import {
  CourierUnavailableError,
  paisaOfTaka,
  takaOf,
  type CourierAdapter,
  type ParcelState,
} from "./types";

const BASE_URL = "https://portal.packzy.com/api/v1";
const OK = 200;

/** Steadfast's delivery statuses → ours; others ("hold", "in_review", "unknown") wait. */
const STATUS: Readonly<Record<string, ParcelState["status"]>> = {
  pending: "booked",
  in_transit: "in_transit",
  delivered_approval_pending: "in_transit",
  partial_delivered_approval_pending: "in_transit",
  cancelled_approval_pending: "in_transit",
  delivered: "delivered",
  partial_delivered: "delivered",
  cancelled: "returned",
};

export function steadfastCourier(config: {
  readonly mode: "sandbox" | "live";
  readonly apiKey: string;
  readonly secretKey: string;
}): CourierAdapter {
  const headers = { "Api-Key": config.apiKey, "Secret-Key": config.secretKey };
  return {
    name: "steadfast",
    mode: config.mode,
    async book(request) {
      const answer = await postJson(
        "Steadfast",
        `${BASE_URL}/create_order`,
        {
          invoice: request.reference,
          recipient_name: request.recipient.name,
          recipient_phone: request.recipient.phone,
          recipient_address: request.recipient.address,
          cod_amount: takaOf(request.codPaisa),
          note: request.instructions ?? `Order ${request.orderNumber}`,
        },
        headers,
      );
      const consignment = answer.consignment as Record<string, unknown> | undefined;
      const consignmentId = text(consignment?.consignment_id);
      if (answer.status !== OK || !consignmentId) {
        throw new Error(text(answer.message) || "Steadfast did not book the parcel");
      }
      return {
        consignmentId,
        trackingCode: text(consignment?.tracking_code) || consignmentId,
        chargePaisa: null,
      };
    },
    async track(consignmentId) {
      const answer = await readJson(
        "Steadfast",
        `${BASE_URL}/status_by_cid/${encodeURIComponent(consignmentId)}`,
        { method: "GET", headers: { accept: "application/json", ...headers } },
      );
      if (answer.status !== OK) throw new CourierUnavailableError("Steadfast", "status not found");
      const word = text(answer.delivery_status);
      return {
        status: STATUS[word] ?? null,
        collectedPaisa: paisaOfTaka(answer.cod_amount),
        chargePaisa: paisaOfTaka(answer.delivery_charge),
        note: word || null,
      };
    },
    cancel() {
      return Promise.reject(
        new Error("Steadfast has no cancel API: cancel the parcel in the Steadfast panel first"),
      );
    },
    trackingUrl: (code) => `https://steadfast.com.bd/t/${encodeURIComponent(code)}`,
  };
}
