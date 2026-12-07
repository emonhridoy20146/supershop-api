/**
 * The gateways this server is set up for (INT-01, D-170), built once from the environment.
 * `none` leaves a gateway out; the branch setting `payments.onlineGateways` then chooses among
 * the ones that are set up.
 */
import type { PaymentGateway } from "@supershop/shared";
import { env } from "../../../config/env";
import { bkashGateway } from "./bkash";
import { fakeGateway } from "./fake";
import { nagadGateway } from "./nagad";
import { sslcommerzGateway } from "./sslcommerz";
import type { GatewayProvider } from "./types";

export * from "./types";

function build(): ReadonlyMap<PaymentGateway, GatewayProvider> {
  const gateways = new Map<PaymentGateway, GatewayProvider>();
  const fake = (name: PaymentGateway) => fakeGateway(name, env.PUBLIC_API_URL);
  if (env.BKASH_MODE === "fake") gateways.set("bkash", fake("bkash"));
  if (env.BKASH_MODE === "sandbox" || env.BKASH_MODE === "live") {
    gateways.set(
      "bkash",
      bkashGateway({
        mode: env.BKASH_MODE,
        appKey: env.BKASH_APP_KEY ?? "",
        appSecret: env.BKASH_APP_SECRET ?? "",
        username: env.BKASH_USERNAME ?? "",
        password: env.BKASH_PASSWORD ?? "",
      }),
    );
  }
  if (env.NAGAD_MODE === "fake") gateways.set("nagad", fake("nagad"));
  if (env.NAGAD_MODE === "sandbox" || env.NAGAD_MODE === "live") {
    gateways.set(
      "nagad",
      nagadGateway({
        mode: env.NAGAD_MODE,
        merchantId: env.NAGAD_MERCHANT_ID ?? "",
        merchantNumber: env.NAGAD_MERCHANT_NUMBER ?? "",
        merchantPrivateKey: env.NAGAD_MERCHANT_PRIVATE_KEY ?? "",
        pgPublicKey: env.NAGAD_PG_PUBLIC_KEY ?? "",
      }),
    );
  }
  if (env.SSLCOMMERZ_MODE === "fake") gateways.set("sslcommerz", fake("sslcommerz"));
  if (env.SSLCOMMERZ_MODE === "sandbox" || env.SSLCOMMERZ_MODE === "live") {
    gateways.set(
      "sslcommerz",
      sslcommerzGateway({
        mode: env.SSLCOMMERZ_MODE,
        storeId: env.SSLCOMMERZ_STORE_ID ?? "",
        storePassword: env.SSLCOMMERZ_STORE_PASSWORD ?? "",
      }),
    );
  }
  return gateways;
}

let built: ReadonlyMap<PaymentGateway, GatewayProvider> | null = null;

function gateways(): ReadonlyMap<PaymentGateway, GatewayProvider> {
  built ??= build();
  return built;
}

/** The gateway, or null when this server is not set up for it. */
export function gatewayOf(name: PaymentGateway): GatewayProvider | null {
  return gateways().get(name) ?? null;
}

/** Gateways this server can take payments through. */
export function configuredGateways(): readonly PaymentGateway[] {
  return [...gateways().keys()];
}
