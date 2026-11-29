import type { LocationType } from "@supershop/shared";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { locations } from "../../db/schema";
import { newId } from "../../lib/ids";

/** The locations every branch starts with (INV-02); the sales floor is the default. */
export const DEFAULT_LOCATIONS: readonly {
  readonly code: string;
  readonly name: string;
  readonly type: LocationType;
  readonly isSellable: boolean;
  readonly isDefault: boolean;
}[] = [
  { code: "FLOOR", name: "Sales floor", type: "floor", isSellable: true, isDefault: true },
  { code: "BACK", name: "Backroom", type: "backroom", isSellable: false, isDefault: false },
  { code: "DMG", name: "Damaged goods", type: "damaged", isSellable: false, isDefault: false },
];

/**
 * Creates the default locations of a branch that has none. Called wherever a branch is created
 * (branch service, seed), so stock always has somewhere to go.
 */
export async function createDefaultLocations(
  tx: DbOrTx,
  branchId: string,
  createdBy: string | null,
): Promise<void> {
  const [existing] = await tx
    .select({ id: locations.id })
    .from(locations)
    .where(eq(locations.branchId, branchId))
    .limit(1);
  if (existing) return;
  await tx.insert(locations).values(
    DEFAULT_LOCATIONS.map((location) => ({
      id: newId(),
      branchId,
      ...location,
      createdBy,
      updatedBy: createdBy,
    })),
  );
}
