/**
 * The public storefront catalog (ONL-01, ONL-03, ONL-04): branches that sell online, their
 * delivery zones and slots, categories and products with the branch's shelf price, current
 * offers and stock shown with a safety buffer. Stock open online orders hold is not offered
 * again. Tobacco shows no pictures online (D-088).
 */
import {
  addBusinessDays,
  businessDateOf,
  businessDateStart,
  priceCart,
  showsImagesOnline,
  subtractPaisa,
  paisa,
  pointInPolygon,
  vatFromInclusive,
  type GeoPoint,
  type CartCharge,
  type PosCatalogItemDto,
  type PricingPromotion,
  type PricingRules,
  type RestrictedClass,
  type StoreBranchDto,
  type StoreCategoryDto,
  type StoreProductCardDto,
  type StoreProductDto,
  type StoreSlotDto,
  type StoreStockDto,
  type StoreVariantDto,
  type StoreZoneDto,
  compileTargets,
  isPromotionLive,
  matchesTargets,
  type StoreCatalogChangesDto,
  type StoreOfferDto,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/client";
import { notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { findBusiness } from "../org/business.repository";
import { getSetting } from "../org/settings.service";
import * as snapshot from "../pos/snapshot.service";
import * as changesRepository from "../sync/changes.repository";
import * as storeRepository from "./store.repository";
import { sellerIdentity } from "../org/seller-identity";
import { couriersOf } from "../couriers/bookings.service";

/**
 * VAT-22 (D-126): the home-delivery fee is its own VATable line on the invoice, at the business's
 * standard VAT rate, VAT included in the fee (as shelf prices are). The pricing engine charges no
 * VAT on it when the business is not VAT-registered.
 */
export async function deliveryCharge(
  id: string,
  feePaisa: number,
  database: DbOrTx = db,
  name = "Home delivery",
): Promise<CartCharge> {
  const shop = await findBusiness(database);
  return {
    id,
    type: "delivery",
    name,
    amountPaisa: feePaisa,
    vatRateBp: shop?.defaultVatRateBp ?? 0,
  };
}

export const mediaUrl = (key: string | null): string | null =>
  key ? `/api/v1/media/${key}` : null;

export async function isOnline(branchId: string, database: DbOrTx = db): Promise<boolean> {
  return getSetting("online.enabled", branchId, database);
}

/** 404 for a branch that does not sell online (or does not exist). */
export async function assertOnlineBranch(branchId: string, database: DbOrTx = db): Promise<void> {
  const branches = await storeRepository.activeBranches(database);
  if (!branches.some((branch) => branch.id === branchId) || !(await isOnline(branchId, database))) {
    throw notFound("Branch");
  }
}

/** ONL-18: whether a courier ships for the branch, and its fees (for "from ৳70"). */
async function courierOffer(branchId: string) {
  const [shipping, inside, outside, home] = await Promise.all([
    couriersOf(branchId, db),
    getSetting("online.courierFeeInsidePaisa", branchId, db),
    getSetting("online.courierFeeOutsidePaisa", branchId, db),
    getSetting("online.courierHomeDistrict", branchId, db),
  ]);
  return {
    courier: shipping.length > 0,
    courierFeeInsidePaisa: inside,
    courierFeeOutsidePaisa: outside,
    courierHomeDistrict: home,
  };
}

export async function branches(): Promise<StoreBranchDto[]> {
  const rows = await storeRepository.activeBranches(db);
  const result: StoreBranchDto[] = [];
  for (const row of rows) {
    if (!(await isOnline(row.id))) continue;
    result.push({
      id: row.id,
      code: row.code,
      name: row.name,
      address: row.address,
      phone: row.phone,
      pickup: await getSetting("online.pickupEnabled", row.id, db),
      zones: row.zones,
      ...(await courierOffer(row.id)),
    });
  }
  return result;
}

export function zoneDto(
  row: Awaited<ReturnType<typeof storeRepository.zonesOf>>[number],
): StoreZoneDto {
  return {
    id: row.id,
    branchId: row.branchId,
    name: row.name,
    areas: row.areas,
    postcodes: row.postcodes,
    polygon: row.polygon ?? null,
    feePaisa: row.feePaisa,
    minOrderPaisa: row.minOrderPaisa,
    express: row.expressEnabled
      ? { surchargePaisa: row.expressSurchargePaisa, minutes: row.expressMinutes }
      : null,
    nextDay: row.nextDayEnabled,
  };
}

export async function zones(branchId: string): Promise<StoreZoneDto[]> {
  await assertOnlineBranch(branchId);
  return (await storeRepository.zonesOf(db, [branchId])).map(zoneDto);
}

const norm = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * The zone that serves an address (ONL-03, ONL-35, INT-11): a zone drawn on the map that holds
 * the address's pin, else by area (union/ward/area) name, else by upazila/thana name, else by
 * postcode.
 */
export function zoneServing(
  zoneRows: readonly StoreZoneDto[],
  address: {
    area?: string | undefined;
    upazila?: string | undefined;
    postcode?: string | undefined;
    location?: GeoPoint | undefined;
  },
): StoreZoneDto | null {
  const pin = address.location;
  if (pin) {
    const drawn = zoneRows.find((zone) => zone.polygon && pointInPolygon(pin, zone.polygon));
    if (drawn) return drawn;
  }
  for (const place of [address.area, address.upazila]) {
    if (!place) continue;
    const wanted = norm(place);
    const byName = zoneRows.find((zone) => zone.areas.some((name) => norm(name) === wanted));
    if (byName) return byName;
  }
  if (address.postcode) {
    const byPostcode = zoneRows.find((zone) => zone.postcodes.includes(address.postcode ?? ""));
    if (byPostcode) return byPostcode;
  }
  return null;
}

/** Which online branch's zone serves an address (the order is routed there). */
export async function matchZone(query: {
  area?: string | undefined;
  upazila?: string | undefined;
  postcode?: string | undefined;
  lat?: number | undefined;
  lng?: number | undefined;
}): Promise<StoreZoneDto | null> {
  const online = (await branches()).map((branch) => branch.id);
  const rows = (await storeRepository.zonesOf(db, online)).map(zoneDto);
  const { lat, lng, ...place } = query;
  return zoneServing(
    rows,
    lat !== undefined && lng !== undefined ? { ...place, location: { lat, lng } } : place,
  );
}

const timeOf = (value: string) => value.slice(0, 5);
const minutesOf = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** The instant a slot on a date starts (Asia/Dhaka). */
export function slotStart(date: string, startTime: string): Date {
  return new Date(businessDateStart(date).getTime() + minutesOf(startTime) * 60_000);
}

/** Open slots for seven days from `from` (default today), with places left (ONL-02, ONL-20). */
export async function slots(
  branchId: string,
  from?: string,
  now = new Date(),
  database: DbOrTx = db,
): Promise<StoreSlotDto[]> {
  await assertOnlineBranch(branchId, database);
  const first = from ?? businessDateOf(now);
  const last = addBusinessDays(first, 6);
  const [rows, booked] = await Promise.all([
    storeRepository.slotsOf(database, branchId),
    storeRepository.slotBookings(database, branchId, first, last),
  ]);
  const result: StoreSlotDto[] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const date = addBusinessDays(first, offset);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    for (const row of rows.filter((slot) => slot.weekday === weekday)) {
      const closesAt = new Date(
        slotStart(date, row.startTime).getTime() - row.cutoffMinutes * 60_000,
      );
      if (closesAt <= now) continue;
      result.push({
        slotId: row.id,
        date,
        startTime: timeOf(row.startTime),
        endTime: timeOf(row.endTime),
        remaining: Math.max(0, row.capacity - (booked.get(`${row.id}@${date}`) ?? 0)),
        closesAt: closesAt.toISOString(),
      });
    }
  }
  return result;
}

export async function categories(): Promise<StoreCategoryDto[]> {
  const rows = await storeRepository.onlineCategories(db);
  const children = new Map<string | null, typeof rows>();
  for (const row of rows)
    children.set(row.parent_id, [...(children.get(row.parent_id) ?? []), row]);
  const counted = new Map<string, number>();
  const count = (id: string): number => {
    const known = counted.get(id);
    if (known !== undefined) return known;
    const row = rows.find((candidate) => candidate.id === id);
    const total =
      (row?.direct ?? 0) +
      (children.get(id) ?? []).reduce((sum, child) => sum + count(child.id), 0);
    counted.set(id, total);
    return total;
  };
  return rows
    .map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      imageUrl: mediaUrl(row.image_key),
      productCount: count(row.id),
    }))
    .filter((category) => category.productCount > 0);
}

