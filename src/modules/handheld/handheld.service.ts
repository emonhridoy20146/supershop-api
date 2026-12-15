import {
  orderListQuerySchema,
  pickListListQuerySchema,
  putawayListQuerySchema,
  shipmentListQuerySchema,
  stockCountListQuerySchema,
  type HandheldCountedTask,
  type HandheldSummaryDto,
  type Permission,
} from "@supershop/shared";
import type { AuthedContext } from "../../lib/request-context";
import * as fieldSales from "../b2b/field-sales.service";
import * as stockCounts from "../inventory/stock-counts.service";
import * as orders from "../orders/orders.service";
import * as picking from "../warehouse/picking.service";
import * as putaway from "../warehouse/putaway.service";
import * as shipments from "../warehouse/shipments.service";

/** Only the total is wanted: one row per page keeps each count cheap. */
const ONE = { pageSize: 1 } as const;

/**
 * Each task's count comes from the same list, with the same filters, that its handheld screen
 * shows (web/src/features/handheld), so the number on the tile is what the screen lists. A task
 * is counted only for someone who may do it and read its list, as its screen requires.
 */
const COUNTERS: readonly {
  readonly task: HandheldCountedTask;
  readonly needs: readonly Permission[];
  readonly count: (context: AuthedContext, branchId: string) => Promise<number>;
}[] = [
  {
    task: "delivery",
    needs: ["order.deliver", "order.view"],
    count: async (context, branchId) =>
      (
        await orders.list(
          context,
          orderListQuerySchema.parse({
            ...ONE,
            branchId,
            assignedTo: context.actor.id,
            status: "open",
          }),
        )
      ).total,
  },
  {
    task: "field-sales",
    needs: ["field_sales.access"],
    count: async (context) =>
      (await fieldSales.fieldDay(context)).beats
        .flatMap((beat) => beat.stops)
        .filter((stop) => !stop.visitedToday).length,
  },
  {
    task: "putaway",
    needs: ["putaway.perform", "warehouse.view"],
    count: async (context, branchId) =>
      (
        await putaway.list(
          context,
          putawayListQuerySchema.parse({ ...ONE, branchId, status: "open" }),
        )
      ).total,
  },
  {
    task: "pick",
    needs: ["pick.perform", "warehouse.view"],
    count: async (context, branchId) => {
      const totals = await Promise.all(
        (["open", "picking"] as const).map(
          async (status) =>
            (
              await picking.list(
                context,
                pickListListQuerySchema.parse({ ...ONE, branchId, status }),
              )
            ).total,
        ),
      );
      return totals.reduce((sum, total) => sum + total, 0);
    },
  },
  {
    task: "receive",
    needs: ["shipment.receive"],
    count: async (context, branchId) =>
      (
        await shipments.list(
          context,
          shipmentListQuerySchema.parse({
            ...ONE,
            branchId,
            direction: "in",
            status: "dispatched",
          }),
        )
      ).total,
  },
  {
    task: "count",
    needs: ["stock.count", "stock.view"],
    count: async (context, branchId) =>
      (
        await stockCounts.list(
          context,
          stockCountListQuerySchema.parse({ ...ONE, branchId, status: "open" }),
        )
      ).total,
  },
];

/** Waiting work per handheld task, in the branch the handheld works in (design pass S2). */
export async function summary(
  context: AuthedContext,
  branchId: string,
): Promise<HandheldSummaryDto> {
  const allowed = COUNTERS.filter((counter) =>
    counter.needs.every((permission) => context.actor.permissions.has(permission)),
  );
  const totals = await Promise.all(allowed.map((counter) => counter.count(context, branchId)));
  return {
    counts: Object.fromEntries(allowed.map((counter, index) => [counter.task, totals[index]])),
  };
}
