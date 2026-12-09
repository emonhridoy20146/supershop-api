/**
 * Development only (D-248): a small, realistic shop to try the system on a laptop. It adds
 * aisles and about fifty everyday products (packed goods by the piece; rice, lentils, potatoes
 * and onions by weight), opening stock, a few dozen customers, a manager and a cashier who can
 * sign in, and some weeks of past cash bills. The bills are rung up by the history-seed cashier
 * on its own counter (D-185), so the seeded web till W1 stays free for the person trying it.
 *
 *   pnpm db:seed:demo [--branch MN] [--days 60] [--bills 20]
 *
 * Every row goes through the service a request would use, so stock, cash, journals, VAT and audit
 * are real. Run it again and it adds only what is missing (past bills only when none exist yet).
 * The demo staff password is SEED_DEMO_PASSWORD, or one generated and printed once; both must
 * change it at first sign-in. Their till PINs are generated and printed once. Refuses production.
 */
import { randomInt } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  addBusinessDays,
  businessDateOf,
  businessDateStart,
  createCategoryBodySchema,
  createCustomerBodySchema,
  createProductBodySchema,
  createSaleBodySchema,
  createUserBodySchema,
  isWeakPin,
  openingStockLineSchema,
  paisa,
  passwordSchema,
  percentOf,
  type PosCatalogDto,
  priceCart,
} from "@supershop/shared";
import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { env } from "../config/env";
import { newId } from "../lib/ids";
import { generatePassword } from "../lib/password";
import type { AuthedContext } from "../lib/request-context";
import { systemContext } from "../lib/request-context";
import { rebuildRange } from "../modules/analytics/analytics.service";
import { create as createCategory } from "../modules/catalog/categories.service";
import { create as createProduct } from "../modules/catalog/products.service";
import { create as createCustomer } from "../modules/customers/customers.service";
import { phoneHash } from "../modules/customers/sealed";
import { runForecasts } from "../modules/forecasting/forecasting.service";
import { postOpeningStock } from "../modules/inventory/stock.service";
import { customer as posCustomer, catalog as posCatalog } from "../modules/pos/pos.service";
import { pricingPromotions } from "../modules/pos/snapshot.service";
import { create as createSale } from "../modules/sales/sales.service";
import { create as createUser, setPin } from "../modules/users/users.service";
import { db } from "./client";
import {
  branches,
  categories,
  customers,
  products,
  roles,
  sales,
  stockMovements,
  units,
  userRoles,
  users,
} from "./schema";
import demoShop from "./demo-shop.json";
import { contextFor, ensurePastPartitions, ensureShift, seedCashier } from "./seed-history";

const DEFAULT_DAYS = 60;
const MAX_DAYS = 180;
const DEFAULT_BILLS = 20;
const MAX_BILLS = 200;
const MILLI = 1000;
/** Opening stock: enough for the past bills and weeks of trying the till. */
const OPENING_UNITS = 600;
/** Cost is 80 % of the selling price (basis points). */
const COST_SHARE_BP = 8000;
/** Supershop sales VAT on packed goods; rice, lentils and fresh produce are exempt. */
const PACKED_VAT_BP = 500;
const MIN_LINES = 1;
const MAX_LINES = 6;
const MAX_PIECES = 3;
/** Loose goods are weighed in 50 g steps between 250 g and 3 kg. */
const WEIGHT_STEP_MILLI = 50;
const MIN_WEIGHT_STEPS = 5;
const MAX_WEIGHT_STEPS = 60;
/** One bill in four is for a known customer. */
const CUSTOMER_ODDS = 4;
/** Fridays and Saturdays are busier (Sunday = 0). */
const FRIDAY = 5;
const SATURDAY = 6;
const BUSY_DAYS: ReadonlySet<number> = new Set([FRIDAY, SATURDAY]);
const BUSY_EXTRA_SHARE = 2;
const OPEN_HOUR = 9;
const OPEN_HOURS = 12;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const PIN_MIN = 1000;
const PIN_MAX = 10_000;
/** Width of the name and role columns in the printed sign-ins. */
const COLUMN = 8;

/** One product of the demo shop (src/db/demo-shop.json). */
const demoItemSchema = z.strictObject({
  name: z.string().min(1),
  aisle: z.string().min(1),
  /** Packed goods by the piece, loose goods by the kilogram. */
  unit: z.enum(["pc", "kg"]),
  /** VAT-inclusive price in paisa: per piece, or per kilogram. */
  price: z.int().positive(),
  /** Printed MRP for packed goods; null for loose goods and eggs. */
  mrp: z.int().positive().nullable(),
  /** Rice, lentils, flour, milk, eggs and fresh produce carry no VAT. */
  exempt: z.boolean(),
});