/** A category and every category under it. */
async function categoryTree(categoryId: string): Promise<string[]> {
  const rows = await storeRepository.onlineCategories(db);
  const ids = [categoryId];
  for (let index = 0; index < ids.length; index += 1) {
    for (const row of rows) if (row.parent_id === ids[index]) ids.push(row.id);
  }
  return rows.some((row) => row.id === categoryId) ? ids : [];
}

// ---------------------------------------------------------------------------------------------
// Prices, offers and stock of a set of SKUs at a branch

export interface BranchOffer {
  readonly items: Map<string, PosCatalogItemDto>;
  readonly promotions: PricingPromotion[];
  readonly rules: PricingRules;
  readonly stock: Map<string, StoreStockDto & { readonly availableQty: number }>;
}

/** The shelf price: the branch's own, else the zone group's, else the base price. */
export function shelfPrice(item: PosCatalogItemDto): number {
  return item.branchPricePaisa ?? item.zonePricePaisa ?? item.basePricePaisa;
}

export async function branchOffer(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
  now = new Date(),
): Promise<BranchOffer> {
  const today = businessDateOf(now);
  const { items } = await snapshot.pricingItems(database, {
    branchId,
    variantIds,
    today,
    withStock: true,
  });
  const promotions = await snapshot.pricingPromotions(database, { branchId, now, until: now });
  const rules = await snapshot.pricingRules(database, { branchId, userId: null });
  const reserved = await storeRepository.reservedQty(database, branchId, variantIds);
  const buffer = await getSetting("online.stockBufferMilli", branchId, database);
  const low = await getSetting("online.lowStockMilli", branchId, database);
  const stock = new Map<string, StoreStockDto & { availableQty: number }>();
  for (const item of items) {
    const available = Math.max(
      0,
      Number(
        subtractPaisa(
          subtractPaisa(paisa(item.onHandMilli ?? 0), paisa(reserved.get(item.variantId) ?? 0)),
          paisa(buffer),
        ),
      ),
    );
    stock.set(item.variantId, {
      state: available <= 0 ? "out" : available <= low ? "low" : "in_stock",
      availableMilli: available > 0 && available <= low ? available : null,
      availableQty: available,
    });
  }
  return { items: new Map(items.map((item) => [item.variantId, item])), promotions, rules, stock };
}

