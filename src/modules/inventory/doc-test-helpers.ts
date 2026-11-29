/** Shared scaffolding for the inventory document tests (transfers, adjustments, counts, repacks). */
import { and, eq, sql } from "drizzle-orm";
import type { Express } from "express";
import request from "supertest";
import { expect } from "vitest";
import { db } from "../../db/client";
import { locations, stockMovements, variantCosts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";

export type Headers = Record<string, string>;

export async function actor(options: Parameters<typeof buildUser>[1], branchId?: string) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, id: built.user.id, headers: cookieHeaders(token, branchId) };
}

/**
 * A branch with its people: an owner, an inventory keeper (no approval, no cost) and a manager
 * (approves, sees cost), all acting in the branch.
 */
export async function branchScene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const keeper = await actor({ roles: ["inventory"], branchIds: [branch.id] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const rows = await db.select().from(locations).where(eq(locations.branchId, branch.id));
  const location = (code: string) => {
    const row = rows.find((candidate) => candidate.code === code);
    if (!row) throw new Error(`no location ${code}`);
    return row.id;
  };
  return { branch, owner, keeper, manager, location };
}

/** Opening stock through the API, as the given user in their acting branch. */
export async function openStock(app: Express, headers: Headers, lines: readonly object[]) {
  const res = await request(app)
    .post("/api/v1/stock/opening")
    .set(headers)
    .send({ id: newId(), lines });
  expect(res.status).toBe(201);
}

export async function costOf(variantId: string, branchId: string) {
  const [row] = await db
    .select()
    .from(variantCosts)
    .where(and(eq(variantCosts.variantId, variantId), eq(variantCosts.branchId, branchId)));
  return row ?? { onHandMilli: 0, avgCostPaisa: 0, lastCostPaisa: null };
}

export async function onHand(variantId: string, branchId: string): Promise<number> {
  return (await costOf(variantId, branchId)).onHandMilli;
}

export function movementsOf(refType: string, refId: string) {
  return db
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.refType, refType), eq(stockMovements.refId, refId)));
}

/**
 * docs/03-database.md §3.1: every cached level equals the sum of its movements, and each
 * branch total equals the sum of the branch's levels — for every SKU given.
 */
export async function expectLevelsMatchMovements(...variantIds: string[]) {
  for (const variantId of variantIds) {
    const levels = await db.execute<{ location_id: string; batch_id: string | null; qty: string }>(
      sql`select location_id, batch_id, qty_milli::text as qty from stock_levels
        where variant_id = ${variantId} and qty_milli <> 0`,
    );
    const sums = await db.execute<{ location_id: string; batch_id: string | null; qty: string }>(
      sql`select location_id, batch_id, sum(qty_milli)::text as qty from stock_movements
        where variant_id = ${variantId} group by location_id, batch_id having sum(qty_milli) <> 0`,
    );
    const key = (row: { location_id: string; batch_id: string | null }) =>
      `${row.location_id}:${row.batch_id ?? "-"}`;
    const fromLevels = Object.fromEntries(levels.rows.map((row) => [key(row), Number(row.qty)]));
    const fromMovements = Object.fromEntries(sums.rows.map((row) => [key(row), Number(row.qty)]));
    expect(fromLevels).toEqual(fromMovements);
    const totals = await db.execute<{ branch_id: string; on_hand: string; levels: string }>(
      sql`select vc.branch_id, vc.on_hand_milli::text as on_hand,
          coalesce((select sum(sl.qty_milli) from stock_levels sl
            where sl.variant_id = vc.variant_id and sl.branch_id = vc.branch_id), 0)::text as levels
        from variant_costs vc where vc.variant_id = ${variantId}`,
    );
    for (const row of totals.rows) expect(Number(row.on_hand)).toBe(Number(row.levels));
  }
}
