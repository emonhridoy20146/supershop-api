/**
 * RedX (INT-03, D-171): open API v1.0.0-beta with `API-ACCESS-TOKEN: Bearer …`; the delivery
 * area is looked up by postcode (else district); create parcel, parcel info, cancel through the
 * parcel update endpoint.
 */
import { postJson, readJson, text } from "../payments/types";
import {
  CourierUnavailableError,
  paisaOfTaka,
  takaOf,
  type CourierAdapter,
  type ParcelState,
} from "./types";

const BASE_URL = {
  sandbox: "https://sandbox.redx.com.bd/v1.0.0-beta",
  live: "https://openapi.redx.com.bd/v1.0.0-beta",
} as const;

const STATUS: Readonly<Record<string, ParcelState["status"]>> = {
  "ready-for-delivery": "booked",
  "pickup-pending": "booked",
  "picked-up": "picked_up",
  "delivery-in-progress": "in_transit",
  "in-transit": "in_transit",
  delivered: "delivered",
  "agent-hold": "in_transit",
  "agent-returning": "in_transit",
  returned: "returned",
  cancelled: "cancelled",
};

export function redxCourier(config: {
  readonly mode: "sandbox" | "live";
  readonly token: string;
}): CourierAdapter {
  const base = BASE_URL[config.mode];
  const headers = { "API-ACCESS-TOKEN": `Bearer ${config.token}` };

  async function areaOf(postcode: string | null, district: string | null) {
    const query = postcode
      ? `post_code=${encodeURIComponent(postcode)}`
      : `district_name=${encodeURIComponent(district ?? "")}`;
    const answer = await readJson("RedX", `${base}/areas?${query}`, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
    });
    const [area] = Array.isArray(answer.areas) ? (answer.areas as Record<string, unknown>[]) : [];
    if (!area) throw new Error("RedX does not deliver to this postcode or district");
    return { id: Number(area.id), name: text(area.name) };
  }

  return {
    name: "redx",
    mode: config.mode,
    async book(request) {
      // INT-14 (D-215): the mapped RedX area; else looked up by postcode or district.
      const mapped = request.location.area;
      const area = mapped
        ? { id: Number(mapped.id), name: mapped.name }
        : await areaOf(request.recipient.postcode, request.recipient.district);
      const answer = await postJson(
        "RedX",
        `${base}/parcel`,
        {
          customer_name: request.recipient.name,
          customer_phone: request.recipient.phone,
          delivery_area: area.name,
          delivery_area_id: area.id,
          customer_address: request.recipient.address,
          merchant_invoice_id: request.reference,
          cash_collection_amount: String(takaOf(request.codPaisa)),
          parcel_weight: request.weightGrams,
          instruction: request.instructions ?? "",
          value: takaOf(request.declaredValuePaisa),
        },
        headers,
      );
      const trackingId = text(answer.tracking_id);
      if (!trackingId) throw new Error(text(answer.message) || "RedX did not book the parcel");
      return { consignmentId: trackingId, trackingCode: trackingId, chargePaisa: null };
    },
    async track(consignmentId) {
      const answer = await readJson(
        "RedX",
        `${base}/parcel/info/${encodeURIComponent(consignmentId)}`,
        { method: "GET", headers: { accept: "application/json", ...headers } },
      );
      const parcel = answer.parcel as Record<string, unknown> | undefined;
      if (!parcel) throw new CourierUnavailableError("RedX", "parcel not found");
      const word = text(parcel.status);
      return {
        status: STATUS[word] ?? null,
        collectedPaisa: paisaOfTaka(parcel.cash_collection_amount),
        chargePaisa: paisaOfTaka(parcel.charge),
        note: word || null,
      };
    },
    async cancel(consignmentId) {
      const answer = await readJson("RedX", `${base}/parcels`, {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json", ...headers },
        body: JSON.stringify({
          entity_type: "parcel-tracking-id",
          entity_id: consignmentId,
          update_details: {
            property_name: "status",
            new_value: "cancelled",
            reason: "Cancelled by the shop",
          },
        }),
      });
      if (answer.success === false)
        throw new Error(text(answer.message) || "RedX refused to cancel");
    },
    trackingUrl: (code) =>
      `https://redx.com.bd/track-parcel/?trackingId=${encodeURIComponent(code)}`,
  };
}
