/**
 * Pull (docs/08 §4, D-252): the change feed a desktop counter reads every 60 seconds and right
 * after a sign-in. Rows are returned up to the safe horizon only, in version order, paged; the
 * counter applies a page in one SQLite transaction and stores `nextSince`. Each changed row is
 * turned into what the counter keeps — priced catalog items from the same snapshot builder the
 * web POS and the sale service use, customers, users with their PIN verifier, stock, promotions —
 * so the counter needs no business rule of its own to read them.
 */
import {
  addPaisa,
  fiscalYearOf,
  paisa,
  subtractPaisa,
  type PosCatalogItemDto,
  type PricingPromotion,
  type SyncCatalogPageDto,
  type SyncChangesDto,
  type SyncCouponRow,
  type SyncCustomerRow,
  type SyncMetaDto,
  type SyncUserRow,
} from "@supershop/shared";
import { db } from "../../db/client";
import { heldCreditOf } from "../credit/credit-ledger.repository";
import * as customersRepository from "../customers/customers.repository";
import * as storeCredit from "../customers/store-credit.service";
import { loyaltyMembers } from "../messaging/consents.service";
import * as seriesRepository from "../org/number-series.repository";
import {
  displaySettings,
  getSetting,
  paymentSettings,
  receiptSettings,
} from "../org/settings.service";
import * as snapshotRepository from "../pos/snapshot.repository";
import * as snapshot from "../pos/snapshot.service";
import { receiptHeader } from "../sales/receipts.service";
import { loadAccess } from "../users/access.service";
import * as changesRepository from "./changes.repository";
import type { DeviceContext } from "./device";

const DAY_MS = 86_400_000;
/** One page in fifty also trims the horizon samples. */
const PRUNE_EVERY = 50;
let pulls = 0;

export async function changes(
  device: DeviceContext,
  query: { since: number; limit: number; catalogDay?: string | undefined },
  now: Date = new Date(),
): Promise<SyncChangesDto> {
  await changesRepository.takeHorizonSample(db);
  if (++pulls % PRUNE_EVERY === 0) await changesRepository.pruneHorizonSamples(db);
  const horizon = await changesRepository.safeHorizon(db);
  const businessDate = snapshot.todayOf(now);
  const minAppVersion = await minVersion();

  const rows =
    horizon > query.since
      ? await changesRepository.changedRows(db, {
          branchId: device.branchId,
          terminalId: device.terminalId,
          since: query.since,
          horizon,
          limit: query.limit,
        })
      : [];
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const last = page.at(-1);
  const nextSince = hasMore && last ? last.version : Math.max(query.since, horizon);

  const keys = (kind: string) => [
    ...new Set(page.filter((row) => row.kind === kind).map((row) => row.key)),
  ];
  const first = query.since === 0;
  const variantIds = new Set([
    ...keys("item"),
    ...(await changesRepository.variantsOfProducts(db, keys("product"))),
  ]);
  const customerIds = new Set([
    ...keys("customer"),
    ...(await changesRepository.customersOfGroups(db, keys("group"))),
  ]);
  const userIds = new Set([
    ...keys("user"),
    ...(await changesRepository.usersOfRoles(db, keys("role"))),
  ]);

  const items = await catalogItems(device.branchId, [...variantIds], businessDate);
  const sellable = new Set(items.map((item) => item.variantId));
  const metaChanged = first || keys("meta").length > 0;
  const promotionsChanged = first || keys("promotion").length > 0 || keys("coupon").length > 0;
  const catalogRefresh =
    !first &&
    (keys("catalog").length > 0 ||
      (query.catalogDay !== undefined && query.catalogDay !== businessDate));

  return {
    since: query.since,
    nextSince,
    hasMore,
    serverTime: now.toISOString(),
    businessDate,
    catalogRefresh,
    meta: metaChanged ? await meta(device, minAppVersion) : null,
    items,
    removedItems: [...variantIds].filter((id) => !sellable.has(id)),
    promotions: promotionsChanged ? await promotions(device.branchId, now) : null,
    coupons: await coupons(keys("coupon")),
    customers: await customerRows(device.branchId, [...customerIds], businessDate),
    users: await userRows(device.branchId, [...userIds]),
    stock: await changesRepository.stockOf(db, device.branchId, keys("stock")),
    minAppVersion,
  };
}

