/**
 * Load test (8.5, D-242): drives a running API on the `_perf` database (built by `pnpm
 * perf:data`) with a mix of staff reads, reports and real POS bills from many sessions at
 * once, and reports p50/p95/p99 per endpoint against the 01 §5 targets: p95 under 300 ms for
 * normal endpoints while reports run beside them; a bill posted (payment to receipt) under 1 s.
 *
 *   pnpm build && DATABASE_URL=…/supershop_perf node dist/server.js        (the API under test)
 *   DATABASE_URL=…/supershop_perf pnpm perf:load [--url http://localhost:4000] [--seconds 60]
 *     [--workers 16] [--rate 30] [--out result.json]
 *
 * The sessions it signs in with are made directly in the perf database and revoked at the end.
 * Exit code 1 when a target is missed or a request fails.
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createSaleBodySchema, type PosCatalogDto, priceCart } from "@supershop/shared";
import { and, eq, isNull, like, sql } from "drizzle-orm";
import { db } from "../db/client";
import { branches, roles, sessions, settings, terminals, userRoles, users } from "../db/schema";
import { newId } from "../lib/ids";
import { hashSessionToken, newSessionToken } from "../modules/auth/session-tokens";
import { assertPerfDatabase } from "./guard";
import { openPhone } from "../modules/customers/sealed";

const DEFAULT_URL = "http://localhost:4000";
const DEFAULT_SECONDS = 60;
const DEFAULT_WORKERS = 16;
/** Staff sessions the reads rotate over: the API allows 600 requests a minute per session. */
const STAFF_SESSIONS = 64;
/**
 * Staff users those sessions belong to: customer search allows 30 a user per 5 minutes (anti-
 * scraping), so the searches of a busy shop come from many people, as they do at the counters.
 */
const STAFF_USERS = 64;
const SAMPLE_SIZE = 300;
const PAGE_SIZE = 50;
const SESSION_HOURS = 2;
const SESSION_IDLE_MINUTES = 120;
const HOUR_MS = 3_600_000;
const SECOND_MS = 1000;
const MILLI = 1000;
const REPORT_DAYS = 30;
const DAY_MS = 86_400_000;
const DATE_LENGTH = 10;
const MAX_BILL_LINES = 6;
const PERCENTILE_50 = 0.5;
const PERCENTILE_95 = 0.95;
const PERCENTILE_99 = 0.99;
/** 01 §5: p95 of normal endpoints. */
const NORMAL_BUDGET_MS = 300;
/** 01 §5: payment to receipt start. */
const BILL_BUDGET_MS = 1000;
const HTTP_OK_MAX = 299;
const HTTP_TOO_MANY = 429;
const ITEM_PREFIX = "Perf item";
const CUSTOMER_PREFIX = "Perf customer";
const SEARCH_WORDS = ["rice", "oil", "soap", "tea", "biscuit", "flour"] as const;
/** How often each request comes up in the mix, roughly as staff use the system. */
const WEIGHT = { rare: 1, low: 2, some: 3, often: 4, more: 5, most: 6 } as const;
const PRODUCT_PAGES = 100;
/** Customer searches type a name prefix such as "Perf customer 0123". */
const CUSTOMER_SEARCH_SPREAD = 500;
const ERROR_TEXT_LENGTH = 300;
const NAME_WIDTH = 30;
const KIND_WIDTH = 6;
const COUNT_WIDTH = 6;
const JSON_INDENT = 2;

type EndpointClass = "normal" | "report" | "bill";

interface Call {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly token: string;
  readonly branchId?: string;
  readonly body?: unknown;
}

interface Scenario {
  readonly name: string;
  readonly kind: EndpointClass;
  readonly weight: number;
  /** Null when the scenario cannot run now (every till is mid-bill). */
  readonly call: () => Call | null;
  /** Called once the request has answered. */
  readonly done?: (call: Call) => void;
}

