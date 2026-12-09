/**
 * CUS-10 (task 8.E1, D-243): erasing a customer. Every column the data map marks erasable is
 * blanked, nulled or replaced in one transaction; the customer row stays (documents point at it)
 * with `anonymised_at` set. Records a law or a posted document needs are kept (`keep`). Refused
 * while a legal hold is on the customer (VAT-21) or money or an order is still open.
 */
import { BUSINESS_RULES, type ErasureBlocker } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import { systemContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { activeHoldsOn } from "../legal-holds/legal-holds.repository";
import { getSetting } from "../org/settings.service";
import { erasableByTable } from "./data-map";
import * as repository from "./erasure.repository";
import { inactiveCustomers } from "./requests.repository";

const BLOCKER_TEXT: Readonly<Record<ErasureBlocker, string>> = {
  legal_hold: "a legal hold is on the customer",
  credit_balance: "the credit account has a balance",
  store_credit: "the wallet or store credit has a balance",
  stored_value: "a gift card of theirs still has a balance",
  open_orders: "an order is still open",
  already_erased: "the customer was erased already",
};

/** Why the customer cannot be erased now; empty when they can. */
export async function blockersOf(database: DbOrTx, customerId: string): Promise<ErasureBlocker[]> {
  // One after the other: inside a transaction both share one connection.
  const holds = await activeHoldsOn(database, "customer", customerId);
  const open = await repository.openBlockers(database, customerId);
  return [...(holds.length > 0 ? (["legal_hold"] as const) : []), ...open];
}

/** Erases inside the caller's transaction (a data request's fulfilment, or the retention job). */
export async function eraseWithin(
  tx: Tx,
  context: RequestContext,
  customerId: string,
  options: { readonly reason: string; readonly requestId: string | null; readonly at: Date },
): Promise<Record<string, number>> {
  const locked = await tx.execute<{ id: string }>(
    sql`select id from customers where id = ${customerId}::uuid for update`,
  );
  if (locked.rows.length === 0) throw notFound("Customer");
  const blockers = await blockersOf(tx, customerId);
  if (blockers.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PRIVACY,
      `The customer cannot be erased: ${blockers.map((key) => BLOCKER_TEXT[key]).join("; ")}`,
      { blockers },
    );
  }
  const tables = [...erasableByTable().entries()];
  const counts = await tables.reduce<Promise<Record<string, number>>>(
    async (previous, [table, fields]) => {
      const done = await previous;
      return { ...done, [table]: await repository.eraseTable(tx, table, fields, customerId) };
    },
    Promise.resolve({}),
  );
  await repository.markErased(tx, customerId, options.at);
  await audit.record(tx, context, {
    action: "customer.erased",
    entityType: "customer",
    entityId: customerId,
    branchId: null,
    reason: options.reason,
    after: { rows: counts, requestId: options.requestId },
  });
  return counts;
}

/** `POST /privacy/customers/:id/erase`: staff erase outside a request (`privacy.manage`). */
export async function eraseCustomer(
  context: RequestContext,
  customerId: string,
  reason: string,
): Promise<{ rows: Record<string, number> }> {
  const rows = await db.transaction((tx) =>
    eraseWithin(tx, context, customerId, { reason, requestId: null, at: new Date() }),
  );
  return { rows };
}

/** Customers erased per night at most; a large first run spreads over several nights. */
const INACTIVE_BATCH = 500;

/**
 * Retention step (CUS-10): erases customers inactive for the set years. A customer a hold, a
 * balance or an open order protects is skipped and tried again the next night.
 */
export async function eraseInactiveCustomers(
  now = new Date(),
): Promise<{ erased: number; skipped: number }> {
  const years = await getSetting("security.inactiveCustomerErasureYears");
  if (years === null) return { erased: 0, skipped: 0 };
  const before = new Date(now);
  before.setUTCFullYear(before.getUTCFullYear() - years);
  const ids = await inactiveCustomers(db, before, INACTIVE_BATCH);
  const context = systemContext(`job:customer-erasure:${now.toISOString()}`);
  const results = await ids.reduce<Promise<boolean[]>>(async (previous, id) => {
    const done = await previous;
    if ((await blockersOf(db, id)).length > 0) return [...done, false];
    await db.transaction((tx) =>
      eraseWithin(tx, context, id, {
        reason: `Inactive for ${years} years (CUS-10)`,
        requestId: null,
        at: now,
      }),
    );
    return [...done, true];
  }, Promise.resolve([]));
  const erased = results.filter(Boolean).length;
  return { erased, skipped: results.length - erased };
}
