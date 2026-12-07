/** Queries for shelf fixtures and planogram slots (CAT-17, D-186). */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { planogramPositions, shelfFixtures } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

const idList = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

const FIXTURE_SELECT = sql`select f.id::text, f.branch_id::text, b.name as branch_name, f.code, f.name,
    f.kind::text, f.aisle, f.bays, f.shelves_per_bay, f.location_id::text, l.code as location_code,
    l.name as location_name, f.notes, f.is_active, f.updated_by::text, u.name as updated_by_name,
    f.updated_at,
    (select count(*)::int from planogram_positions pp where pp.fixture_id = f.id) as position_count
  from shelf_fixtures f
  join branches b on b.id = f.branch_id
  left join locations l on l.id = f.location_id
  left join users u on u.id = f.updated_by`;

export async function fixtureById(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  return (await rowsOf(database, sql`${FIXTURE_SELECT} where f.id = ${id}::uuid`))[0];
}

/** The fixture row locked for a layout change. */
export async function lockFixture(tx: Tx, id: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      tx,
      sql`select id::text, branch_id::text, bays, shelves_per_bay, is_active, code
        from shelf_fixtures where id = ${id}::uuid for update`,
    )
  )[0];
}

const FIXTURE_SORT: Readonly<Record<string, SQL>> = {
  code: sql`f.code`,
  name: sql`f.name`,
  aisle: sql`f.aisle`,
  updatedAt: sql`f.updated_at`,
};

export async function listFixtures(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    kind?: string | undefined;
    active?: boolean | undefined;
    search?: string | undefined;
  },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${inBranches(sql`f.branch_id`, filter.branchIds)}
    and ${filter.kind ? sql`f.kind = ${filter.kind}::fixture_kind` : sql`true`}
    and ${filter.active === undefined ? sql`true` : sql`f.is_active = ${filter.active}`}
    and ${filter.search ? sql`(f.code ilike ${filter.search} or f.name ilike ${filter.search} or f.aisle ilike ${filter.search})` : sql`true`}`;
  const order = FIXTURE_SORT[page.sort.field] ?? sql`f.code`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${FIXTURE_SELECT} where ${where} order by ${order} ${direction} nulls last, f.id
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from shelf_fixtures f where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function codeTaken(
  database: DbOrTx,
  branchId: string,
  code: string,
  exceptId: string | null,
): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from shelf_fixtures where branch_id = ${branchId}::uuid and code = ${code}
      and ${exceptId ? sql`id <> ${exceptId}::uuid` : sql`true`} limit 1`,
  );
  return rows.length > 0;
}

export async function locationOf(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      database,
      sql`select id::text, branch_id::text, is_sellable, is_active from locations where id = ${id}::uuid`,
    )
  )[0];
}

export async function insertFixture(tx: Tx, row: typeof shelfFixtures.$inferInsert) {
  await tx.insert(shelfFixtures).values(row);
}

export async function updateFixture(
  tx: Tx,
  id: string,
  patch: Partial<typeof shelfFixtures.$inferInsert>,
) {
  await tx.update(shelfFixtures).set(patch).where(eq(shelfFixtures.id, id));
}

/** Highest bay and shelf in use, to refuse shrinking a fixture under its slots. */
export async function usedExtent(database: DbOrTx, fixtureId: string) {
  const row = (
    await rowsOf(
      database,
      sql`select coalesce(max(bay), 0)::int as bay, coalesce(max(shelf), 0)::int as shelf
        from planogram_positions where fixture_id = ${fixtureId}::uuid`,
    )
  )[0];
  return { bay: Number(row?.bay ?? 0), shelf: Number(row?.shelf ?? 0) };
}

const POSITION_SELECT = sql`select pp.id::text, pp.fixture_id::text, pp.bay, pp.shelf, pp.position,
    pp.variant_id::text, v.sku, ${VARIANT_LABEL} as variant_name, un.code as unit_code,
    pp.facings, pp.depth, pp.stack, pp.capacity_milli, pp.min_display_milli
  from planogram_positions pp
  join variants v on v.id = pp.variant_id
  join products p on p.id = v.product_id
  join units un on un.id = p.base_unit_id`;