interface Fixtures {
  readonly staffTokens: readonly string[];
  readonly branchIds: readonly string[];
  readonly productIds: readonly string[];
  readonly variantIds: readonly string[];
  readonly customerIds: readonly string[];
  readonly customerPhones: readonly string[];
  readonly saleIds: readonly string[];
  readonly reportKeys: readonly string[];
  readonly tills: readonly Till[];
}

interface Till {
  readonly branchId: string;
  readonly token: string;
  readonly catalog: PosCatalogDto;
}

/** A statement from `pg_stat_statements` (D-242: the slow-query log the indexes come from). */
export type SlowStatement = {
  readonly calls: number;
  readonly meanMs: number;
  readonly totalMs: number;
  readonly rows: number;
  readonly query: string;
};

/** Statements kept in the report, slowest on average first. */
const SLOW_STATEMENTS = 25;
const QUERY_TEXT_LENGTH = 400;

/** Clears the statement statistics so the report covers this run only (needs the extension). */
async function resetStatements(): Promise<boolean> {
  try {
    await db.execute(sql`select pg_stat_statements_reset()`);
    return true;
  } catch {
    console.warn("pg_stat_statements is not available: no slow-statement report (see D-242)");
    return false;
  }
}

export async function slowStatements(): Promise<SlowStatement[]> {
  const result = await db.execute<SlowStatement>(sql`
    select calls::int as calls, round(mean_exec_time::numeric, 1)::float8 as "meanMs",
      round(total_exec_time::numeric)::float8 as "totalMs", rows::int as rows,
      left(regexp_replace(query, '\\s+', ' ', 'g'), ${QUERY_TEXT_LENGTH}) as query
    from pg_stat_statements
    where dbid = (select oid from pg_database where datname = current_database())
    order by mean_exec_time desc limit ${SLOW_STATEMENTS}`);
  return result.rows;
}

export interface EndpointResult {
  readonly name: string;
  readonly kind: EndpointClass;
  readonly count: number;
  readonly errors: number;
  /** Answers the rate limiter refused (429): rule 23 limits stay on, so they are not timed. */
  readonly limited: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly budgetMs: number | null;
  readonly ok: boolean;
}

const pick = <T>(list: readonly T[]): T => {
  const item = list[Math.floor(Math.random() * list.length)];
  if (item === undefined) throw new Error("perf:load has an empty sample; run pnpm perf:data");
  return item;
};
const isoDay = (offsetDays: number): string =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, DATE_LENGTH);

async function newSession(userId: string, terminalId: string | null): Promise<string> {
  const token = newSessionToken();
  await db.insert(sessions).values({
    id: newId(),
    userId,
    tokenHash: hashSessionToken(token),
    client: "web",
    terminalId,
    userAgent: "perf:load",
    idleTimeoutMinutes: SESSION_IDLE_MINUTES,
    expiresAt: new Date(Date.now() + SESSION_HOURS * HOUR_MS),
  });
  return token;
}

/** The perf staff users (made once, owners so they see every branch). */
async function perfStaff(ownerRoleId: string): Promise<string[]> {
  const rows = Array.from({ length: STAFF_USERS }, (_, index) => ({
    id: newId(),
    type: "staff" as const,
    name: `Perf load ${String(index + 1).padStart(2, "0")}`,
    username: `perf-load-${String(index + 1).padStart(2, "0")}`,
  }));
  await db.insert(users).values(rows).onConflictDoNothing({ target: users.username });
  const made = await db
    .select({ id: users.id })
    .from(users)
    .where(like(users.username, "perf-load-%"));
  await db
    .insert(userRoles)
    .values(made.map((user) => ({ userId: user.id, roleId: ownerRoleId })))
    .onConflictDoNothing();
  return made.map((user) => user.id);
}

