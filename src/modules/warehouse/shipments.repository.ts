import type { ShipmentStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { shipmentDiscrepancies, shipments, users, vehicles } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type ShipmentRow = typeof shipments.$inferSelect;
export type VehicleRow = typeof vehicles.$inferSelect;

// Vehicles ------------------------------------------------------------------------------------

export async function findVehicle(database: DbOrTx, id: string) {
  const [row] = await database.select().from(vehicles).where(eq(vehicles.id, id));
  return row;
}

export async function findVehicles(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, VehicleRow>();
  const rows = await database.select().from(vehicles).where(inArray(vehicles.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function insertVehicle(tx: Tx, row: typeof vehicles.$inferInsert) {
  const [inserted] = await tx.insert(vehicles).values(row).returning();
  if (!inserted) throw new Error("vehicle insert returned nothing");
  return inserted;
}

export async function updateVehicle(
  tx: Tx,
  id: string,
  changes: Partial<typeof vehicles.$inferInsert>,
) {
  const [row] = await tx.update(vehicles).set(changes).where(eq(vehicles.id, id)).returning();
  if (!row) throw new Error("vehicle update returned nothing");
  return row;
}

export async function listVehicles(
  database: DbOrTx,
  filters: {
    branchId?: string | undefined;
    status: "active" | "inactive" | "all";
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "regNo" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.branchId) {
    conditions.push(or(eq(vehicles.branchId, filters.branchId), sql`${vehicles.branchId} is null`));
  }
  if (filters.status !== "all") conditions.push(eq(vehicles.isActive, filters.status === "active"));
  if (filters.q) conditions.push(sql`${vehicles.regNo} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = page.sort.field === "regNo" ? vehicles.regNo : vehicles.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(vehicles)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(vehicles).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export async function activeUser(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: users.id, name: users.name, phone: users.phone, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, id));
  return row;
}

// Shipments -----------------------------------------------------------------------------------

export async function findShipment(database: DbOrTx, id: string) {
  const [row] = await database.select().from(shipments).where(eq(shipments.id, id));
  return row;
}

export async function lockShipment(tx: Tx, id: string) {
  const [row] = await tx.select().from(shipments).where(eq(shipments.id, id)).for("update");
  return row;
}

export async function insertShipment(tx: Tx, row: typeof shipments.$inferInsert) {
  const [inserted] = await tx.insert(shipments).values(row).returning();
  if (!inserted) throw new Error("shipment insert returned nothing");
  return inserted;
}

export async function updateShipment(
  tx: Tx,
  id: string,
  changes: Partial<typeof shipments.$inferInsert>,
) {
  const [row] = await tx.update(shipments).set(changes).where(eq(shipments.id, id)).returning();
  if (!row) throw new Error("shipment update returned nothing");
  return row;
}

export async function insertDiscrepancies(
  tx: Tx,
  rows: (typeof shipmentDiscrepancies.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(shipmentDiscrepancies).values(rows);
}

export async function discrepanciesOf(database: DbOrTx, shipmentIds: readonly string[]) {
  if (shipmentIds.length === 0) return [];
  return database
    .select()
    .from(shipmentDiscrepancies)
    .where(inArray(shipmentDiscrepancies.shipmentId, [...shipmentIds]))
    .orderBy(asc(shipmentDiscrepancies.createdAt), asc(shipmentDiscrepancies.id));
}

/** Units of each SKU already forwarded from a receipt by cross-dock shipments. */
export async function crossDocked(database: DbOrTx, goodsReceiptId: string) {
  const result = await database.execute<{ variant_id: string; qty: string }>(
    sql`select ti.variant_id, sum(ti.qty_milli)::text as qty
        from shipments s join transfer_items ti on ti.transfer_id = s.transfer_id
        join transfers t on t.id = s.transfer_id
        where s.cross_dock and s.ref_type = 'goods_receipt' and s.ref_id = ${goodsReceiptId}::uuid
          and t.status <> 'cancelled'
        group by ti.variant_id`,
  );
  return new Map(result.rows.map((row) => [row.variant_id, Number(row.qty)]));
}

export async function listShipments(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    direction: "in" | "out" | "all";
    status?: ShipmentStatus | undefined;
    crossDock?: boolean | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "createdAt" | "number" | "dispatchedAt"; direction: "asc" | "desc" };
  },
): Promise<{ rows: ShipmentRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    const scope = [...filters.scope];
    if (scope.length === 0) return { rows: [], total: 0 };
    conditions.push(
      or(inArray(shipments.fromBranchId, scope), inArray(shipments.toBranchId, scope)),
    );
  }
  if (filters.branchId) {
    const to = eq(shipments.toBranchId, filters.branchId);
    const from = eq(shipments.fromBranchId, filters.branchId);
    conditions.push(
      filters.direction === "in" ? to : filters.direction === "out" ? from : or(to, from),
    );
  }
  if (filters.status) conditions.push(eq(shipments.status, filters.status));
  if (filters.crossDock !== undefined) conditions.push(eq(shipments.crossDock, filters.crossDock));
  if (filters.q) {
    conditions.push(
      or(
        sql`${shipments.number} ilike ${`%${filters.q}%`}`,
        sql`${shipments.gatePassNo} ilike ${`%${filters.q}%`}`,
      ),
    );
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "number"
      ? shipments.number
      : page.sort.field === "dispatchedAt"
        ? shipments.dispatchedAt
        : shipments.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(shipments)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(shipments.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(shipments).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** A packed shipment has moved nothing; cancelling removes it (the audit row keeps it). */
export async function deleteShipment(tx: Tx, id: string): Promise<void> {
  await tx.delete(shipments).where(eq(shipments.id, id));
}
