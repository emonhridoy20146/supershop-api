/**
 * Development and test only (D-185): writes past days of completed cash sales so demand
 * forecasts, reorder suggestions and the reporting store have history — e.g. for the phase-7
 * exit check, whose e2e can only post sales dated now. Every bill goes through the normal sale
 * service (pricing, numbering, stock ledger, cash, journals, audit) with an injected clock; no
 * route can do this. Refuses to run with NODE_ENV=production.
 *
 *   pnpm db:seed:history --branch MAIN --days 56 [--skus SKU1,SKU2] [--per-day 2]
 *
 * It sells as a dedicated "History seed" cashier (one per branch) on its own counter (code `HSC`) of the branch,
 * so no real counter or person is touched; that counter's shift stays open. Each run adds sales.
 * Afterwards it rebuilds the reporting store for the range and runs the branch's demand forecast.
 *
 * `--credit-customer <phone|id> [--credit-bills 3]` (CRD-23 e2e): the first bill of each of the
 * first few seeded days in the previous calendar month goes on that customer's credit account
 * (it must have an active one), so a monthly consolidated invoice can be issued for that month.
 */
import { pathToFileURL } from "node:url";
import {
  addBusinessDays,
  businessDateOf,
  businessDateStart,
  createSaleBodySchema,
  type PosCatalogDto,
  priceCart,
} from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import { env } from "../config/env";
import { newId } from "../lib/ids";
import type { AuthedContext } from "../lib/request-context";
import { systemContext } from "../lib/request-context";
import { rebuildRange } from "../modules/analytics/analytics.service";
import { runForecasts } from "../modules/forecasting/forecasting.service";
import { customer as posCustomer, catalog as posCatalog } from "../modules/pos/pos.service";
import { pricingPromotions } from "../modules/pos/snapshot.service";
import { create as createSale } from "../modules/sales/sales.service";
import { open as openShift } from "../modules/shifts/shifts.service";
import { loadAccess } from "../modules/users/access.service";
import { db } from "./client";
import { PARTITIONED_TABLES } from "./partitioned-tables";
import {
  branches,
  creditAccounts,
  customers,
  roles,
  shifts,
  terminals,
  userBranches,
  userRoles,
  users,
} from "./schema";
import { seedNumberSeries } from "./seed";
import { phoneHash } from "../modules/customers/sealed";

/** One seed cashier per branch: a cashier holds one open shift at a time. */
const SEED_USERNAME = "history-seed";
/**
 * The seed counter of the branch. ("HIST" was the counter of the earlier shared seed cashier,
 * whose shift may still be open there; the per-branch cashier never uses it.)
 */
const SEED_TERMINAL = "HSC";
const MAX_DAYS = 400;
const DEFAULT_DAYS = 56;
const DEFAULT_PER_DAY = 2;
const DEFAULT_SKUS = 5;
const DAYS_PER_MONTH = 28;
const MONTHS_AHEAD = 3;
/** Bills are rung up from 10:00 Dhaka time, an hour apart. */
const FIRST_HOUR = 10;
const HOUR_MS = 3_600_000;
const UNIT_MILLI = 1000;
/** Quantity follows the weekday (busier towards the weekend), so forecasts see a pattern. */
const WEEKDAY_UNITS = [3, 1, 1, 2, 2, 3, 4] as const;
const WEEK = WEEKDAY_UNITS.length;
const DEFAULT_CREDIT_BILLS = 3;
const YEAR_MONTH_LENGTH = 7;

export interface HistoryOptions {
  readonly branch: string;
  readonly days: number;
  readonly skus?: readonly string[];
  readonly perDay?: number;
  readonly now?: Date;
  /** A customer (id or phone) with an active credit account: bills of last month on credit. */
  readonly creditCustomer?: string;
  /** How many credit bills (default 3). */
  readonly creditBills?: number;
}

export interface HistoryResult {
  readonly branchId: string;
  readonly from: string;
  readonly to: string;
  readonly sales: number;
  /** Bills put on the credit customer's account, all in the previous month. */
  readonly creditSales: number;
  readonly variants: number;
  readonly forecastVariants: number;
}

async function findBranch(codeOrId: string) {
  const isId = /^[0-9a-f-]{36}$/i.test(codeOrId); // a UUID, else a branch code
  const [row] = await db
    .select()
    .from(branches)
    .where(isId ? eq(branches.id, codeOrId) : eq(branches.code, codeOrId.toUpperCase()));
  if (!row?.isActive) throw new Error(`No active branch ${codeOrId}`);
  return row;
}