/** Names of the promotions one unit of the SKU gets now. */
function offersFor(offer: BranchOffer, branchId: string, variantId: string, now: Date): string[] {
  const item = offer.items.get(variantId);
  if (!item || offer.promotions.length === 0) return [];
  try {
    const priced = priceCart(
      {
        branchId,
        channel: "online",
        at: now.toISOString(),
        lines: [{ id: newId(), variantId, qtyMilli: 1000 }],
      },
      { items: [...offer.items.values()], promotions: offer.promotions },
      offer.rules,
    );
    return priced.promotions.map((promotion) => promotion.name);
  } catch {
    return [];
  }
}

export function variantDto(
  offer: BranchOffer,
  variantId: string,
  attributes: Readonly<Record<string, string>> = {},
): StoreVariantDto | null {
  const item = offer.items.get(variantId);
  if (!item) return null;
  const stock = offer.stock.get(variantId) ?? { state: "out" as const, availableMilli: null };
  return {
    id: item.variantId,
    sku: item.sku,
    name: item.name,
    attributes,
    unitCode: item.unitCode,
    saleType: item.saleType,
    pricePaisa: shelfPrice(item),
    mrpPaisa: item.mrpPaisa,
    stock: { state: stock.state, availableMilli: stock.availableMilli },
    blockedReason: item.saleBlockedReason ?? null,
  };
}

