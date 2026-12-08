/**
 * Pathao Courier merchant API (INT-03, D-171): password-grant token (cached until shortly before
 * it expires), create order (normal 48-hour delivery, parcel item type), order info by
 * consignment id. Pathao has no cancel API for merchants: cancel in the Pathao panel first.
 */
import { postJson, readJson, text } from "../payments/types";
import {
  CourierUnavailableError,
  kgOf,
  paisaOfTaka,
  takaOf,
  type CourierAdapter,
  type ParcelState,
} from "./types";

const BASE_URL = {
  sandbox: "https://courier-api-sandbox.pathao.com",
  live: "https://api-hermes.pathao.com",
} as const;
const NORMAL_DELIVERY = 48;
const ITEM_PARCEL = 2;
const MS_PER_SECOND = 1000;
/** Renew the token this long before Pathao says it expires. */
const TOKEN_MARGIN_MS = 60_000;
const OK = 200;

/** Pathao's order statuses → ours; anything else (on hold, …) waits. */
const STATUS: Readonly<Record<string, ParcelState["status"]>> = {
  Pending: "booked",
  Pickup_Requested: "booked",
  Assigned_for_Pickup: "booked",
  Picked: "picked_up",
  At_the_Sorting_HUB: "in_transit",
  In_Transit: "in_transit",
  Received_at_Last_Mile_HUB: "in_transit",
  Assigned_for_Delivery: "in_transit",
  Delivered: "delivered",
  Partial_Delivery: "delivered",
  Return: "returned",
  Returned: "returned",
  Pickup_Cancelled: "cancelled",
};

export function pathaoCourier(config: {
  readonly mode: "sandbox" | "live";
  readonly clientId: string;
  readonly clientSecret: string;
  readonly username: string;
  readonly password: string;
  readonly storeId: string;
}): CourierAdapter {
  const base = BASE_URL[config.mode];
  let token: { value: string; until: number } | null = null;

  async function bearer(): Promise<Record<string, string>> {
    if (!token || token.until <= Date.now()) {
      const answer = await postJson(
        "Pathao",
        `${base}/aladdin/api/v1/issue-token`,
        {
          client_id: config.clientId,
          client_secret: config.clientSecret,
          username: config.username,
          password: config.password,
          grant_type: "password",
        },
        {},
      );
      const value = text(answer.access_token);
      if (!value) throw new CourierUnavailableError("Pathao", "refused the credentials");
      const seconds = Number(answer.expires_in);
      const lifetime = Number.isFinite(seconds) ? seconds * MS_PER_SECOND : TOKEN_MARGIN_MS;
      token = { value, until: Date.now() + Math.max(lifetime - TOKEN_MARGIN_MS, 0) };
    }
    return { authorization: `Bearer ${token.value}` };
  }

  return {
    name: "pathao",
    mode: config.mode,
    async book(request) {
      const answer = await postJson(
        "Pathao",
        `${base}/aladdin/api/v1/orders`,
        {
          store_id: Number(config.storeId),
          merchant_order_id: request.reference,
          recipient_name: request.recipient.name,
          recipient_phone: request.recipient.phone,
          recipient_address: request.recipient.address,
          // INT-14 (D-215): Pathao's own city, zone and area ids from the location mapping.
          ...(request.location.city ? { recipient_city: Number(request.location.city.id) } : {}),
          ...(request.location.zone ? { recipient_zone: Number(request.location.zone.id) } : {}),
          ...(request.location.area ? { recipient_area: Number(request.location.area.id) } : {}),
          delivery_type: NORMAL_DELIVERY,
          item_type: ITEM_PARCEL,
          item_quantity: request.itemCount,
          item_weight: kgOf(request.weightGrams),
          amount_to_collect: takaOf(request.codPaisa),
          special_instruction: request.instructions ?? "",
          item_description: `Order ${request.orderNumber}`,
        },
        await bearer(),
      );
      const data = answer.data as Record<string, unknown> | undefined;
      const consignmentId = text(data?.consignment_id);
      if (Number(answer.code) !== OK || !consignmentId) {
        throw new Error(text(answer.message) || "Pathao did not book the parcel");
      }
      return {
        consignmentId,
        trackingCode: consignmentId,
        chargePaisa: paisaOfTaka(data?.delivery_fee),
      };
    },
    async track(consignmentId) {
      const answer = await readJson(
        "Pathao",
        `${base}/aladdin/api/v1/orders/${encodeURIComponent(consignmentId)}/info`,
        { method: "GET", headers: { accept: "application/json", ...(await bearer()) } },
      );
      const data = answer.data as Record<string, unknown> | undefined;
      if (!data) throw new CourierUnavailableError("Pathao", "order not found");
      const word = text(data.order_status_slug) || text(data.order_status);
      return {
        status: STATUS[word] ?? null,
        collectedPaisa: paisaOfTaka(data.collected_amount),
        chargePaisa: paisaOfTaka(data.delivery_fee),
        note: word || null,
      };
    },
    cancel() {
      return Promise.reject(
        new Error("Pathao has no cancel API: cancel the parcel in the Pathao panel first"),
      );
    },
    trackingUrl: (code) =>
      `https://merchant.pathao.com/tracking?consignment_id=${encodeURIComponent(code)}`,
    /** INT-14: Pathao's cities and their zones (the ids a booking needs). */
    async locations() {
      const get = async (path: string) => {
        const answer = await readJson("Pathao", `${base}/aladdin/api/v1/${path}`, {
          method: "GET",
          headers: { accept: "application/json", ...(await bearer()) },
        });
        const data = answer.data as Record<string, unknown> | undefined;
        return Array.isArray(data?.data) ? (data.data as Record<string, unknown>[]) : [];
      };
      const cities = (await get("city-list")).map((city) => ({
        level: "city" as const,
        externalId: text(city.city_id),
        name: text(city.city_name),
        parentId: null,
        postcode: null,
      }));
      const zones = await Promise.all(
        cities.map(async (city) =>
          (await get(`cities/${encodeURIComponent(city.externalId)}/zone-list`)).map((zone) => ({
            level: "zone" as const,
            externalId: text(zone.zone_id),
            name: text(zone.zone_name),
            parentId: city.externalId,
            postcode: null,
          })),
        ),
      );
      return [...cities, ...zones.flat()].filter((row) => row.externalId !== "" && row.name !== "");
    },
  };
}