/** `GET /sync/catalog`: the whole catalog again, paged by variant id (a new day, a setting). */
export async function catalogPage(
  device: DeviceContext,
  query: { after?: string | undefined; limit: number },
  now: Date = new Date(),
): Promise<SyncCatalogPageDto> {
  const businessDate = snapshot.todayOf(now);
  const ids = await changesRepository.variantIdsPage(db, query.after ?? null, query.limit);
  const items = await catalogItems(device.branchId, ids, businessDate);
  const lastId = ids.at(-1);
  return {
    businessDate,
    meta: query.after === undefined ? await meta(device, await minVersion()) : null,
    items,
    promotions: await promotions(device.branchId, now),
    nextAfter: ids.length === query.limit && lastId ? lastId : null,
  };
}

async function minVersion(): Promise<string | null> {
  const value = await getSetting("pos.desktopMinAppVersion");
  return value === "" ? null : value;
}

async function catalogItems(
  branchId: string,
  variantIds: readonly string[],
  today: string,
): Promise<PosCatalogItemDto[]> {
  if (variantIds.length === 0) return [];
  const { items } = await snapshot.pricingItems(db, {
    branchId,
    variantIds,
    today,
    withStock: false,
  });
  return items;
}

async function promotions(branchId: string, now: Date): Promise<PricingPromotion[]> {
  return snapshot.pricingPromotions(db, {
    branchId,
    now,
    until: new Date(now.getTime() + snapshot.PROMOTION_LOOKAHEAD_DAYS * DAY_MS),
  });
}

async function coupons(codes: readonly string[]): Promise<SyncCouponRow[]> {
  if (codes.length === 0) return [];
  const rows = await changesRepository.couponRows(db, codes);
  const priced = await snapshot.pricingCoupons(db, codes, null);
  return rows.map((row) => ({
    code: row.code,
    live: row.live,
    customerId: row.customer_id,
    maxUsesPerCustomer: row.max_uses_per_customer,
    coupon: row.live ? (priced.find((coupon) => coupon.code === row.code) ?? null) : null,
    version: Number(row.sync_version),
  }));
}

export async function meta(
  device: DeviceContext,
  minAppVersion: string | null,
): Promise<SyncMetaDto> {
  const branchId = device.branchId;
  const series = await seriesRepository.terminalSaleSeries(db, {
    branchId,
    terminalId: device.terminalId,
  });
  const startMonth = await seriesRepository.fiscalYearStartMonth(db);
  const nextByFiscalYear: Record<string, number> = {};
  for (const counter of series?.counters ?? []) {
    const startsOn = `${String(counter.fiscalYear).padStart(4, "0")}-${String(startMonth).padStart(2, "0")}-01`;
    nextByFiscalYear[fiscalYearOf(startsOn, startMonth).code] = Number(counter.nextNumber);
  }
  const header = await receiptHeader(db, branchId);
  return {
    branch: {
      id: branchId,
      code: device.branchCode,
      name: device.branchName,
      address: header.branch.address,
      phone: header.branch.phone,
    },
    terminal: { id: device.terminalId, code: device.terminalCode, name: device.terminalName },
    header,
    rules: await snapshot.pricingRules(db, { branchId, userId: null }),
    payments: await paymentSettings(branchId),
    receipt: await receiptSettings(branchId),
    display: await displaySettings(branchId),
    scaleFormats: [
      {
        prefix: await getSetting("pos.scaleBarcodePrefix", branchId),
        valueKind: await getSetting("pos.scaleBarcodeValue", branchId),
      },
    ],
    changeCredit: {
      enabled: await getSetting("pos.changeCreditEnabled", branchId),
      maxPaisa: await getSetting("pos.changeCreditMaxPaisa", branchId),
    },
    invoiceSeries: {
      prefix: series?.prefix ?? "",
      branchCode: device.branchCode,
      terminalCode: device.terminalCode,
      padding: series?.padding ?? 6,
      fiscalYearStartMonth: startMonth,
      nextByFiscalYear,
    },
    offlineCreditCapPaisa: await getSetting("credit.offlineCapPaisa"),
    offlineMaxAgeHours: await getSetting("sales.offlineMaxAgeHours", branchId),
    idleLockMinutes: await getSetting("pos.desktopIdleLockMinutes", branchId),
    minAppVersion,
  };
}