/** The shop search reads the storefront of the perf branches: they sell online. */
async function sellOnline(branchIds: readonly string[]): Promise<void> {
  await db
    .insert(settings)
    .values(
      branchIds.map((branchId) => ({
        id: newId(),
        scope: "branch" as const,
        branchId,
        key: "online.enabled",
        value: true,
      })),
    )
    .onConflictDoUpdate({
      target: [settings.scope, settings.branchId, settings.key],
      set: { value: true, updatedAt: new Date() },
    });
}

async function ids(query: ReturnType<typeof sql>): Promise<string[]> {
  const result = await db.execute<{ value: string }>(query);
  return result.rows.map((row) => row.value);
}

async function request(
  baseUrl: string,
  call: Call,
): Promise<{ status: number; ms: number; json: unknown }> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/v1${call.path}`, {
    method: call.method,
    headers: {
      Authorization: `Bearer ${call.token}`,
      ...(call.branchId ? { "X-Branch-Id": call.branchId } : {}),
      ...(call.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  });
  const text = await response.text();
  const ms = performance.now() - started;
  const json: unknown = text.length > 0 && text.startsWith("{") ? JSON.parse(text) : null;
  return { status: response.status, ms, json };
}

function dataOf<T>(json: unknown): T {
  if (typeof json !== "object" || json === null || !("data" in json)) {
    throw new Error("perf:load: unexpected answer from the API");
  }
  return json.data as T;
}

async function loadFixtures(baseUrl: string): Promise<Fixtures> {
  const [owner] = await db
    .select({ id: users.id, roleId: roles.id })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(roles.key, "owner"), eq(users.isActive, true)))
    .limit(1);
  if (!owner) throw new Error("No owner in the perf database; run pnpm db:seed and pnpm perf:data");
  const staff = await perfStaff(owner.roleId);
  const staffTokens = await Promise.all(
    Array.from({ length: STAFF_SESSIONS }, (_, index) =>
      newSession(staff[index % staff.length] ?? owner.id, null),
    ),
  );
  const perfBranches = await db
    .select({ id: branches.id, code: branches.code })
    .from(branches)
    .where(like(branches.code, "PF%"));
  const branchIds = perfBranches.map((branch) => branch.id);
  await sellOnline(branchIds);
  const tills = await Promise.all(
    perfBranches.map(async (branch): Promise<Till> => {
      const [counter] = await db
        .select({ terminalId: terminals.id, cashierId: users.id })
        .from(terminals)
        .innerJoin(users, eq(users.username, `history-seed-${branch.code.toLowerCase()}`))
        .where(and(eq(terminals.branchId, branch.id), eq(terminals.code, "HSC")));
      if (!counter)
        throw new Error(`Branch ${branch.code} has no seed counter; run pnpm perf:data`);
      const token = await newSession(counter.cashierId, counter.terminalId);
      const answer = await request(baseUrl, {
        method: "GET",
        path: "/pos/catalog",
        token,
        branchId: branch.id,
      });
      return { branchId: branch.id, token, catalog: dataOf<PosCatalogDto>(answer.json) };
    }),
  );
  const reports = await request(baseUrl, {
    method: "GET",
    path: "/reports",
    token: pick(staffTokens),
  });
  const reportKeys = dataOf<{ key: string }[]>(reports.json)
    .map((report) => report.key)
    .filter((key) => key.startsWith("sales"));
  return {
    staffTokens,
    branchIds,
    tills,
    reportKeys,
    productIds: await ids(sql`select id::text as value from products
      where name like ${`${ITEM_PREFIX} %`} order by random() limit ${SAMPLE_SIZE}`),
    variantIds:
      await ids(sql`select v.id::text as value from variants v join products p on p.id = v.product_id
      where p.name like ${`${ITEM_PREFIX} %`} order by random() limit ${SAMPLE_SIZE}`),
    customerIds: await ids(sql`select id::text as value from customers
      where name like ${`${CUSTOMER_PREFIX} %`} order by random() limit ${SAMPLE_SIZE}`),
    // Sealed numbers (CUS-12, D-244), opened here to ask for them by number.
    customerPhones: (
      await ids(sql`select phone_enc as value from customers
      where name like ${`${CUSTOMER_PREFIX} %`} and phone_enc is not null
      order by random() limit ${SAMPLE_SIZE}`)
    ).flatMap((sealed) => openPhone(sealed) ?? []),
    saleIds: await ids(sql`select id::text as value from sales
      where branch_id in (select id from branches where code like 'PF%') order by random() limit ${SAMPLE_SIZE}`),
  };
}

function billCall(till: Till): Call {
  const items = Array.from({ length: 1 + Math.floor(Math.random() * MAX_BILL_LINES) }, () =>
    pick(till.catalog.items),
  );
  const unique = [...new Map(items.map((item) => [item.variantId, item])).values()];
  const lines = unique.map((item) => ({ id: newId(), variantId: item.variantId, qtyMilli: MILLI }));
  const priced = priceCart(
    {
      branchId: till.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: null,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: unique, promotions: till.catalog.promotions, coupons: [], customer: null },
    till.catalog.rules,
  );
  const body = createSaleBodySchema.parse({
    id: newId(),
    customerId: null,
    lines,
    payments: [{ method: "cash", amountPaisa: priced.totals.cashTotalPaisa }],
    couponCodes: [],
    expectedTotalPaisa: priced.totals.cashTotalPaisa,
  });
  return { method: "POST", path: "/sales", token: till.token, branchId: till.branchId, body };
}

function scenarios(f: Fixtures): Scenario[] {
  // A till rings one bill at a time, as at a real counter: a busy till is not picked again.
  const freeTills = [...f.tills];
  const takeTill = (): Till | undefined =>
    freeTills.splice(Math.floor(Math.random() * freeTills.length), 1)[0];
  const tillOf = new Map<string, Till>(f.tills.map((till) => [till.token, till]));
  const staff = (path: string, branchId?: string): Call => ({
    method: "GET",
    path,
    token: pick(f.staffTokens),
    ...(branchId ? { branchId } : {}),
  });
  const page = `pageSize=${String(PAGE_SIZE)}`;
  const range = `from=${isoDay(-REPORT_DAYS)}&to=${isoDay(0)}`;
  return [
    {
      name: "products search",
      kind: "normal",
      weight: WEIGHT.most,
      call: () => staff(`/products?q=${pick(SEARCH_WORDS)}&${page}`),
    },
    {
      name: "products list",
      kind: "normal",
      weight: WEIGHT.some,
      call: () =>
        staff(`/products?${page}&page=${String(1 + Math.floor(Math.random() * PRODUCT_PAGES))}`),
    },
    {
      name: "product",
      kind: "normal",
      weight: WEIGHT.often,
      call: () => staff(`/products/${pick(f.productIds)}`),
    },
    {
      name: "customers search",
      kind: "normal",
      weight: WEIGHT.often,
      call: () =>
        staff(
          `/customers?q=${encodeURIComponent(`${CUSTOMER_PREFIX} 0${String(Math.floor(Math.random() * CUSTOMER_SEARCH_SPREAD))}`)}&${page}`,
        ),
    },
    {
      name: "customer lookup",
      kind: "normal",
      weight: WEIGHT.often,
      call: () => staff(`/customers/lookup?phone=${pick(f.customerPhones)}`),
    },
    {
      name: "customer sales",
      kind: "normal",
      weight: WEIGHT.low,
      call: () => staff(`/customers/${pick(f.customerIds)}/sales?${page}`),
    },
    {
      name: "sales list",
      kind: "normal",
      weight: WEIGHT.more,
      call: () => staff(`/sales?${page}`, pick(f.branchIds)),
    },
    {
      name: "sales list by date",
      kind: "normal",
      weight: WEIGHT.some,
      call: () =>
        staff(
          `/sales?${page}&from=${isoDay(-REPORT_DAYS)}&to=${isoDay(-REPORT_DAYS + 1)}`,
          pick(f.branchIds),
        ),
    },
    {
      name: "sales of an item",
      kind: "normal",
      weight: WEIGHT.low,
      call: () => staff(`/sales?${page}&variantId=${pick(f.variantIds)}`, pick(f.branchIds)),
    },
    {
      name: "sale",
      kind: "normal",
      weight: WEIGHT.often,
      call: () => staff(`/sales/${pick(f.saleIds)}`),
    },
    {
      name: "stock list",
      kind: "normal",
      weight: WEIGHT.often,
      call: () => staff(`/stock?${page}&q=${pick(SEARCH_WORDS)}`, pick(f.branchIds)),
    },
    {
      name: "stock card",
      kind: "normal",
      weight: WEIGHT.some,
      call: () => staff(`/stock/variants/${pick(f.variantIds)}/card?${page}`, pick(f.branchIds)),
    },
    {
      name: "dashboard",
      kind: "normal",
      weight: WEIGHT.low,
      call: () => staff(`/dashboard?date=${isoDay(-1)}`, pick(f.branchIds)),
    },
    { name: "audit log", kind: "normal", weight: WEIGHT.rare, call: () => staff(`/audit?${page}`) },
    {
      name: "journal entries",
      kind: "normal",
      weight: WEIGHT.rare,
      call: () => staff(`/journal-entries?${page}`),
    },
    {
      name: "shop search",
      kind: "normal",
      weight: WEIGHT.often,
      call: () =>
        staff(`/store/catalog/products?q=${pick(SEARCH_WORDS)}&branchId=${pick(f.branchIds)}`),
    },
    {
      name: "report: sales",
      kind: "report",
      weight: WEIGHT.rare,
      call: () => staff(`/reports/${pick(f.reportKeys)}?${range}`, pick(f.branchIds)),
    },
    {
      name: "report: category contribution",
      kind: "report",
      weight: WEIGHT.rare,
      call: () => staff(`/analytics/category-contribution?${range}`),
    },
    {
      name: "POS bill",
      kind: "bill",
      weight: WEIGHT.often,
      call: () => {
        const till = takeTill();
        return till ? billCall(till) : null;
      },
      done: (call) => {
        const till = tillOf.get(call.token);
        if (till) freeTills.push(till);
      },
    },
  ];
}

function percentile(sorted: readonly number[], share: number): number {
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0);
}

function budgetOf(kind: EndpointClass): number | null {
  if (kind === "normal") return NORMAL_BUDGET_MS;
  if (kind === "bill") return BILL_BUDGET_MS;
  return null;
}

export async function runLoad(options: {
  readonly url: string;
  readonly seconds: number;
  readonly workers: number;
  /**
   * Open loop: requests started per second whatever the answers take (a shop does not wait for
   * the server before the next customer comes). `workers` then caps those in flight; a request
   * that would go over the cap is counted as dropped. Unset: `workers` closed loops, no pause.
   */
  readonly rate?: number | undefined;
}): Promise<{ endpoints: EndpointResult[]; statements: SlowStatement[]; dropped: number }> {
  await assertPerfDatabase();
  const fixtures = await loadFixtures(options.url);
  const list = scenarios(fixtures);
  const weighted = list.flatMap((scenario) =>
    Array.from({ length: scenario.weight }, () => scenario),
  );
  const timings = new Map(list.map((scenario) => [scenario.name, [] as number[]]));
  const errors = new Map(list.map((scenario) => [scenario.name, 0]));
  const limited = new Map(list.map((scenario) => [scenario.name, 0]));
  const measured = await resetStatements();
  const deadline = Date.now() + options.seconds * SECOND_MS;

  /** One request of the mix; false when the scenario picked could not run now. */
  const once = async (): Promise<boolean> => {
    const scenario = pick(weighted);
    const call = scenario.call();
    if (!call) return false;
    const answer = await request(options.url, call);
    scenario.done?.(call);
    if (answer.status === HTTP_TOO_MANY) {
      limited.set(scenario.name, (limited.get(scenario.name) ?? 0) + 1);
      return true;
    }
    timings.get(scenario.name)?.push(answer.ms);
    if (answer.status > HTTP_OK_MAX) {
      errors.set(scenario.name, (errors.get(scenario.name) ?? 0) + 1);
      console.error(
        `${scenario.name}: ${String(answer.status)} ${JSON.stringify(answer.json).slice(0, ERROR_TEXT_LENGTH)}`,
      );
    }
    return true;
  };
  const worker = async (): Promise<void> => {
    if (Date.now() >= deadline) return;
    await once();
    return worker();
  };
  let inFlight = 0;
  let dropped = 0;
  const started: Promise<boolean>[] = [];
  const tracked = async (): Promise<boolean> => {
    inFlight += 1;
    const ran = await once();
    inFlight -= 1;
    return ran;
  };
  const tick = async (rate: number, at: number): Promise<void> => {
    if (at >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, at - Date.now())));
    if (inFlight < options.workers) started.push(tracked());
    else dropped += 1;
    return tick(rate, at + SECOND_MS / rate);
  };
  if (options.rate) {
    await tick(options.rate, Date.now());
    await Promise.all(started);
  } else {
    await Promise.all(Array.from({ length: options.workers }, worker));
  }

  await db
    .update(sessions)
    .set({ revokedAt: new Date(), revokedReason: "logout" })
    .where(and(eq(sessions.userAgent, "perf:load"), isNull(sessions.revokedAt)));
  const statements = measured ? await slowStatements() : [];
  const endpoints = list.map((scenario) => {
    const sorted = [...(timings.get(scenario.name) ?? [])].sort((a, b) => a - b);
    const budgetMs = budgetOf(scenario.kind);
    const failed = errors.get(scenario.name) ?? 0;
    const p95 = percentile(sorted, PERCENTILE_95);
    return {
      name: scenario.name,
      kind: scenario.kind,
      count: sorted.length,
      errors: failed,
      limited: limited.get(scenario.name) ?? 0,
      p50: percentile(sorted, PERCENTILE_50),
      p95,
      p99: percentile(sorted, PERCENTILE_99),
      max: Math.round(sorted.at(-1) ?? 0),
      budgetMs,
      ok: failed === 0 && (budgetMs === null || p95 <= budgetMs),
    };
  });
  return { endpoints, statements, dropped };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  try {
    const rate = argument("rate");
    const {
      endpoints: results,
      statements,
      dropped,
    } = await runLoad({
      url: argument("url") ?? DEFAULT_URL,
      seconds: Number(argument("seconds") ?? DEFAULT_SECONDS),
      workers: Number(argument("workers") ?? DEFAULT_WORKERS),
      rate: rate === undefined ? undefined : Number(rate),
    });
    if (dropped > 0)
      console.warn(`${String(dropped)} requests dropped: more than --workers in flight`);
    console.warn(
      results
        .map(
          (r) =>
            `${r.ok ? "ok  " : "MISS"} ${r.name.padEnd(NAME_WIDTH)} ${r.kind.padEnd(KIND_WIDTH)} n=${String(r.count).padStart(COUNT_WIDTH)} err=${String(r.errors)} limited=${String(r.limited)} p50=${String(r.p50)} p95=${String(r.p95)} p99=${String(r.p99)} max=${String(r.max)}${r.budgetMs === null ? "" : ` budget=${String(r.budgetMs)}`}`,
        )
        .join("\n"),
    );
    const out = argument("out");
    console.warn(
      statements
        .map(
          (row) =>
            `${String(row.meanMs).padStart(COUNT_WIDTH)} ms × ${String(row.calls)}  ${row.query}`,
        )
        .join("\n"),
    );
    if (out)
      writeFileSync(
        out,
        JSON.stringify({ rate, endpoints: results, statements, dropped }, null, JSON_INDENT),
      );
    process.exit(results.every((r) => r.ok) && dropped === 0 ? 0 : 1);
  } catch (error: unknown) {
    console.error("perf:load failed:", error);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) await main();