/** The most products an offers list looks through at a branch (an upazila shop's range). */
const OFFER_SCAN_LIMIT = 5_000;
const OFFER_CARD_PRODUCTS = 8;

/** Online promotions a shopper sees as an offer now: no coupon, no card or wallet condition. */
function shopperPromotions(offer: BranchOffer, now: Date) {
  return offer.promotions
    .filter(
      (promotion) =>
        // No channels listed means every channel.
        (promotion.channels.length === 0 || promotion.channels.includes("online")) &&
        !promotion.couponOnly &&
        !promotion.tender &&
        isPromotionLive(promotion, now.getTime()),
    )
    .map((promotion) => ({
      promotion,
      targets: compileTargets(promotion.targets),
      exclusions: compileTargets(promotion.exclusions),
    }));
}

/**
 * APP-02 (D-262): the branch's online products on offer — an online promotion touches them now,
 * or their shelf price is below the MRP — in the list's own order, with each promotion's products.
 */
async function onOffer(filter: {
  branchId: string;
  categoryId?: string | undefined;
  q?: string | undefined;
  sort: "name" | "price" | "-price" | "newest";
}) {
  const { rows } = await storeRepository.onlineProducts(
    db,
    {
      branchId: filter.branchId,
      categoryIds: filter.categoryId ? await categoryTree(filter.categoryId) : undefined,
      q: filter.q,
      sort: filter.sort,
    },
    { limit: OFFER_SCAN_LIMIT, offset: 0 },
  );
  const now = new Date();
  const offer = await branchOffer(
    db,
    filter.branchId,
    rows.map((row) => row.default_variant_id),
    now,
  );
  const promotions = shopperPromotions(offer, now);
  const byPromotion = new Map<string, storeRepository.StoreProductRow[]>();
  const kept: storeRepository.StoreProductRow[] = [];
  for (const row of rows) {
    const item = offer.items.get(row.default_variant_id);
    if (!item) continue;
    let touched = item.mrpPaisa !== null && shelfPrice(item) < item.mrpPaisa;
    for (const { promotion, targets, exclusions } of promotions) {
      if (matchesTargets(item, exclusions)) continue;
      if (!promotion.appliesToAll && !matchesTargets(item, targets)) continue;
      touched = true;
      const list = byPromotion.get(promotion.id) ?? [];
      list.push(row);
      byPromotion.set(promotion.id, list);
    }
    if (touched) kept.push(row);
  }
  return { rows: kept, promotions, byPromotion };
}

/** APP-02 (D-262): the offers screen — the shopper-facing promotions running now online. */
export async function offers(branchId: string): Promise<StoreOfferDto[]> {
  await assertOnlineBranch(branchId);
  const { promotions, byPromotion } = await onOffer({ branchId, sort: "name" });
  const live = promotions.filter(({ promotion }) => byPromotion.has(promotion.id));
  const descriptions = await storeRepository.promotionDescriptions(
    db,
    live.map(({ promotion }) => promotion.id),
  );
  const result: StoreOfferDto[] = [];
  for (const { promotion } of live) {
    result.push({
      promotionId: promotion.id,
      name: promotion.name,
      description: descriptions.get(promotion.id) ?? null,
      endsAt: promotion.endsAt,
      products: await cardsOf(
        branchId,
        (byPromotion.get(promotion.id) ?? []).slice(0, OFFER_CARD_PRODUCTS),
      ),
    });
  }
  return result;
}

