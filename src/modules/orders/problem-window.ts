/**
 * ONL-24 (D-207): how long after delivery a problem can be reported — `online.problemWindowHours`,
 * or the shorter `online.freshProblemWindowHours` for fresh lines (shelf life up to
 * `online.freshShelfLifeDays`) — and how many units of each line can still be reported.
 * Used by the report itself and by the customer's order view.
 */
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { products, variants } from "../../db/schema";
import { getSetting } from "../org/settings.service";
import * as repository from "./order-problems.repository";

const MS_PER_HOUR = 3_600_000;

export interface ProblemWindows {
  readonly endsAt: Date;
  readonly freshEndsAt: Date;
  /** The variants among those asked about that count as fresh. */
  readonly freshVariants: ReadonlySet<string>;
}

/** Sequential queries: the caller may pass a transaction, which runs one query at a time. */
export async function problemWindows(
  database: DbOrTx,
  branchId: string,
  deliveredAt: Date,
  variantIds: readonly string[],
): Promise<ProblemWindows> {
  const hours = await getSetting("online.problemWindowHours", branchId, database);
  const freshHours = await getSetting("online.freshProblemWindowHours", branchId, database);
  const freshDays = await getSetting("online.freshShelfLifeDays", undefined, database);
  const lives =
    variantIds.length === 0
      ? []
      : await database
          .select({ id: variants.id, shelfLifeDays: products.shelfLifeDays })
          .from(variants)
          .innerJoin(products, eq(products.id, variants.productId))
          .where(inArray(variants.id, [...variantIds]));
  const after = (windowHours: number) =>
    new Date(deliveredAt.getTime() + windowHours * MS_PER_HOUR);
  return {
    endsAt: after(hours),
    freshEndsAt: after(Math.min(freshHours, hours)),
    freshVariants: new Set(
      lives
        .filter((row) => row.shelfLifeDays !== null && row.shelfLifeDays <= freshDays)
        .map((row) => row.id),
    ),
  };
}

export interface ReportableItem {
  readonly id: string;
  readonly variantId: string;
  readonly substituteVariantId: string | null;
  readonly pickedMilli: number | null;
}

/** What the customer's order view shows for "Report a problem"; null until delivered. */
export async function reportableOf(
  database: DbOrTx,
  order: {
    readonly id: string;
    readonly branchId: string;
    readonly status: string;
    readonly deliveredAt: Date | null;
    readonly saleId: string | null;
  },
  items: readonly ReportableItem[],
  now: Date,
): Promise<{
  window: { endsAt: string; freshEndsAt: string };
  lines: ReadonlyMap<string, { delivered: number; reportable: number; fresh: boolean }>;
} | null> {
  if (order.status !== "delivered" || !order.deliveredAt || !order.saleId) return null;
  const sold = (item: ReportableItem) => item.substituteVariantId ?? item.variantId;
  const windows = await problemWindows(
    database,
    order.branchId,
    order.deliveredAt,
    items.map(sold),
  );
  const claimed = await repository.claimedOf(database, order.id, null);
  return {
    window: {
      endsAt: windows.endsAt.toISOString(),
      freshEndsAt: windows.freshEndsAt.toISOString(),
    },
    lines: new Map(
      items.map((item) => {
        const fresh = windows.freshVariants.has(sold(item));
        const open = now <= (fresh ? windows.freshEndsAt : windows.endsAt);
        const delivered = item.pickedMilli ?? 0;
        const left = Math.max(delivered - (claimed.get(item.id) ?? 0), 0);
        return [item.id, { delivered, reportable: open ? left : 0, fresh }] as const;
      }),
    ),
  };
}