const demoShopSchema = z.strictObject({
  _note: z.string(),
  items: z.array(demoItemSchema).min(1),
  customers: z.array(z.string().min(1)).min(1),
});

const DEMO_SHOP = demoShopSchema.parse(demoShop);
export const DEMO_ITEMS = DEMO_SHOP.items;
/** Made-up customers; their numbers are in the 01300 range, which is not issued to people. */
export const DEMO_CUSTOMERS = DEMO_SHOP.customers;
const DEMO_PHONE_PREFIX = "0130000";
const PHONE_SUFFIX_DIGITS = 4;
const demoPhone = (index: number) =>
  `${DEMO_PHONE_PREFIX}${String(index + 1).padStart(PHONE_SUFFIX_DIGITS, "0")}`;

interface DemoStaff {
  readonly username: string;
  readonly name: string;
  readonly roleKey: "manager" | "cashier";
  /** Managers confirm sign-in with an SMS code, so they need a mobile number (D-228). */
  readonly phone: string | null;
}

export const DEMO_STAFF: readonly DemoStaff[] = [
  { username: "manager", name: "Demo Manager", roleKey: "manager", phone: "01300009001" },
  { username: "cashier", name: "Demo Cashier", roleKey: "cashier", phone: null },
];

export interface DemoOptions {
  readonly branch: string;
  readonly days: number;
  readonly billsPerDay: number;
  /** The staff password; null = generate one (printed once). */
  readonly staffPassword: string | null;
  readonly now?: Date;
}

export interface DemoStaffLogin {
  readonly username: string;
  readonly role: string;
  /** Present only when the account was created in this run. */
  readonly password: string | null;
  readonly pin: string | null;
}

export interface DemoResult {
  readonly products: number;
  readonly customers: number;
  readonly staff: readonly DemoStaffLogin[];
  readonly bills: number;
  readonly from: string | null;
  readonly to: string | null;
}

const pick = <T>(list: readonly T[]): T => {
  const chosen = list[randomInt(list.length)];
  if (chosen === undefined) throw new Error("Nothing to pick from");
  return chosen;
};

async function inTurn<T, R>(list: readonly T[], work: (entry: T) => Promise<R>): Promise<R[]> {
  return list.reduce<Promise<R[]>>(
    async (done, entry) => [...(await done), await work(entry)],
    Promise.resolve([]),
  );
}

async function ownerContext(branchCode: string): Promise<AuthedContext> {
  const [owner] = await db
    .select({ user: users })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(roles.key, "owner"), eq(users.isActive, true)))
    .limit(1);
  if (!owner) throw new Error("Run pnpm db:seed first (no owner)");
  const branch = await findBranch(branchCode);
  return { ...(await contextFor(owner.user, branch.id, "")), terminalId: null };
}

async function findBranch(code: string) {
  const [branch] = await db.select().from(branches).where(eq(branches.code, code.toUpperCase()));
  if (!branch?.isActive) throw new Error(`No active branch ${code}; run pnpm db:seed first`);
  return branch;
}

async function ensureAisles(owner: AuthedContext): Promise<Map<string, string>> {
  const names = [...new Set(DEMO_ITEMS.map((entry) => entry.aisle))];
  const existing = await db.select({ id: categories.id, name: categories.name }).from(categories);
  const byName = new Map(existing.map((row) => [row.name, row.id]));
  await inTurn(
    names.filter((name) => !byName.has(name)),
    async (name) => {
      const made = await createCategory(
        owner,
        createCategoryBodySchema.parse({ id: newId(), name }),
      );
      byName.set(name, made.category.id);
    },
  );
  return byName;
}

async function ensureProducts(owner: AuthedContext): Promise<number> {
  const aisles = await ensureAisles(owner);
  const unitRows = await db.select({ id: units.id, code: units.code }).from(units);
  const unitIds = new Map(unitRows.map((row) => [row.code, row.id]));
  const existing = await db.select({ name: products.name }).from(products);
  const have = new Set(existing.map((row) => row.name));
  const missing = DEMO_ITEMS.filter((entry) => !have.has(entry.name));
  await inTurn(missing, async (entry) => {
    const baseUnitId = unitIds.get(entry.unit);
    const categoryId = aisles.get(entry.aisle);
    if (!baseUnitId || !categoryId) throw new Error("Run pnpm db:seed first (units missing)");
    const body = createProductBodySchema.parse({
      id: newId(),
      name: entry.name,
      categoryId,
      baseUnitId,
      saleType: entry.unit === "kg" ? "weight" : "piece",
      vatRateBp: entry.exempt ? 0 : PACKED_VAT_BP,
      vatExempt: entry.exempt,
      isOnline: true,
      variants: [
        {
          id: newId(),
          // A product with one variant names it after itself, as the product form does, so the
          // till and receipts show "Sugar 1 kg", not "Default".
          name: entry.name,
          pricePaisa: entry.price,
          mrpPaisa: entry.mrp,
          isDefault: true,
          barcodes: entry.unit === "pc" ? [{ generate: true, isPrimary: true }] : [],
        },
      ],
    });
    await createProduct(owner, body);
  });
  return missing.length;
}

