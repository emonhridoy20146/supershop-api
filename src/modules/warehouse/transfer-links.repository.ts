/**
 * What the transfer service needs to know about the warehouse documents built on a transfer
 * (task 6.4), without depending on the warehouse services.
 */
import type { ReplenishmentStatus } from "@supershop/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { pickLists, replenishmentRequests, shipments } from "../../db/schema";

/** The shipment a transfer travels with, if any. */
export async function shipmentOfTransfer(database: DbOrTx, transferId: string) {
  const [row] = await database
    .select({ id: shipments.id, number: shipments.number, status: shipments.status })
    .from(shipments)
    .where(eq(shipments.transferId, transferId));
  return row;
}

/** Moves the replenishment request behind a transfer along with it. */
export async function syncReplenishment(
  tx: Tx,
  transferId: string,
  status: Extract<ReplenishmentStatus, "picking" | "dispatched" | "received" | "cancelled">,
): Promise<void> {
  const from: ReplenishmentStatus[] =
    status === "picking"
      ? ["approved"]
      : status === "dispatched"
        ? ["approved", "picking"]
        : status === "received"
          ? ["dispatched"]
          : ["approved", "picking"];
  await tx
    .update(replenishmentRequests)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(replenishmentRequests.transferId, transferId),
        inArray(replenishmentRequests.status, from),
      ),
    );
}

/** A pick list of the transfer not yet cancelled, if any. */
export async function livePickListOfTransfer(database: DbOrTx, transferId: string) {
  const [row] = await database
    .select({ id: pickLists.id, number: pickLists.number })
    .from(pickLists)
    .where(
      and(
        eq(pickLists.refType, "transfer"),
        eq(pickLists.refId, transferId),
        ne(pickLists.status, "cancelled"),
      ),
    )
    .limit(1);
  return row;
}
