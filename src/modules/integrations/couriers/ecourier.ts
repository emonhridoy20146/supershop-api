/**
 * eCourier merchant API (INT-13, D-215): `USER-ID`, `API-KEY` and `API-SECRET` headers; JSON POSTs
 * throughout. Parcels are addressed by city, thana and area names from eCourier's own lists
 * (INT-14 mapping); orders are placed with our booking id as the merchant reference and the
 * merchant panel's package code. The phone check returns a customer's delivery record across
 * eCourier's merchants. Field names stay inside this file; every answer is read defensively.
 */
import { postJson, text } from "../payments/types";
import {
  CourierUnavailableError,
  kgOf,
  paisaOfTaka,
  takaOf,
  type CourierAdapter,
  type CourierLocationRow,
  type ParcelState,
  type PhoneRecord,
} from "./types";

const BASE_URL = {
  sandbox: "https://staging.ecourier.com.bd/api",
  live: "https://backoffice.ecourier.com.bd/api",
} as const;

/** eCourier's parcel statuses → ours; others ("Hold", "Reschedule") wait. */
const STATUS: Readonly<Record<string, ParcelState["status"]>> = {
  "Order Placed": "booked",
  "Pickup Requested": "booked",
  "Picked Up": "picked_up",
  "Received at Hub": "in_transit",
  "In Transit": "in_transit",
  "Out for Delivery": "in_transit",
  Delivered: "delivered",
  "Partially Delivered": "delivered",
  Returned: "returned",
  "Returned to Merchant": "returned",
  Cancelled: "cancelled",
};

const listOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
      )
    : [];

const count = (value: unknown): number => {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
};

export function ecourierCourier(config: {
  readonly mode: "sandbox" | "live";
  readonly userId: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly packageCode: string;
}): CourierAdapter {
  const base = BASE_URL[config.mode];
  const headers = {
    "USER-ID": config.userId,
    "API-KEY": config.apiKey,
    "API-SECRET": config.apiSecret,
  };
  const call = (path: string, body: Record<string, unknown>) =>
    postJson("eCourier", `${base}/${path}`, body, headers);

  /** Cities, then the thanas of each city, then the areas of each thana by its postcode. */
  async function locations(): Promise<readonly CourierLocationRow[]> {
    const cities = listOf((await call("city-list", {})).message ?? []).map((city) => ({
      level: "city" as const,
      externalId: text(city.value) || text(city.name),
      name: text(city.name),
      parentId: null,
      postcode: null,
    }));
    const zones = (
      await Promise.all(
        cities.map(async (city) =>
          listOf((await call("thana-list", { city: city.externalId })).message).map((zone) => ({
            level: "zone" as const,
            externalId: `${city.externalId}/${text(zone.value) || text(zone.name)}`,
            name: text(zone.name),
            parentId: city.externalId,
            postcode: null,
          })),
        ),
      )
    ).flat();
    const areas = (
      await Promise.all(
        zones.map(async (zone) => {
          const [city = "", thana = ""] = zone.externalId.split("/");
          const answer = await call("postcode-list", { city, thana });
          return listOf(answer.message).flatMap((postcode) =>
            listOf(postcode.area ?? [postcode]).map((area) => ({
              level: "area" as const,
              externalId: `${zone.externalId}/${text(area.name) || text(area.value)}`,
              name: text(area.name) || text(area.value),
              parentId: zone.externalId,
              postcode: text(postcode.value) || text(postcode.postcode) || null,
            })),
          );
        }),
      )
    ).flat();
    return [...cities, ...zones, ...areas].filter((row) => row.name !== "");
  }

  return {
    name: "ecourier",
    mode: config.mode,
    async book(request) {
      const { city, zone, area } = request.location;
      if (!city || !zone || !area) {
        throw new Error("Map this address to eCourier's city, thana and area first");
      }
      const answer = await call("order-place", {
        ep_name: request.pickup.name,
        pick_contact_person: request.pickup.name,
        pick_mobile: request.pickup.phone ?? "",
        pick_address: request.pickup.address ?? "",
        recipient_name: request.recipient.name,
        recipient_mobile: request.recipient.phone,
        recipient_city: city.name,
        recipient_thana: zone.name,
        recipient_area: area.name,
        recipient_address: request.recipient.address,
        recipient_zip: request.recipient.postcode ?? "",
        package_code: config.packageCode,
        product_price: takaOf(request.codPaisa),
        actual_product_price: takaOf(request.declaredValuePaisa),
        payment_method: request.codPaisa > 0 ? "COD" : "MPAY",
        parcel_type: "BOX",
        number_of_item: request.itemCount,
        product_id: request.reference,
        parcel_detail: `Order ${request.orderNumber}, ${String(kgOf(request.weightGrams))} kg`,
        comments: request.instructions ?? "",
      });
      const tracking = text(answer.ID) || text(answer.tracking);
      if (answer.success !== true || !tracking) {
        throw new Error(text(answer.message) || "eCourier did not book the parcel");
      }
      return { consignmentId: tracking, trackingCode: tracking, chargePaisa: null };
    },
    async track(consignmentId) {
      const answer = await call("track", { ecr: consignmentId });
      const query = answer.query_data as Record<string, unknown> | undefined;
      if (!query) throw new CourierUnavailableError("eCourier", "parcel not found");
      const status = query.status as Record<string, unknown> | string | undefined;
      const word = typeof status === "object" ? text(status.status) : text(status);
      return {
        status: STATUS[word] ?? null,
        collectedPaisa: paisaOfTaka(query.collected_amount),
        chargePaisa: paisaOfTaka(query.delivery_charge),
        note: word || null,
      };
    },
    async cancel(consignmentId) {
      const answer = await call("cancel-order", {
        tracking: consignmentId,
        comment: "Cancelled by the shop",
      });
      if (answer.success !== true) {
        throw new Error(text(answer.message) || "eCourier refused to cancel");
      }
    },
    trackingUrl: (code) => `https://ecourier.com.bd/track/?tracking=${encodeURIComponent(code)}`,
    locations,
    async phoneRecord(phone): Promise<PhoneRecord> {
      const answer = await call("fraud-status-check", { number: phone });
      if (answer.success === false) {
        throw new CourierUnavailableError("eCourier", "phone check refused");
      }
      const data = (answer.data ?? answer) as Record<string, unknown>;
      const delivered = count(data.delivered ?? data.success_parcel);
      const returned = count(data.returned ?? data.cancelled_parcel);
      const parcels = Math.max(count(data.total_parcel ?? data.total), delivered + returned);
      return { parcels, delivered, returned, note: text(data.message) || null };
    },
  };
}