export async function products(query: {
  branchId: string;
  categoryId?: string | undefined;
  q?: string | undefined;
  sort: "name" | "price" | "-price" | "newest";
  onOffer?: boolean | undefined;
  page: number;
  pageSize: number;
}): Promise<{ rows: StoreProductCardDto[]; total: number }> {
  await assertOnlineBranch(query.branchId);
  if (query.onOffer) {
    const { rows } = await onOffer(query);
    const start = (query.page - 1) * query.pageSize;
    return {
      rows: await cardsOf(query.branchId, rows.slice(start, start + query.pageSize)),
      total: rows.length,
    };
  }
  const { rows, total } = await storeRepository.onlineProducts(
    db,
    {
      branchId: query.branchId,
      categoryIds: query.categoryId ? await categoryTree(query.categoryId) : undefined,
      q: query.q,
      sort: query.sort,
    },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { rows: await cardsOf(query.branchId, rows), total };
}

async function cardsOf(
  branchId: string,
  rows: readonly storeRepository.StoreProductRow[],
): Promise<StoreProductCardDto[]> {
  const now = new Date();
  const offer = await branchOffer(
    db,
    branchId,
    rows.map((row) => row.default_variant_id),
    now,
  );
  const cards: StoreProductCardDto[] = [];
  for (const row of rows) {
    const variant = variantDto(offer, row.default_variant_id);
    if (!variant) continue;
    cards.push({
      productId: row.product_id,
      slug: row.slug,
      name: row.name,
      imageUrl: showsImagesOnline(row.restricted_class as RestrictedClass | null)
        ? mediaUrl(row.image_key)
        : null,
      variantCount: row.variant_count,
      variant,
      offers: offersFor(offer, branchId, row.default_variant_id, now),
    });
  }
  return cards;
}

/** Cards for the given products at a branch, in the order given; ones not shown online skipped. */
export async function productCards(
  branchId: string,
  productIds: readonly string[],
): Promise<StoreProductCardDto[]> {
  if (productIds.length === 0) return [];
  const { rows } = await storeRepository.onlineProducts(
    db,
    { branchId, productIds, sort: "name" },
    { limit: productIds.length, offset: 0 },
  );
  const position = new Map(productIds.map((id, index) => [id, index]));
  const ordered = [...rows].sort(
    (a, b) => (position.get(a.product_id) ?? 0) - (position.get(b.product_id) ?? 0),
  );
  return cardsOf(branchId, ordered);
}

/**
 * ADS-01 (D-224): cards for the given products at a branch, in the order given, keeping those in
 * the category (or under it) and matching the search when given; ones not shown online skipped.
 */
export async function matchingCards(
  branchId: string,
  productIds: readonly string[],
  filter: { readonly categoryId?: string | undefined; readonly q?: string | undefined },
): Promise<StoreProductCardDto[]> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return [];
  const { rows } = await storeRepository.onlineProducts(
    db,
    {
      branchId,
      productIds: ids,
      categoryIds: filter.categoryId ? await categoryTree(filter.categoryId) : undefined,
      q: filter.q,
      sort: "name",
    },
    { limit: ids.length, offset: 0 },
  );
  const position = new Map(ids.map((id, index) => [id, index]));
  const ordered = [...rows].sort(
    (a, b) => (position.get(a.product_id) ?? 0) - (position.get(b.product_id) ?? 0),
  );
  return cardsOf(branchId, ordered);
}

export async function product(branchId: string, slug: string): Promise<StoreProductDto> {
  await assertOnlineBranch(branchId);
  const now = new Date();
  const { rows } = await storeRepository.onlineProducts(
    db,
    { branchId, slug, sort: "name" },
    { limit: 1, offset: 0 },
  );
  const row = rows[0];
  if (!row) throw notFound("Product");
  const variantIds = await storeRepository.activeVariantsOf(db, row.product_id);
  const [offer, facts, images] = await Promise.all([
    branchOffer(db, branchId, variantIds, now),
    storeRepository.variantFacts(db, variantIds),
    storeRepository.productImageKeys(db, row.product_id),
  ]);
  const variants = variantIds
    .map((id) => variantDto(offer, id, facts.get(id)?.attributes ?? {}))
    .filter((variant): variant is StoreVariantDto => variant !== null);
  const pictures = showsImagesOnline(row.restricted_class as RestrictedClass | null);
  return {
    productId: row.product_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    category: { id: row.category_id, name: row.category_name },
    brand: row.brand_id && row.brand_name ? { id: row.brand_id, name: row.brand_name } : null,
    images: pictures ? images.map((key) => `/api/v1/media/${key}`) : [],
    variants,
    offers: [...new Set(variantIds.flatMap((id) => offersFor(offer, branchId, id, now)))],
  };
}

