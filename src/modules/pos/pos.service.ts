/**
 * POS data (task 3.8): the branch catalog a web POS keeps in memory to scan and price locally,
 * and the lookups it makes while ringing up a bill (a coupon, the customer). The sale itself is
 * priced again on the server (task 3.9) from the same snapshot builder.
 */
import {
  canonicalJson,
  normalizeCouponCode,
  sha256Hex,
  type PosCatalogDto,
  type PosChangeCreditSettingsDto,
  type PosTerminalDto,
  type ScaleBarcodeFormat,
  type PricingCoupon,
  type PricingCustomer,
} from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { resolveBranchId } from "../inventory/scope";
import * as storeCreditService from "../customers/store-credit.service";
import {
  displaySettings,
  getSetting,
  paymentSettings,
  receiptSettings,
} from "../org/settings.service";
import * as terminalsRepository from "../org/terminals.repository";
import * as snapshotRepository from "./snapshot.repository";
import * as snapshot from "./snapshot.service";

const DAY_MS = 86_400_000;

/** The version of what `catalog()` would return now; cheap, for `If-None-Match`. */
export async function catalogVersion(context: AuthedContext): Promise<string> {
  const branchId = resolveBranchId(context);
  const now = new Date();
  const rules = await snapshot.pricingRules(db, { branchId, userId: context.actor.id });
  const max = await snapshotRepository.catalogVersion(db);
  const payments = await paymentSettings(branchId);
  const receipt = await receiptSettings(branchId);
  const display = await displaySettings(branchId);
  const changeCredit = await changeCreditSettings(branchId);
  return sha256Hex(
    canonicalJson({
      max,
      branchId,
      day: snapshot.todayOf(now),
      rules,
      payments,
      receipt,
      display,
      changeCredit,
      withStock: context.actor.permissions.has("stock.view"),
    }),
  ).slice(0, 32);
}

export async function catalog(context: AuthedContext): Promise<PosCatalogDto> {
  const branchId = resolveBranchId(context);
  const now = new Date();
  const today = snapshot.todayOf(now);
  const version = await catalogVersion(context);
  const rules = await snapshot.pricingRules(db, { branchId, userId: context.actor.id });
  const { items } = await snapshot.pricingItems(db, {
    branchId,
    variantIds: "all",
    today,
    withStock: context.actor.permissions.has("stock.view"),
  });
  const promotions = await snapshot.pricingPromotions(db, {
    branchId,
    now,
    until: new Date(now.getTime() + snapshot.PROMOTION_LOOKAHEAD_DAYS * DAY_MS),
  });
  return {
    branchId,
    generatedAt: now.toISOString(),
    version,
    rules,
    items,
    promotions,
    payments: await paymentSettings(branchId),
    receipt: await receiptSettings(branchId),
    display: await displaySettings(branchId),
    scaleFormats: await scaleFormats(branchId),
    changeCredit: await changeCreditSettings(branchId),
  };
}

/** POS-27 (D-195): whether the counter may keep small change for the customer, and the cap. */
async function changeCreditSettings(branchId: string): Promise<PosChangeCreditSettingsDto> {
  return {
    enabled: await getSetting("pos.changeCreditEnabled", branchId),
    maxPaisa: await getSetting("pos.changeCreditMaxPaisa", branchId),
  };
}

/** CAT-06: how the branch's scale labels are read (prefix and embedded value). */
async function scaleFormats(branchId: string): Promise<ScaleBarcodeFormat[]> {
  return [
    {
      prefix: await getSetting("pos.scaleBarcodePrefix", branchId),
      valueKind: await getSetting("pos.scaleBarcodeValue", branchId),
    },
  ];
}

/** Active counters of the acting branch, for a cashier choosing where to open a shift. */
export async function terminals(context: AuthedContext): Promise<PosTerminalDto[]> {
  const branchId = resolveBranchId(context);
  const result = await terminalsRepository.listTerminals(
    db,
    { status: "active", branchId, scope: new Set([branchId]) },
    { page: 1, pageSize: 200, sort: { field: "code", direction: "asc" } },
  );
  return result.rows.map(({ terminal }) => ({
    id: terminal.id,
    code: terminal.code,
    name: terminal.name,
    type: terminalsRepository.counterType(terminal.type),
  }));
}

/** A coupon typed at the counter, as the engine sees it (for this customer, when given). */
export async function coupon(
  _context: AuthedContext,
  code: string,
  customerId: string | null,
): Promise<PricingCoupon> {
  const [found] = await snapshot.pricingCoupons(db, [normalizeCouponCode(code)], customerId);
  if (!found) throw notFound("Coupon");
  return found;
}

/** The attached customer as the engine sees them at this branch today. */
export async function customer(
  context: AuthedContext,
  customerId: string,
): Promise<PricingCustomer & { readonly storeCreditPaisa: number }> {
  const branchId = resolveBranchId(context);
  const today = snapshot.todayOf(new Date());
  const limits = await snapshotRepository.branchPurchaseLimits(db, branchId);
  const result = await snapshot.pricingCustomer(db, {
    customerId,
    branchId,
    today,
    limitPeriods: new Map(limits.map((row) => [row.variantId, row.period])),
  });
  if (!result) throw notFound("Customer");
  return { ...result, storeCreditPaisa: await storeCreditService.balanceOf(db, customerId) };
}
