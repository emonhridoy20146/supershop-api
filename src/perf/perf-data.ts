/**
 * Load-test data (8.5, D-242): builds the scale the phase-8 load test runs at — branches, 20,000
 * SKUs, customers, opening stock and about a million sale lines over the past year — on a
 * database whose name ends in `_perf`, never anywhere else and never in production.
 *
 * Every row goes through the service a request would use (branches, catalog, customers, opening
 * stock, and sales with the injected clock of D-185), so ledgers, journals, audit, invoice chains
 * and number series are real. Run it again and it adds only what is missing.
 *
 *   pnpm perf:data [--branches 10] [--skus 20000] [--customers 50000] [--lines 1000000] [--days 365]
 */
import { randomInt } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  addBusinessDays,
  businessDateOf,
  businessDateStart,
  createBranchBodySchema,
  createCategoryBodySchema,
  createCustomerBodySchema,
  createProductBodySchema,
  createSaleBodySchema,
  openingStockLineSchema,
  paisa,
  percentOf,
  type PosCatalogDto,
  priceCart,
} from "@supershop/shared";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db } from "../db/client";
import {
  branches,
  categories,
  customers,
  products,
  roles,
  stockMovements,
  units,
  userRoles,
  users,
} from "../db/schema";
import { contextFor, ensurePastPartitions, ensureShift, seedCashier } from "../db/seed-history";
import { newId } from "../lib/ids";
import type { AuthedContext } from "../lib/request-context";
import { systemContext } from "../lib/request-context";
import { rebuildRange } from "../modules/analytics/analytics.service";
import { postOpeningStock } from "../modules/inventory/stock.service";
import { create as createBranch } from "../modules/org/branches.service";
import { create as createCategory } from "../modules/catalog/categories.service";
import { create as createProduct } from "../modules/catalog/products.service";
import { create as createCustomer } from "../modules/customers/customers.service";
import { customer as posCustomer, catalog as posCatalog } from "../modules/pos/pos.service";
import { create as createSale } from "../modules/sales/sales.service";
import { assertPerfDatabase } from "./guard";

export interface PerfDataOptions {
  readonly branches: number;
  readonly skus: number;
  readonly customers: number;
  readonly lines: number;
  readonly days: number;
  /** Sell only at these branch codes (several processes share the work); skips the rebuild. */
  readonly only?: readonly string[];
}

const DEFAULT_BRANCHES = 10;
const DEFAULT_SKUS = 20_000;
const DEFAULT_CUSTOMERS = 50_000;
const DEFAULT_LINES = 1_000_000;
const DEFAULT_DAYS = 365;

export const DEFAULT_PERF_DATA: PerfDataOptions = {
  branches: DEFAULT_BRANCHES,
  skus: DEFAULT_SKUS,
  customers: DEFAULT_CUSTOMERS,
  lines: DEFAULT_LINES,
  days: DEFAULT_DAYS,
};

const BRANCH_PREFIX = "PF";
const CODE_DIGITS = 2;
const ITEM_DIGITS = 5;
const PHONE_DIGITS = 8;
const PHONE_PREFIX = "017";
const ITEM_PREFIX = "Perf item";
const CUSTOMER_PREFIX = "Perf customer";
const CATEGORY_COUNT = 40;
/** Requests in flight at once while creating master data. */
const PARALLEL = 8;
/** Opening stock lines per document (the body allows 5,000). */
const OPENING_CHUNK = 1000;
const OPENING_UNITS = 500;
const MILLI = 1000;
const MIN_PRICE_PAISA = 1_000;
const MAX_PRICE_PAISA = 150_000;
/** Cost is 80 % of the selling price. */
const COST_SHARE_BP = 8000;
const VAT_ZERO_BP = 0;
const VAT_REDUCED_BP = 500;
const VAT_TRADE_BP = 750;
const VAT_MID_BP = 1000;
const VAT_STANDARD_BP = 1500;
const VAT_RATES_BP = [
  VAT_ZERO_BP,
  VAT_REDUCED_BP,
  VAT_TRADE_BP,
  VAT_MID_BP,
  VAT_STANDARD_BP,
] as const;
/** Lines on a bill: 1 to 9, five on average. */
const MIN_LINES = 1;
const MAX_LINES = 9;
const AVERAGE_LINES = 5;
const MAX_UNITS = 3;
/** One bill in five names a customer. */
const CUSTOMER_BILL_ODDS = 5;
const BILL_BATCH = 50;
const PROGRESS_EVERY = 2_000;
/** Bills are rung up between 09:00 and 21:00 Dhaka time. */
const OPEN_HOUR = 9;
const OPEN_HOURS = 12;
const HOUR_MS = 3_600_000;
const SECOND_MS = 1000;
/** Words in item names, so searches like "rice" or "soap" find many items, as in a real shop. */
const WORDS = [
  "rice",
  "lentil",
  "soybean oil",
  "mustard oil",
  "sugar",
  "salt",
  "flour",
  "atta",
  "tea",
  "coffee",
  "milk powder",
  "biscuit",
  "noodles",
  "soap",
  "shampoo",
  "detergent",
  "toothpaste",
  "spice mix",
  "chili powder",
  "turmeric",
  "juice",
  "water",
  "chips",
  "chocolate",
  "ghee",
  "honey",
  "dates",
  "vermicelli",
  "egg",
  "tissue",
] as const;

