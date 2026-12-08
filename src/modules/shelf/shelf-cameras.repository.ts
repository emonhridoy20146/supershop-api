/** Queries of shelf cameras, their captures and findings (INT-17, D-218). */
import type { ShelfFindingKind, ShelfFindingStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  barcodes,
  products,
  shelfCameras,
  shelfCaptures,
  shelfFindings,
  shelfFixtures,
  users,
  variants,
} from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

export type ShelfCameraRow = typeof shelfCameras.$inferSelect;
export type ShelfCaptureRow = typeof shelfCaptures.$inferSelect;
export type ShelfFindingRow = typeof shelfFindings.$inferSelect;
export interface FixtureRef {
  readonly id: string;
  readonly branchId: string;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly bayCount: number;
}

// Cameras -----------------------------------------------------------------------------------

export async function findCamera(database: DbOrTx, id: string): Promise<ShelfCameraRow | null> {
  const [row] = await database.select().from(shelfCameras).where(eq(shelfCameras.id, id));
  return row ?? null;
}

export async function lockCamera(database: DbOrTx, id: string): Promise<ShelfCameraRow | null> {
  const [row] = await database
    .select()
    .from(shelfCameras)
    .where(eq(shelfCameras.id, id))
    .for("update");
  return row ?? null;
}

export async function listCameras(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    branchId: string | undefined;
    isActive: boolean | undefined;
    search: string | undefined;
  },
): Promise<ShelfCameraRow[]> {
  if (filter.branchIds !== "all" && filter.branchIds.length === 0) return [];
  return database
    .select()
    .from(shelfCameras)
    .where(
      and(
        filter.branchIds === "all"
          ? undefined
          : inArray(shelfCameras.branchId, [...filter.branchIds]),
        filter.branchId ? eq(shelfCameras.branchId, filter.branchId) : undefined,
        filter.isActive === undefined ? undefined : eq(shelfCameras.isActive, filter.isActive),
        filter.search
          ? sql`concat_ws(' ', ${shelfCameras.code}, ${shelfCameras.name}, ${shelfCameras.vendor}) ilike ${filter.search}`
          : undefined,
      ),
    )
    .orderBy(asc(shelfCameras.code), asc(shelfCameras.id));
}

export async function activeCameras(database: DbOrTx): Promise<ShelfCameraRow[]> {
  return database.select().from(shelfCameras).where(eq(shelfCameras.isActive, true));
}