/** The seed cashier and its counter in the branch, created once. */
export async function seedCashier(branchId: string, branchCode: string) {
  const username = `${SEED_USERNAME}-${branchCode.toLowerCase()}`;
  return db.transaction(async (tx) => {
    const [cashierRole] = await tx.select().from(roles).where(eq(roles.key, "cashier"));
    if (!cashierRole) throw new Error("Run pnpm db:seed first (no cashier role)");
    const [existing] = await tx.select().from(users).where(eq(users.username, username));
    const user =
      existing ??
      (
        await tx
          .insert(users)
          .values({ id: newId(), type: "staff", name: "History seed", username })
          .returning()
      )[0];
    if (!user) throw new Error("Could not create the seed cashier");
    if (!existing) await tx.insert(userRoles).values({ userId: user.id, roleId: cashierRole.id });
    await tx.insert(userBranches).values({ userId: user.id, branchId }).onConflictDoNothing();
    const [counter] = await tx
      .select()
      .from(terminals)
      .where(and(eq(terminals.branchId, branchId), eq(terminals.code, SEED_TERMINAL)));
    const terminal =
      counter ??
      (
        await tx
          .insert(terminals)
          .values({
            id: newId(),
            branchId,
            code: SEED_TERMINAL,
            name: "History seed",
            type: "web",
          })
          .returning()
      )[0];
    if (!terminal) throw new Error("Could not create the seed counter");
    if (!counter) await seedNumberSeries(tx, branchId, terminal.id);
    return { user, terminal };
  });
}

export async function contextFor(
  user: typeof users.$inferSelect,
  branchId: string,
  terminalId: string,
): Promise<AuthedContext> {
  const access = await loadAccess(user);
  return {
    requestId: newId(),
    ip: null,
    userAgent: "seed-history",
    branchId,
    terminalId,
    actor: {
      id: user.id,
      type: "staff",
      name: user.name,
      roleKeys: access.roles.map((role) => role.key),
      permissions: access.permissions,
      isOwner: access.isOwner,
      branchIds: access.branchIds,
      sessionId: newId(),
    },
  };
}

export async function ensureShift(context: AuthedContext, terminalId: string): Promise<void> {
  const [open] = await db
    .select({ id: shifts.id, cashierId: shifts.cashierId })
    .from(shifts)
    .where(and(eq(shifts.terminalId, terminalId), eq(shifts.status, "open")));
  if (open?.cashierId === context.actor.id) return;
  if (open) throw new Error("The seed counter has another cashier's shift open; close it first");
  await openShift(context, {
    id: newId(),
    terminalId,
    openingFloatPaisa: 0,
    floatDenominations: null,
    note: "History seed (development only)",
  });
}

/** The credit customer (merged customers resolve to the survivor); it needs an active account. */
async function creditCustomerId(idOrPhone: string): Promise<string> {
  const isId = /^[0-9a-f-]{36}$/i.test(idOrPhone); // a UUID, else a phone number
  const [row] = await db
    .select({ id: customers.id, mergedIntoId: customers.mergedIntoId })
    .from(customers)
    .where(isId ? eq(customers.id, idOrPhone) : eq(customers.phoneHash, phoneHash(idOrPhone)));
  const id = row?.mergedIntoId ?? row?.id;
  if (!id) throw new Error(`No customer ${idOrPhone}`);
  const [account] = await db
    .select({ status: creditAccounts.status })
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, id));
  if (account?.status !== "active")
    throw new Error("The credit customer has no active credit account");
  return id;
}

/** The variants to sell: the SKUs asked for, else the first few sellable ones of the shop. */
function pickItems(items: PosCatalogDto["items"], skus: readonly string[] | undefined) {
  if (skus && skus.length > 0) {
    const wanted = new Set(skus.map((sku) => sku.toUpperCase()));
    const found = items.filter((item) => wanted.has(item.sku.toUpperCase()));
    if (found.length !== wanted.size) throw new Error("Some SKUs are not sold at this branch");
    return found;
  }
  return items.filter((item) => item.saleType === "piece").slice(0, DEFAULT_SKUS);
}

/** Monthly partitions covering the past `days` (one table at a time: in parallel it deadlocks). */
export async function ensurePastPartitions(days: number): Promise<void> {
  await PARTITIONED_TABLES.reduce<Promise<unknown>>(async (previous, table) => {
    await previous;
    return db.execute(
      sql`select ensure_monthly_partitions(${table}::regclass,
        ${Math.ceil(days / DAYS_PER_MONTH) + 1}, ${MONTHS_AHEAD})`,
    );
  }, Promise.resolve());
}