/**
 * VAT-22: the VAT inside an order's delivery fee — the sale's delivery charge once packed, else
 * the fee at the business's standard rate (none when not VAT-registered).
 */
export async function deliveryVatOf(
  order: { deliveryFeePaisa: number; saleId: string | null; branchId: string },
  database: DbOrTx = db,
): Promise<{ deliveryVatRateBp: number; deliveryVatPaisa: number }> {
  if (order.deliveryFeePaisa <= 0) return { deliveryVatRateBp: 0, deliveryVatPaisa: 0 };
  if (order.saleId) {
    const charges = await database.execute<{ rate: number | null; vat: string }>(sql`
      select max(vat_rate_bp)::int as rate, coalesce(sum(vat_paisa), 0)::text as vat
      from sale_charges where sale_id = ${order.saleId} and type = 'delivery'`);
    const row = charges.rows[0];
    const vat = Number(row?.vat ?? 0);
    return { deliveryVatRateBp: vat > 0 ? (row?.rate ?? 0) : 0, deliveryVatPaisa: vat };
  }
  const shop = await findBusiness(database);
  // ORG-13: VAT on delivery follows the registration of the fulfilling branch's entity.
  const seller = await sellerIdentity(database, order.branchId);
  if (!shop || !seller.vatRegistered) return { deliveryVatRateBp: 0, deliveryVatPaisa: 0 };
  return {
    deliveryVatRateBp: shop.defaultVatRateBp,
    deliveryVatPaisa: Number(
      vatFromInclusive(paisa(order.deliveryFeePaisa), shop.defaultVatRateBp),
    ),
  };
}

/** More changed SKUs than this since the cursor: loading the catalogue again is cheaper. */
const CHANGES_RESYNC_AT = 5_000;

/**
 * APP-08 (D-264): the online catalogue's changes at a branch since the app's cursor, read from
 * the same versioned change feed the desktop tills use (with its safe horizon). Prices, MRP,
 * online visibility and stock levels move a variant; a catalogue-wide change (category, unit,
 * settings) asks for a full reload. Reservations by other shoppers are not in the feed; the
 * cart and checkout check stock again.
 */
export async function catalogChanges(query: {
  branchId: string;
  since: number;
  limit: number;
}): Promise<StoreCatalogChangesDto> {
  await assertOnlineBranch(query.branchId);
  await changesRepository.takeHorizonSample(db);
  const horizon = await changesRepository.safeHorizon(db);
  const resync = (): StoreCatalogChangesDto => ({
    fullResync: true,
    variants: [],
    removed: [],
    nextCursor: horizon,
    hasMore: false,
  });
  if (query.since === 0 || query.since > horizon) return resync();
  const rows =
    horizon > query.since
      ? await changesRepository.changedRows(db, {
          branchId: query.branchId,
          terminalId: "",
          since: query.since,
          horizon,
          limit: query.limit,
        })
      : [];
  if (rows.some((row) => row.kind === "catalog")) return resync();
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const keys = (kind: string) => page.filter((row) => row.kind === kind).map((row) => row.key);
  const variantIds = [
    ...new Set([
      ...keys("item"),
      ...keys("stock"),
      ...(await changesRepository.variantsOfProducts(db, keys("product"))),
    ]),
  ];
  if (variantIds.length > CHANGES_RESYNC_AT) return resync();
  const [offer, facts] = await Promise.all([
    branchOffer(db, query.branchId, variantIds),
    storeRepository.variantFacts(db, variantIds),
  ]);
  const variants: { productId: string; variant: StoreVariantDto }[] = [];
  const removed: string[] = [];
  for (const id of variantIds) {
    const fact = facts.get(id);
    const variant = fact?.isOnline ? variantDto(offer, id, fact.attributes) : null;
    if (!fact || !variant) removed.push(id);
    else variants.push({ productId: fact.productId, variant });
  }
  const last = page.at(-1);
  return {
    fullResync: false,
    variants,
    removed,
    nextCursor: hasMore && last ? last.version : Math.max(query.since, horizon),
    hasMore,
  };
}