export async function positionsOf(
  database: DbOrTx,
  fixtureIds: readonly string[],
): Promise<SqlRow[]> {
  if (fixtureIds.length === 0) return [];
  return rowsOf(
    database,
    sql`${POSITION_SELECT} where pp.fixture_id in (${idList(fixtureIds)})
      order by pp.bay, pp.shelf desc, pp.position`,
  );
}

export async function replacePositions(
  tx: Tx,
  fixtureId: string,
  rows: readonly (typeof planogramPositions.$inferInsert)[],
) {
  await tx.delete(planogramPositions).where(eq(planogramPositions.fixtureId, fixtureId));
  if (rows.length > 0) await tx.insert(planogramPositions).values([...rows]);
}

/** Sale type of each SKU (capacity must be entered for weighed and measured goods). */
export async function variantFacts(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return [];
  return rowsOf(
    database,
    sql`select v.id::text, p.sale_type::text from variants v join products p on p.id = v.product_id
      where v.id in (${idList(variantIds)})`,
  );
}

/** Slots of active fixtures in the branch, optionally one fixture or some SKUs. */
export async function slotsInBranch(
  database: DbOrTx,
  branchId: string,
  filter: { fixtureId?: string | undefined; variantIds?: readonly string[] | undefined },
): Promise<SqlRow[]> {
  if (filter.variantIds?.length === 0) return [];
  return rowsOf(
    database,
    sql`select pp.id::text, pp.fixture_id::text, f.code as fixture_code, f.name as fixture_name,
        f.aisle, pp.bay, pp.shelf, pp.position, pp.variant_id::text, v.sku,
        ${VARIANT_LABEL} as variant_name, un.code as unit_code, pp.facings, pp.depth, pp.stack,
        pp.capacity_milli, pp.min_display_milli
      from planogram_positions pp
      join shelf_fixtures f on f.id = pp.fixture_id and f.is_active
      join variants v on v.id = pp.variant_id
      join products p on p.id = v.product_id
      join units un on un.id = p.base_unit_id
      where pp.branch_id = ${branchId}::uuid
        and ${filter.fixtureId ? sql`pp.fixture_id = ${filter.fixtureId}::uuid` : sql`true`}
        and ${filter.variantIds ? sql`pp.variant_id in (${idList(filter.variantIds)})` : sql`true`}
      order by f.code, pp.bay, pp.shelf desc, pp.position`,
  );
}

/** On hand per SKU in the branch's sellable locations. */
export async function onHand(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await rowsOf(
    database,
    sql`select sl.variant_id::text, sum(sl.qty_milli)::text as qty
      from stock_levels sl join locations l on l.id = sl.location_id and l.is_sellable
      where sl.branch_id = ${branchId}::uuid and sl.variant_id in (${idList(variantIds)})
      group by sl.variant_id`,
  );
  return new Map(rows.map((row) => [String(row.variant_id), Number(row.qty)]));
}

const UNPLACED_SORT: Readonly<Record<string, SQL>> = {
  sku: sql`v.sku`,
  name: sql`variant_name`,
  onHand: sql`stock.qty`,
};

/** SKUs with stock in the branch that no active fixture of the branch holds. */
export async function unplaced(
  database: DbOrTx,
  branchId: string,
  filter: { search?: string | undefined },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const from = sql`from (
      select sl.variant_id, sum(sl.qty_milli) as qty
      from stock_levels sl join locations l on l.id = sl.location_id and l.is_sellable
      where sl.branch_id = ${branchId}::uuid group by sl.variant_id having sum(sl.qty_milli) > 0
    ) stock
    join variants v on v.id = stock.variant_id
    join products p on p.id = v.product_id
    join units un on un.id = p.base_unit_id
    where not exists (
      select 1 from planogram_positions pp join shelf_fixtures f on f.id = pp.fixture_id and f.is_active
      where pp.branch_id = ${branchId}::uuid and pp.variant_id = stock.variant_id)
    and ${filter.search ? sql`(v.sku ilike ${filter.search} or p.name ilike ${filter.search} or v.name ilike ${filter.search})` : sql`true`}`;
  const order = UNPLACED_SORT[page.sort.field] ?? sql`stock.qty`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`select v.id::text as variant_id, v.sku, ${VARIANT_LABEL} as variant_name,
          un.code as unit_code, stock.qty::text as on_hand ${from}
        order by ${order} ${direction}, v.id limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total ${from}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}