export async function seedHistory(options: HistoryOptions): Promise<HistoryResult> {
  if (env.NODE_ENV === "production") {
    throw new Error("seed:history is for development and tests; it never runs in production");
  }
  if (!Number.isInteger(options.days) || options.days < 1 || options.days > MAX_DAYS) {
    throw new Error(`--days must be 1…${String(MAX_DAYS)}`);
  }
  const perDay = options.perDay ?? DEFAULT_PER_DAY;
  const branch = await findBranch(options.branch);
  const now = options.now ?? new Date();
  const today = businessDateOf(now);
  const from = addBusinessDays(today, -options.days);
  const to = addBusinessDays(today, -1);
  await ensurePastPartitions(options.days);
  const { user, terminal } = await seedCashier(branch.id, branch.code);
  const context = await contextFor(user, branch.id, terminal.id);
  await ensureShift(context, terminal.id);
  const shop = await posCatalog(context);
  const items = pickItems(shop.items, options.skus);
  if (items.length === 0) throw new Error("The branch has nothing to sell");

  const days = Array.from({ length: options.days }, (_, index) => addBusinessDays(from, index));
  const creditCustomer = options.creditCustomer
    ? await creditCustomerId(options.creditCustomer)
    : null;
  const lastMonth = addBusinessDays(`${today.slice(0, YEAR_MONTH_LENGTH)}-01`, -1).slice(
    0,
    YEAR_MONTH_LENGTH,
  );
  const creditDays = new Set(
    creditCustomer
      ? days
          .filter((day) => day.startsWith(lastMonth))
          .slice(0, options.creditBills ?? DEFAULT_CREDIT_BILLS)
      : [],
  );
  if (creditCustomer && creditDays.size === 0) {
    throw new Error("No seeded day falls in the previous month: seed more --days");
  }
  const sold = await days.reduce<Promise<number>>(async (counted, day) => {
    const total = await counted;
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const bills = Array.from({ length: perDay }, (_, bill) => bill);
    const made = await bills.reduce<Promise<number>>(async (soFar, bill) => {
      const before = await soFar;
      const soldAt = new Date(businessDateStart(day).getTime() + (FIRST_HOUR + bill) * HOUR_MS);
      const lines = items.map((item) => ({
        id: newId(),
        variantId: item.variantId,
        qtyMilli: (WEEKDAY_UNITS[weekday % WEEK] ?? 1) * UNIT_MILLI,
      }));
      const onCredit = bill === 0 && creditDays.has(day) ? creditCustomer : null;
      // The promotions of that moment, as the sale service prices a back-dated bill: one that
      // has ended since still applied then.
      const promotions = await pricingPromotions(db, {
        branchId: branch.id,
        now: soldAt,
        until: soldAt,
        customerId: onCredit,
      });
      const priced = priceCart(
        {
          branchId: branch.id,
          channel: "pos",
          at: soldAt.toISOString(),
          customerId: onCredit,
          lines,
          payments: [],
          couponCodes: [],
        },
        {
          items: shop.items,
          promotions,
          coupons: [],
          customer: onCredit ? await posCustomer(context, onCredit) : null,
        },
        shop.rules,
      );
      const body = createSaleBodySchema.parse({
        id: newId(),
        customerId: onCredit,
        lines,
        payments: [{ method: onCredit ? "credit" : "cash", amountPaisa: priced.totals.totalPaisa }],
        couponCodes: [],
        expectedTotalPaisa: priced.totals.totalPaisa,
      });
      await createSale(context, body, { now: soldAt });
      return before + 1;
    }, Promise.resolve(0));
    return total + made;
  }, Promise.resolve(0));

  await rebuildRange(systemContext("seed:history"), { from, to });
  const forecast = await runForecasts([branch.id]);
  return {
    branchId: branch.id,
    from,
    to,
    sales: sold,
    creditSales: creditDays.size,
    variants: items.length,
    forecastVariants: forecast.variants,
  };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const branch = argument("branch");
  if (!branch) {
    console.error(
      "Usage: pnpm db:seed:history --branch <code|id> [--days 56] [--skus A,B] [--per-day 2] [--credit-customer <phone|id>] [--credit-bills 3]",
    );
    process.exit(1);
  }
  const skus = argument("skus")
    ?.split(",")
    .map((sku) => sku.trim())
    .filter(Boolean);
  seedHistory({
    branch,
    days: Number(argument("days") ?? DEFAULT_DAYS),
    perDay: Number(argument("per-day") ?? DEFAULT_PER_DAY),
    ...(skus ? { skus } : {}),
    ...(argument("credit-customer") ? { creditCustomer: argument("credit-customer") ?? "" } : {}),
    ...(argument("credit-bills") ? { creditBills: Number(argument("credit-bills")) } : {}),
  }).then(
    (result) => {
      console.warn(JSON.stringify(result));
      process.exit(0);
    },
    (error: unknown) => {
      console.error("seed:history failed:", error);
      process.exit(1);
    },
  );
}