const pad = (value: number, digits: number): string => String(value).padStart(digits, "0");
const pick = <T>(list: readonly T[]): T => list[randomInt(list.length)] as T;
const chunks = <T>(list: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, index) =>
    list.slice(index * size, (index + 1) * size),
  );

/** Runs `work` over `items`, `size` at a time, one group after another. */
async function inGroups<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  return chunks(items, size).reduce<Promise<R[]>>(async (done, group) => {
    const before = await done;
    return [...before, ...(await Promise.all(group.map(work)))];
  }, Promise.resolve([]));
}

async function ownerContext(): Promise<AuthedContext> {
  const [owner] = await db
    .select({ user: users })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(roles.key, "owner"), eq(users.isActive, true)))
    .limit(1);
  if (!owner) throw new Error("Run pnpm db:seed on the perf database first (no owner)");
  const [first] = await db.select({ id: branches.id }).from(branches).limit(1);
  if (!first) throw new Error("Run pnpm db:seed on the perf database first (no branch)");
  return { ...(await contextFor(owner.user, first.id, "")), terminalId: null };
}

async function ensureBranches(context: AuthedContext, count: number) {
  const codes = Array.from(
    { length: count },
    (_, index) => `${BRANCH_PREFIX}${pad(index + 1, CODE_DIGITS)}`,
  );
  const existing = await db
    .select({ code: branches.code })
    .from(branches)
    .where(inArray(branches.code, codes));
  const have = new Set(existing.map((row) => row.code));
  await inGroups(
    codes.filter((code) => !have.has(code)),
    1,
    (code) =>
      createBranch(
        context,
        createBranchBodySchema.parse({ id: newId(), code, name: `Perf branch ${code}` }),
      ),
  );
  return db.select().from(branches).where(inArray(branches.code, codes)).orderBy(branches.code);
}

async function ensureCategories(context: AuthedContext): Promise<string[]> {
  const existing = await db
    .select({ id: categories.id })
    .from(categories)
    .where(like(categories.name, "Perf aisle %"));
  const missing = Array.from({ length: CATEGORY_COUNT - existing.length }, (_, index) =>
    pad(existing.length + index + 1, CODE_DIGITS),
  );
  const made = await inGroups(missing, 1, async (number) => {
    const body = createCategoryBodySchema.parse({ id: newId(), name: `Perf aisle ${number}` });
    return (await createCategory(context, body)).category.id;
  });
  return [...existing.map((row) => row.id), ...made];
}

async function ensureProducts(context: AuthedContext, count: number): Promise<void> {
  const [have] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(products)
    .where(like(products.name, `${ITEM_PREFIX} %`));
  const start = have?.count ?? 0;
  if (start >= count) return;
  const categoryIds = await ensureCategories(context);
  const [piece] = await db.select({ id: units.id }).from(units).where(eq(units.code, "pc"));
  if (!piece) throw new Error("Run pnpm db:seed on the perf database first (no pc unit)");
  const numbers = Array.from({ length: count - start }, (_, index) => start + index + 1);
  await inGroups(numbers, PARALLEL, async (number) => {
    const price = randomInt(MIN_PRICE_PAISA, MAX_PRICE_PAISA);
    const body = createProductBodySchema.parse({
      id: newId(),
      name: `${ITEM_PREFIX} ${pad(number, ITEM_DIGITS)} ${pick(WORDS)}`,
      categoryId: pick(categoryIds),
      baseUnitId: piece.id,
      saleType: "piece",
      vatRateBp: pick(VAT_RATES_BP),
      isOnline: number % CUSTOMER_BILL_ODDS === 0,
      variants: [
        {
          id: newId(),
          name: "Default",
          pricePaisa: price,
          mrpPaisa: price,
          isDefault: true,
          barcodes: [{ generate: true, isPrimary: true }],
        },
      ],
    });
    await createProduct(context, body);
    if (number % PROGRESS_EVERY === 0) console.warn(`products: ${String(number)}`);
  });
}

