/**
 * CAT-23 (D-190): reading a product's courier facts from a database row, for the checkout and
 * the courier booking. The rule itself is `courierBlockReasons` in shared.
 */
import {
  COURIER_HAZARDS,
  STORAGE_CONDITIONS,
  type CourierHazard,
  type StorageCondition,
} from "@supershop/shared";

export function courierFactsOf(row: {
  readonly courierSafe: boolean;
  readonly courierHazards: readonly string[];
  readonly storageCondition: string | null;
}): {
  courierSafe: boolean;
  courierHazards: CourierHazard[];
  storageCondition: StorageCondition | null;
} {
  return {
    courierSafe: row.courierSafe,
    courierHazards: COURIER_HAZARDS.filter((hazard) => row.courierHazards.includes(hazard)),
    storageCondition:
      STORAGE_CONDITIONS.find((condition) => condition === row.storageCondition) ?? null,
  };
}