async function ensureCustomers(owner: AuthedContext): Promise<string[]> {
  const phones = DEMO_CUSTOMERS.map((_, index) => demoPhone(index));
  const ids = await inTurn(
    DEMO_CUSTOMERS.map((name, index) => ({ name, phone: phones[index] ?? "" })),
    async ({ name, phone }) => {
      const [found] = await db
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.phoneHash, phoneHash(phone)));
      if (found) return { id: found.id, created: false };
      const body = createCustomerBodySchema.parse({ id: newId(), name, phone });
      await createCustomer(owner, body);
      return { id: body.id, created: true };
    },
  );
  return ids.map((entry) => entry.id);
}

function newPin(): string {
  const pin = String(randomInt(PIN_MIN, PIN_MAX));
  return isWeakPin(pin) ? newPin() : pin;
}

async function ensureStaff(
  owner: AuthedContext,
  branchId: string,
  password: string,
): Promise<DemoStaffLogin[]> {
  return inTurn(DEMO_STAFF, async (person) => {
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, person.username));
    if (existing)
      return { username: person.username, role: person.roleKey, password: null, pin: null };
    const [role] = await db
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.key, person.roleKey));
    if (!role) throw new Error(`Run pnpm db:seed first (no ${person.roleKey} role)`);
    const body = createUserBodySchema.parse({
      id: newId(),
      name: person.name,
      phone: person.phone,
      username: person.username,
      roleIds: [role.id],
      branchIds: [branchId],
      password,
    });
    await createUser(owner, body);
    const pin = newPin();
    await setPin(owner, body.id, pin);
    return { username: person.username, role: person.roleKey, password, pin };
  });
}

/** The demo products as the branch's till sees them (never anything else the database holds). */
async function demoItemsOf(shop: PosCatalogDto): Promise<PosCatalogDto> {
  const rows = await db
    .select({ id: products.id })
    .from(products)
    .where(
      inArray(
        products.name,
        DEMO_ITEMS.map((entry) => entry.name),
      ),
    );
  const ids = new Set(rows.map((row) => row.id));
  return { ...shop, items: shop.items.filter((entry) => ids.has(entry.productId)) };
}

/** Opening stock for every demo product of the branch, the day before the first past bill. */
async function ensureOpeningStock(
  owner: AuthedContext,
  items: PosCatalogDto["items"],
  businessDate: string,
): Promise<void> {
  const [opened] = await db
    .select({ id: stockMovements.id })
    .from(stockMovements)
    .where(
      and(eq(stockMovements.branchId, owner.branchId ?? ""), eq(stockMovements.type, "opening")),
    )
    .limit(1);
  if (opened) return;
  await postOpeningStock(owner, {
    id: newId(),
    businessDate,
    lines: items.map((entry) =>
      openingStockLineSchema.parse({
        variantId: entry.variantId,
        qtyMilli: OPENING_UNITS * MILLI,
        unitCostPaisa: percentOf(paisa(entry.basePricePaisa), COST_SHARE_BP),
      }),
    ),
  });
}

function quantity(entry: PosCatalogDto["items"][number]): number {
  return entry.saleType === "piece"
    ? randomInt(1, MAX_PIECES + 1) * MILLI
    : randomInt(MIN_WEIGHT_STEPS, MAX_WEIGHT_STEPS + 1) * WEIGHT_STEP_MILLI;
}

interface Till {
  readonly context: AuthedContext;
  readonly shop: PosCatalogDto;
  readonly customerIds: readonly string[];
}