async function userRows(branchId: string, ids: readonly string[]): Promise<SyncUserRow[]> {
  const rows = await changesRepository.staffRows(db, ids, branchId);
  const result: SyncUserRow[] = [];
  for (const row of rows) {
    const version = Number(row.sync_version);
    const access = await loadAccess({ id: row.id, type: "staff", syncVersion: version });
    const rules = await snapshot.pricingRules(db, { branchId, userId: row.id });
    const atBranch =
      row.at_branch && (access.branchIds === "all" || access.branchIds.has(branchId));
    result.push({
      id: row.id,
      name: row.name,
      username: row.username,
      isActive: row.is_active,
      atBranch,
      roleKeys: access.roles.map((role) => role.key),
      roleNames: access.roles.map((role) => role.name),
      permissions: [...access.permissions].sort(),
      discountLimits: rules.discountLimits,
      // 06 §11: only the PIN verifier of the branch's own users reaches the counter.
      pinVerifier: atBranch && row.is_active ? row.pin_hash : null,
      cardVerifier: atBranch && row.is_active ? row.card_hash : null,
      version,
    });
  }
  return result;
}

async function customerRows(
  branchId: string,
  ids: readonly string[],
  today: string,
): Promise<SyncCustomerRow[]> {
  if (ids.length === 0) return [];
  const people = await customersRepository.findCustomers(db, ids);
  const members = await loyaltyMembers(db, ids);
  const consentRequired = await getSetting("loyalty.consentRequired");
  const result: SyncCustomerRow[] = [];
  for (const person of people) {
    const facts = await snapshotRepository.customerFacts(db, person.id);
    const groupName = person.groupId ? await groupNameOf(person.groupId) : null;
    const hasCredit = facts?.creditStatus !== null && facts?.creditStatus !== undefined;
    const held = hasCredit ? await heldCreditOf(db, person.id) : 0;
    const usableHere =
      (!facts?.creditBranchIds ||
        facts.creditBranchIds.length === 0 ||
        facts.creditBranchIds.includes(branchId)) &&
      (!facts?.creditChannels || facts.creditChannels.includes("pos"));
    const limit = Number(facts?.creditLimitPaisa ?? 0);
    const balance = Number(facts?.creditBalancePaisa ?? 0);
    const tierHeld =
      facts?.tierId != null &&
      facts.tierActive === true &&
      facts.tierValidUntil != null &&
      facts.tierValidUntil >= today;
    const groupActive = facts?.groupId != null && facts.groupActive === true;
    result.push({
      id: person.id,
      code: person.code,
      name: person.name,
      phone: person.phone,
      email: person.email,
      isActive: person.isActive,
      groupId: person.groupId,
      groupName,
      pointsBalance: facts?.pointsBalance ?? 0,
      storeCreditPaisa: await storeCredit.balanceOf(db, person.id),
      pricing: {
        groupId: groupActive ? (facts?.groupId ?? null) : null,
        groupDiscountBp: groupActive ? (facts?.groupDiscountBp ?? null) : null,
        tierId: tierHeld ? (facts?.tierId ?? null) : null,
        earnMultiplierBp: tierHeld ? (facts?.tierEarnMultiplierBp ?? null) : null,
        earnsPoints: !consentRequired || members.has(person.id),
        priceListId:
          facts?.priceListId && facts.businessStatus === "active"
            ? await snapshotRepository.livePriceList(db, facts.priceListId, today)
            : null,
      },
      credit:
        hasCredit && facts?.creditStatus
          ? {
              status: facts.creditStatus,
              limitPaisa: limit,
              balancePaisa: balance,
              heldPaisa: held,
              availablePaisa:
                facts.creditStatus === "active" && usableHere
                  ? Math.max(0, subtractPaisa(paisa(limit), addPaisa(paisa(balance), paisa(held))))
                  : 0,
              overdue: await customersRepository.isOverdue(db, person.id),
              usableHere,
            }
          : null,
      version: Number(person.syncVersion),
    });
  }
  return result;
}

const groupNames = new Map<string, { name: string; at: number }>();
async function groupNameOf(groupId: string): Promise<string | null> {
  const cached = groupNames.get(groupId);
  if (cached && Date.now() - cached.at < 60_000) return cached.name;
  const name = await customersRepository.groupName(db, groupId);
  if (name !== null) groupNames.set(groupId, { name, at: Date.now() });
  return name;
}
