/**
 * The couriers this server is set up for (INT-03, D-171), built once from the environment.
 * `none` leaves a courier out; the branch setting `online.couriers` then chooses among the ones
 * that are set up.
 */
import type { CourierProvider } from "@supershop/shared";
import { env } from "../../../config/env";
import { ecourierCourier } from "./ecourier";
import { fakeCourier } from "./fake";
import { paperflyCourier } from "./paperfly";
import { pathaoCourier } from "./pathao";
import { redxCourier } from "./redx";
import { steadfastCourier } from "./steadfast";
import type { CourierAdapter } from "./types";

export * from "./types";

type RealMode = "sandbox" | "live";
const isReal = (mode: string): mode is RealMode => mode === "sandbox" || mode === "live";

function build(): ReadonlyMap<CourierProvider, CourierAdapter> {
  const couriers = new Map<CourierProvider, CourierAdapter>();
  const modes: Readonly<Record<CourierProvider, string>> = {
    steadfast: env.STEADFAST_MODE,
    pathao: env.PATHAO_MODE,
    redx: env.REDX_MODE,
    paperfly: env.PAPERFLY_MODE,
    ecourier: env.ECOURIER_MODE,
  };
  for (const [name, mode] of Object.entries(modes) as [CourierProvider, string][]) {
    if (mode === "fake") couriers.set(name, fakeCourier(name));
  }
  const steadfast = env.STEADFAST_MODE;
  if (isReal(steadfast)) {
    couriers.set(
      "steadfast",
      steadfastCourier({
        mode: steadfast,
        apiKey: env.STEADFAST_API_KEY ?? "",
        secretKey: env.STEADFAST_SECRET_KEY ?? "",
      }),
    );
  }
  const pathao = env.PATHAO_MODE;
  if (isReal(pathao)) {
    couriers.set(
      "pathao",
      pathaoCourier({
        mode: pathao,
        clientId: env.PATHAO_CLIENT_ID ?? "",
        clientSecret: env.PATHAO_CLIENT_SECRET ?? "",
        username: env.PATHAO_USERNAME ?? "",
        password: env.PATHAO_PASSWORD ?? "",
        storeId: env.PATHAO_STORE_ID ?? "",
      }),
    );
  }
  const redx = env.REDX_MODE;
  if (isReal(redx)) {
    couriers.set("redx", redxCourier({ mode: redx, token: env.REDX_API_TOKEN ?? "" }));
  }
  const paperfly = env.PAPERFLY_MODE;
  if (isReal(paperfly)) {
    couriers.set(
      "paperfly",
      paperflyCourier({
        mode: paperfly,
        username: env.PAPERFLY_USERNAME ?? "",
        password: env.PAPERFLY_PASSWORD ?? "",
        key: env.PAPERFLY_KEY ?? "",
        merchantCode: env.PAPERFLY_MERCHANT_CODE ?? "",
      }),
    );
  }
  const ecourier = env.ECOURIER_MODE;
  if (isReal(ecourier)) {
    couriers.set(
      "ecourier",
      ecourierCourier({
        mode: ecourier,
        userId: env.ECOURIER_USER_ID ?? "",
        apiKey: env.ECOURIER_API_KEY ?? "",
        apiSecret: env.ECOURIER_API_SECRET ?? "",
        packageCode: env.ECOURIER_PACKAGE_CODE ?? "",
      }),
    );
  }
  return couriers;
}

let built: ReadonlyMap<CourierProvider, CourierAdapter> | null = null;

function couriers(): ReadonlyMap<CourierProvider, CourierAdapter> {
  built ??= build();
  return built;
}

/** The courier, or null when this server is not set up for it. */
export function courierOf(name: CourierProvider): CourierAdapter | null {
  return couriers().get(name) ?? null;
}

/** The courier whose phone check is used before COD parcels (INT-13): eCourier, when set up. */
export function phoneRiskCourier(): CourierAdapter | null {
  const adapter = courierOf("ecourier");
  return adapter?.phoneRecord ? adapter : null;
}

/** Couriers this server can book parcels with. */
export function configuredCouriers(): readonly CourierProvider[] {
  return [...couriers().keys()];
}