async function ringBill(till: Till, soldAt: Date): Promise<void> {
  const { context, shop } = till;
  const chosen = Array.from({ length: randomInt(MIN_LINES, MAX_LINES + 1) }, () =>
    pick(shop.items),
  );
  const items = [...new Map(chosen.map((entry) => [entry.variantId, entry])).values()];
  const lines = items.map((entry) => ({
    id: newId(),
    variantId: entry.variantId,
    qtyMilli: quantity(entry),
  }));
  const customerId =
    randomInt(CUSTOMER_ODDS) === 0 && till.customerIds.length > 0 ? pick(till.customerIds) : null;
  const branchId = context.branchId ?? "";
  const promotions = await pricingPromotions(db, {
    branchId,
    now: soldAt,
    until: soldAt,
    customerId,
  });
  const priced = priceCart(
    {
      branchId,
      channel: "pos",
      at: soldAt.toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    {
      items: shop.items,
      promotions,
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
}

/** Bills of one day, spread over opening hours; busier on Fridays and Saturdays. */
async function ringDay(till: Till, day: string, billsPerDay: number): Promise<number> {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const bills = BUSY_DAYS.has(weekday)
    ? billsPerDay + Math.floor(billsPerDay / BUSY_EXTRA_SHARE)
    : billsPerDay;
  const opening = businessDateStart(day).getTime() + OPEN_HOUR * HOUR_MS;
  const gap = Math.floor((OPEN_HOURS * HOUR_MS) / bills);
  await inTurn(
    Array.from({ length: bills }, (_, index) => index),
    (index) => ringBill(till, new Date(opening + index * gap + randomInt(gap - MINUTE_MS))),
  );
  return bills;
}

export async function seedDemo(options: DemoOptions): Promise<DemoResult> {
  if (env.NODE_ENV === "production") {
    throw new Error("seed:demo is for trying the system; it never runs in production");
  }
  if (!Number.isInteger(options.days) || options.days < 1 || options.days > MAX_DAYS) {
    throw new Error(`--days must be 1…${String(MAX_DAYS)}`);
  }
  if (
    !Number.isInteger(options.billsPerDay) ||
    options.billsPerDay < 1 ||
    options.billsPerDay > MAX_BILLS
  ) {
    throw new Error(`--bills must be 1…${String(MAX_BILLS)}`);
  }
  const password = options.staffPassword ?? generatePassword();
  const owner = await ownerContext(options.branch);
  const branchId = owner.branchId ?? "";
  const added = await ensureProducts(owner);
  const customerIds = await ensureCustomers(owner);
  const staff = await ensureStaff(owner, branchId, password);

  const branch = await findBranch(options.branch);
  const { user, terminal } = await seedCashier(branchId, branch.code);
  const cashier = await contextFor(user, branchId, terminal.id);
  const shop = await demoItemsOf(await posCatalog(cashier));
  const today = businessDateOf(options.now ?? new Date());
  const from = addBusinessDays(today, -options.days);
  const to = addBusinessDays(today, -1);
  await ensurePastPartitions(options.days + 1);
  await ensureOpeningStock(owner, shop.items, addBusinessDays(from, -1));

  const [rung] = await db.select({ n: count() }).from(sales).where(eq(sales.cashierId, user.id));
  if ((rung?.n ?? 0) > 0) {
    return {
      products: added,
      customers: customerIds.length,
      staff,
      bills: 0,
      from: null,
      to: null,
    };
  }
  await ensureShift(cashier, terminal.id);
  const till: Till = { context: cashier, shop, customerIds };
  const days = Array.from({ length: options.days }, (_, index) => addBusinessDays(from, index));
  const perDay = await inTurn(days, (day) => ringDay(till, day, options.billsPerDay));
  await rebuildRange(systemContext("seed:demo"), { from, to });
  await runForecasts([branchId]);
  return {
    products: added,
    customers: customerIds.length,
    staff,
    bills: perDay.reduce((sum, bills) => sum + bills, 0),
    from,
    to,
  };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function staffPasswordFromEnv(): string | null {
  const value = process.env.SEED_DEMO_PASSWORD;
  if (!value) return null;
  const parsed = passwordSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`SEED_DEMO_PASSWORD: ${parsed.error.issues[0]?.message ?? "not allowed"}`);
  }
  return parsed.data;
}

function printLogins(staff: readonly DemoStaffLogin[]): void {
  const fresh = staff.filter((person) => person.password !== null);
  if (fresh.length === 0) return;
  console.warn("\nDemo staff (shown once; each must choose a new password at first sign-in):");
  fresh.forEach((person) =>
    console.warn(
      `  ${person.username.padEnd(COLUMN)} role ${person.role.padEnd(COLUMN)} password ${person.password ?? ""}   till PIN ${person.pin ?? ""}`,
    ),
  );
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

async function main(): Promise<void> {
  try {
    const result = await seedDemo({
      branch: argument("branch") ?? process.env.SEED_BRANCH_CODE ?? "MN",
      days: Number(argument("days") ?? DEFAULT_DAYS),
      billsPerDay: Number(argument("bills") ?? DEFAULT_BILLS),
      staffPassword: staffPasswordFromEnv(),
    });
    console.warn("Demo data ready:", {
      productsAdded: result.products,
      customers: result.customers,
      pastBills: result.bills,
      from: result.from,
      to: result.to,
    });
    printLogins(result.staff);
    process.exit(0);
  } catch (error: unknown) {
    console.error("seed:demo failed:", error);
    process.exit(1);
  }
}

if (invokedDirectly) await main();