async function ensureCustomers(context: AuthedContext, count: number): Promise<string[]> {
  const [have] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(customers)
    .where(like(customers.name, `${CUSTOMER_PREFIX} %`));
  const start = have?.count ?? 0;
  const numbers = Array.from(
    { length: Math.max(0, count - start) },
    (_, index) => start + index + 1,
  );
  await inGroups(numbers, PARALLEL, async (number) => {
    const body = createCustomerBodySchema.parse({
      id: newId(),
      name: `${CUSTOMER_PREFIX} ${pad(number, ITEM_DIGITS)}`,
      phone: `${PHONE_PREFIX}${pad(number, PHONE_DIGITS)}`,
    });
    await createCustomer(context, body);
    if (number % PROGRESS_EVERY === 0) console.warn(`customers: ${String(number)}`);
  });
  const rows = await db
    .select({ id: customers.id })
    .from(customers)
    .where(like(customers.name, `${CUSTOMER_PREFIX} %`));
  return rows.map((row) => row.id);
}

/** Opening stock for every item, the day before the first bill, once per branch. */
async function ensureOpeningStock(
  context: AuthedContext,
  items: PosCatalogDto["items"],
  businessDate: string,
): Promise<void> {
  const [opened] = await db
    .select({ id: stockMovements.id })
    .from(stockMovements)
    .where(
      and(eq(stockMovements.branchId, context.branchId ?? ""), eq(stockMovements.type, "opening")),
    )
    .limit(1);
  if (opened) return;
  await inGroups(chunks(items, OPENING_CHUNK), 1, (group) =>
    postOpeningStock(context, {
      id: newId(),
      businessDate,
      lines: group.map((item) =>
        openingStockLineSchema.parse({
          variantId: item.variantId,
          qtyMilli: OPENING_UNITS * MILLI,
          unitCostPaisa: percentOf(paisa(item.basePricePaisa), COST_SHARE_BP),
        }),
      ),
    }),
  );
}

interface Counter {
  readonly context: AuthedContext;
  readonly shop: PosCatalogDto;
  readonly customerIds: readonly string[];
  readonly firstDay: string;
  readonly billsPerDay: number;
}

