/**
 * The webhook outbox (INT-05; task 7.16, D-183). `audit.record` calls `enqueue` for every audited
 * change, in the same transaction: when the action is a webhook event, one delivery row is written
 * per active endpoint that subscribes to it (and covers its branch). The `webhook-deliver` job
 * sends them, so a rolled-back change never raises an event and a committed one always does.
 */
import { isWebhookEvent } from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { webhookDeliveries } from "../../db/schema";
import { newId } from "../../lib/ids";
import { rowsOf } from "../reports/report-kit";

export interface OutboxEntry {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly branchId: string | null;
  readonly at: Date;
  readonly data: unknown;
}

export async function enqueue(tx: Tx, entry: OutboxEntry): Promise<number> {
  if (!isWebhookEvent(entry.action)) return 0;
  const endpoints = await rowsOf(
    tx,
    sql`select id::text from webhook_endpoints
      where is_active and ${entry.action} = any(events)
        and (branch_ids is null or ${entry.branchId}::uuid is null
          or ${entry.branchId}::uuid = any(branch_ids))`,
  );
  if (endpoints.length === 0) return 0;
  await tx.insert(webhookDeliveries).values(
    endpoints.map((endpoint) => {
      const id = newId();
      return {
        id,
        endpointId: String(endpoint.id),
        event: entry.action,
        branchId: entry.branchId,
        payload: {
          id,
          event: entry.action,
          occurredAt: entry.at.toISOString(),
          branchId: entry.branchId,
          entity: { type: entry.entityType, id: entry.entityId },
          data: entry.data ?? null,
        },
        nextAttemptAt: entry.at,
      };
    }),
  );
  return endpoints.length;
}