export async function codeTaken(
  database: DbOrTx,
  branchId: string,
  code: string,
  exceptId: string | null,
): Promise<boolean> {
  const [row] = await database
    .select({ id: shelfCameras.id })
    .from(shelfCameras)
    .where(
      and(
        eq(shelfCameras.branchId, branchId),
        eq(shelfCameras.code, code),
        exceptId ? ne(shelfCameras.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertCamera(
  database: DbOrTx,
  row: typeof shelfCameras.$inferInsert,
): Promise<void> {
  await database.insert(shelfCameras).values(row);
}

export async function updateCamera(
  database: DbOrTx,
  id: string,
  values: Partial<typeof shelfCameras.$inferInsert>,
): Promise<void> {
  await database.update(shelfCameras).set(values).where(eq(shelfCameras.id, id));
}

/** A capture arrived: keeps the latest time and ends any silence alert. */
export async function markCaptured(tx: Tx, id: string, at: Date): Promise<void> {
  await tx
    .update(shelfCameras)
    .set({
      lastCaptureAt: sql`greatest(coalesce(${shelfCameras.lastCaptureAt}, ${at.toISOString()}::timestamptz), ${at.toISOString()}::timestamptz)`,
      silentAlertedAt: null,
    })
    .where(eq(shelfCameras.id, id));
}

export async function markSilentAlerted(database: DbOrTx, id: string, at: Date): Promise<void> {
  await database.update(shelfCameras).set({ silentAlertedAt: at }).where(eq(shelfCameras.id, id));
}

export async function fixturesByIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, FixtureRef>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({
      id: shelfFixtures.id,
      branchId: shelfFixtures.branchId,
      code: shelfFixtures.code,
      name: shelfFixtures.name,
      isActive: shelfFixtures.isActive,
      bayCount: shelfFixtures.bays,
    })
    .from(shelfFixtures)
    .where(inArray(shelfFixtures.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function openCounts(
  database: DbOrTx,
  cameraIds: readonly string[],
): Promise<Map<string, number>> {
  if (cameraIds.length === 0) return new Map();
  const rows = await database
    .select({ cameraId: shelfFindings.cameraId, open: count() })
    .from(shelfFindings)
    .where(and(inArray(shelfFindings.cameraId, [...cameraIds]), eq(shelfFindings.status, "open")))
    .groupBy(shelfFindings.cameraId);
  return new Map(rows.map((row) => [row.cameraId, row.open]));
}

// Item lookups -------------------------------------------------------------------------------

/** Variants of the barcodes (any of each code's lookup keys), keyed by the code matched. */
export async function variantsByBarcodes(
  database: DbOrTx,
  codes: readonly string[],
): Promise<Map<string, string>> {
  if (codes.length === 0) return new Map();
  const rows = await database
    .select({ code: barcodes.code, variantId: barcodes.variantId })
    .from(barcodes)
    .where(inArray(barcodes.code, [...codes]));
  return new Map(rows.map((row) => [row.code, row.variantId]));
}

export async function variantsBySkus(
  database: DbOrTx,
  skus: readonly string[],
): Promise<Map<string, string>> {
  if (skus.length === 0) return new Map();
  const rows = await database
    .select({ sku: variants.sku, id: variants.id })
    .from(variants)
    .where(
      inArray(
        sql`upper(${variants.sku})`,
        skus.map((sku) => sku.toUpperCase()),
      ),
    );
  return new Map(rows.map((row) => [row.sku.toUpperCase(), row.id]));
}

export async function variantRefs(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { id: string; sku: string; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: sql<string>`${products.name} || case when ${variants.name} = 'Standard' then '' else ' — ' || ${variants.name} end`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

// Captures ----------------------------------------------------------------------------------

export async function findCapture(database: DbOrTx, id: string): Promise<ShelfCaptureRow | null> {
  const [row] = await database.select().from(shelfCaptures).where(eq(shelfCaptures.id, id));
  return row ?? null;
}

export async function insertCapture(tx: Tx, row: typeof shelfCaptures.$inferInsert): Promise<void> {
  await tx.insert(shelfCaptures).values(row);
}

export async function listCaptures(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    branchId: string | undefined;
    cameraId: string | undefined;
    ascending: boolean;
  },
  window: { limit: number; offset: number },
) {
  if (filter.branchIds !== "all" && filter.branchIds.length === 0) return { rows: [], total: 0 };
  const where = and(
    filter.branchIds === "all" ? undefined : inArray(shelfCaptures.branchId, [...filter.branchIds]),
    filter.branchId ? eq(shelfCaptures.branchId, filter.branchId) : undefined,
    filter.cameraId ? eq(shelfCaptures.cameraId, filter.cameraId) : undefined,
  );
  const order = filter.ascending ? asc : desc;
  const rows = await database
    .select()
    .from(shelfCaptures)
    .where(where)
    .orderBy(order(shelfCaptures.capturedAt), order(shelfCaptures.id))
    .limit(window.limit)
    .offset(window.offset);
  return { rows, total: await database.$count(shelfCaptures, where) };
}

// Findings ----------------------------------------------------------------------------------

export async function openFindingsOf(tx: Tx, fixtureId: string): Promise<ShelfFindingRow[]> {
  return tx
    .select()
    .from(shelfFindings)
    .where(and(eq(shelfFindings.fixtureId, fixtureId), eq(shelfFindings.status, "open")))
    .for("update");
}

export async function insertFindings(
  tx: Tx,
  rows: readonly (typeof shelfFindings.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(shelfFindings).values([...rows]);
}

export async function updateFinding(
  database: DbOrTx,
  id: string,
  values: Partial<typeof shelfFindings.$inferInsert>,
): Promise<void> {
  await database
    .update(shelfFindings)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(shelfFindings.id, id));
}

export async function setFindingTask(tx: Tx, ids: readonly string[], taskId: string) {
  if (ids.length === 0) return;
  await tx
    .update(shelfFindings)
    .set({ taskId })
    .where(inArray(shelfFindings.id, [...ids]));
}

export async function findFinding(database: DbOrTx, id: string): Promise<ShelfFindingRow | null> {
  const [row] = await database.select().from(shelfFindings).where(eq(shelfFindings.id, id));
  return row ?? null;
}

export async function lockFinding(tx: Tx, id: string): Promise<ShelfFindingRow | null> {
  const [row] = await tx.select().from(shelfFindings).where(eq(shelfFindings.id, id)).for("update");
  return row ?? null;
}

export async function listFindings(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    branchId: string | undefined;
    cameraId: string | undefined;
    kind: ShelfFindingKind | undefined;
    status: ShelfFindingStatus;
    order: SQL;
  },
  window: { limit: number; offset: number },
) {
  if (filter.branchIds !== "all" && filter.branchIds.length === 0) return { rows: [], total: 0 };
  const where = and(
    filter.branchIds === "all" ? undefined : inArray(shelfFindings.branchId, [...filter.branchIds]),
    filter.branchId ? eq(shelfFindings.branchId, filter.branchId) : undefined,
    filter.cameraId ? eq(shelfFindings.cameraId, filter.cameraId) : undefined,
    filter.kind ? eq(shelfFindings.kind, filter.kind) : undefined,
    eq(shelfFindings.status, filter.status),
  );
  const rows = await database
    .select({ finding: shelfFindings, resolverName: users.name })
    .from(shelfFindings)
    .leftJoin(users, eq(users.id, shelfFindings.resolvedBy))
    .where(where)
    .orderBy(filter.order, asc(shelfFindings.id))
    .limit(window.limit)
    .offset(window.offset);
  return { rows, total: await database.$count(shelfFindings, where) };
}

export const FINDING_SORT: Readonly<
  Record<"firstSeenAt" | "lastSeenAt" | "position", (direction: "asc" | "desc") => SQL>
> = {
  firstSeenAt: (direction) =>
    direction === "asc"
      ? sql`${shelfFindings.firstSeenAt} asc`
      : sql`${shelfFindings.firstSeenAt} desc`,
  lastSeenAt: (direction) =>
    direction === "asc"
      ? sql`${shelfFindings.lastSeenAt} asc`
      : sql`${shelfFindings.lastSeenAt} desc`,
  position: (direction) =>
    direction === "asc"
      ? sql`${shelfFindings.bay} asc, ${shelfFindings.shelf} asc, ${shelfFindings.position} asc`
      : sql`${shelfFindings.bay} desc, ${shelfFindings.shelf} desc, ${shelfFindings.position} desc`,
};

export async function userName(database: DbOrTx, id: string): Promise<string | null> {
  const [row] = await database.select({ name: users.name }).from(users).where(eq(users.id, id));
  return row?.name ?? null;
}

// Pilot report ------------------------------------------------------------------------------

/** Captures per business day of the branch in the range. */
export async function capturesByDay(
  database: DbOrTx,
  branchId: string,
  from: string,
  to: string,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select (c.captured_at at time zone 'Asia/Dhaka')::date::text as day,
        count(*)::int as captures, sum(c.checked_slots)::int as checked,
        sum(c.on_shelf_slots)::int as on_shelf,
        jsonb_agg(c.findings) as findings
      from shelf_captures c
      where c.branch_id = ${branchId}::uuid
        and (c.captured_at at time zone 'Asia/Dhaka')::date between ${from}::date and ${to}::date
      group by 1 order by 1`,
  );
}

/** Findings first seen in the range: kind, status and minutes to close (fixed or cleared). */
export async function findingsInRange(
  database: DbOrTx,
  branchId: string,
  from: string,
  to: string,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select f.kind::text, f.status::text,
        case when f.status in ('fixed', 'cleared')
          then extract(epoch from (f.resolved_at - f.first_seen_at))::bigint / 60 end as minutes
      from shelf_findings f
      where f.branch_id = ${branchId}::uuid
        and (f.first_seen_at at time zone 'Asia/Dhaka')::date between ${from}::date and ${to}::date`,
  );
}