async function sellOne(counter: Counter, billIndex: number): Promise<number> {
  const { context, shop } = counter;
  const day = addBusinessDays(counter.firstDay, Math.floor(billIndex / counter.billsPerDay));
  const slot = (billIndex % counter.billsPerDay) / counter.billsPerDay;
  const soldAt = new Date(
    businessDateStart(day).getTime() +
      OPEN_HOUR * HOUR_MS +
      Math.floor(slot * OPEN_HOURS * HOUR_MS) +
      randomInt(SECOND_MS),
  );
  const chosen = Array.from({ length: randomInt(MIN_LINES, MAX_LINES + 1) }, () =>
    pick(shop.items),
  );
  const items = [...new Map(chosen.map((item) => [item.variantId, item])).values()];
  const lines = items.map((item) => ({
    id: newId(),
    variantId: item.variantId,
    qtyMilli: randomInt(1, MAX_UNITS + 1) * MILLI,
  }));
  const customerId =
    randomInt(CUSTOMER_BILL_ODDS) === 0 && counter.customerIds.length > 0
      ? pick(counter.customerIds)
      : null;
  const priced = priceCart(
    {
      branchId: context.branchId ?? "",
      channel: "pos",
      at: soldAt.toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    {
      items,
      promotions: shop.promotions,
      coupons: [],
      customer: customerId ? await posCustomer(context, customerId) : null,
    },
    shop.rules,
  );
  const body = createSaleBodySchema.parse({
    id: newId(),
    customerId,
    lines,
    payments: [{ method: "cash", amountPaisa: priced.totals.cashTotalPaisa }],
    couponCodes: [],
    expectedTotalPaisa: priced.totals.cashTotalPaisa,
  });
  await createSale(context, body, { now: soldAt });
  return lines.length;
}

/** Sells bills one after another until the branch's seed counter has `target` lines. */
async function sellUntil(counter: Counter, billIndex: number, lines: number, target: number) {
  if (lines >= target) return { bills: billIndex, lines };
  const indexes = Array.from({ length: BILL_BATCH }, (_, offset) => billIndex + offset);
  const sold = await indexes.reduce<Promise<number>>(
    async (sum, index) => (await sum) + (await sellOne(counter, index)),
    Promise.resolve(0),
  );
  const next = billIndex + BILL_BATCH;
  if (Math.floor(next / PROGRESS_EVERY) > Math.floor(billIndex / PROGRESS_EVERY)) {
    console.warn(
      `${counter.context.branchId ?? ""}: ${String(next)} bills, ${String(lines + sold)} lines`,
    );
  }
  return sellUntil(counter, next, lines + sold, target);
}

async function sellAtBranch(
  branch: typeof branches.$inferSelect,
  options: PerfDataOptions,
  customerIds: readonly string[],
  owner: AuthedContext,
) {
  const { user, terminal } = await seedCashier(branch.id, branch.code);
  const cashier = await contextFor(user, branch.id, terminal.id);
  await ensureShift(cashier, terminal.id);
  const shop = await posCatalog(cashier);
  const firstDay = addBusinessDays(businessDateOf(new Date()), -options.days);
  await ensureOpeningStock(
    { ...owner, branchId: branch.id },
    shop.items,
    addBusinessDays(firstDay, -1),
  );
  const done = await db.execute<{ bills: number; lines: number }>(sql`
    select count(distinct s.id)::int as bills, count(si.id)::int as lines
    from sales s join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
    where s.cashier_id = ${user.id}`);
  const target = Math.ceil(options.lines / options.branches);
  const billsPerDay = Math.ceil(target / AVERAGE_LINES / options.days);
  return sellUntil(
    { context: cashier, shop, customerIds, firstDay, billsPerDay },
    done.rows[0]?.bills ?? 0,
    done.rows[0]?.lines ?? 0,
    target,
  );
}

export async function buildPerfData(options: PerfDataOptions = DEFAULT_PERF_DATA) {
  const database = await assertPerfDatabase();
  const owner = await ownerContext();
  await ensurePastPartitions(options.days + 1);
  const perfBranches = await ensureBranches(owner, options.branches);
  await ensureProducts(owner, options.skus);
  const customerIds = await ensureCustomers(owner, options.customers);
  const selling = options.only
    ? perfBranches.filter((branch) => options.only?.includes(branch.code))
    : perfBranches;
  const sold = await Promise.all(
    selling.map((branch) => sellAtBranch(branch, options, customerIds, owner)),
  );
  const today = businessDateOf(new Date());
  if (!options.only) {
    await rebuildRange(systemContext("perf:data"), {
      from: addBusinessDays(today, -options.days - 1),
      to: today,
    });
  }
  return {
    database,
    branches: perfBranches.length,
    bills: sold.reduce((sum, branch) => sum + branch.bills, 0),
    lines: sold.reduce((sum, branch) => sum + branch.lines, 0),
  };
}

function argument(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? Number(process.argv[index + 1]) : fallback;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

async function main(): Promise<void> {
  const onlyIndex = process.argv.indexOf("--only");
  const onlyCodes =
    onlyIndex >= 0 ? (process.argv[onlyIndex + 1] ?? "").toUpperCase().split(",") : null;
  try {
    const result = await buildPerfData({
      branches: argument("branches", DEFAULT_PERF_DATA.branches),
      skus: argument("skus", DEFAULT_PERF_DATA.skus),
      customers: argument("customers", DEFAULT_PERF_DATA.customers),
      lines: argument("lines", DEFAULT_PERF_DATA.lines),
      days: argument("days", DEFAULT_PERF_DATA.days),
      ...(onlyCodes ? { only: onlyCodes } : {}),
    });
    console.warn(JSON.stringify(result));
    process.exit(0);
  } catch (error: unknown) {
    console.error("perf:data failed:", error);
    process.exit(1);
  }
}

if (invokedDirectly) await main();
