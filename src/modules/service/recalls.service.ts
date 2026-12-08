/**
 * SVC-05 (task 7.15, D-182): product recalls. Opening a recall blocks its SKUs and batches in the
 * stock ledger at once — sales, repacks and production refuse them in every branch (returns to
 * the supplier, destruction, transfers and moves still take them) — finds the sales that took the
 * stock, and tells the buyers (transactional SMS, once each). Closing it lifts the block.
 * SVC-08 (task 7.E18, D-219): the notice to the regulator is due within
 * `sales.recallAuthorityNoticeHours` of opening (managers are alerted when late), and with
 * `sales.recallCloseNeedsNotices` a recall closes only once the authority and public notices are
 * recorded (append-only).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  type RecallAuthority,
  type RecallAuthorityMethod,
  type RecallDisclosureDto,
  type recallDisclosureBodySchema,
  type RecallDisclosureKind,
  type RecallPublicChannel,
  type closeRecallBodySchema,
  type createRecallBodySchema,
  type RecallDto,
  type recallListQuerySchema,
  type RecallNotifyResultDto,
  type recallNotifyBodySchema,
  type RecallSaleDto,
  type recallSalesQuerySchema,
  type RecallSeverity,
  type RecallStatus,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { fieldError } from "../catalog/common";
import { assertBranchInScope } from "../inventory/scope";
import { sendMessage } from "../messaging/messaging.service";
import { notify } from "../notifications/notify";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repository from "./recalls.repository";

/** Buyers told per call; the caller calls again while `remaining` is above zero. */
const NOTICES_PER_CALL = 200;
const HOUR_MS = 3_600_000;

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const itemKey = (variantId: unknown, batchNo: unknown) =>
  `${String(variantId)}|${batchNo === null ? "" : String(batchNo)}`;

function disclosureDto(row: SqlRow): RecallDisclosureDto {
  return {
    id: String(row.id),
    kind: String(row.kind) as RecallDisclosureKind,
    authority: text(row.authority) as RecallAuthority | null,
    method: text(row.method) as RecallAuthorityMethod | null,
    channel: text(row.channel) as RecallPublicChannel | null,
    recipient: String(row.recipient),
    reference: text(row.reference),
    madeAt: new Date(String(row.made_at)).toISOString(),
    summary: String(row.summary),
    fileIds: (row.file_ids as string[] | null) ?? [],
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

/** When the authority must be told: stored at opening; older recalls use the current setting. */
async function authorityDueAt(row: SqlRow): Promise<Date> {
  if (row.authority_notice_due_at !== null && row.authority_notice_due_at !== undefined) {
    return new Date(String(row.authority_notice_due_at));
  }
  const hours = await getSetting("sales.recallAuthorityNoticeHours");
  return new Date(new Date(String(row.opened_at)).getTime() + hours * HOUR_MS);
}

async function dto(context: AuthedContext, row: SqlRow): Promise<RecallDto> {
  const id = String(row.id);
  const branchIds = listBranchScope(context, undefined);
  const [items, stock, sold, counts, disclosures, dueAt] = await Promise.all([
    repository.itemsOf(db, [id]),
    repository.onHand(db, id, branchIds),
    repository.soldPerItem(db, id, branchIds),
    repository.affectedCounts(db, id, branchIds),
    repository.disclosuresOf(db, id),
    authorityDueAt(row),
  ]);
  return {
    id,
    number: String(row.number),
    reason: String(row.reason),
    severity: String(row.severity) as RecallSeverity,
    customerAction: String(row.customer_action),
    status: String(row.status) as RecallStatus,
    items: items.map((item) => {
      const key = itemKey(item.variant_id, item.batch_no);
      return {
        variant: { id: String(item.variant_id), sku: String(item.sku), name: String(item.name) },
        batchNo: text(item.batch_no),
        onHand: stock
          .filter((level) => itemKey(level.variant_id, level.batch_no) === key)
          .map((level) => ({
            branch: { id: String(level.branch_id), name: String(level.branch_name) },
            qtyMilli: num(level.qty),
          })),
        soldQtyMilli: num(
          sold.find((line) => itemKey(line.variant_id, line.batch_no) === key)?.qty,
        ),
      };
    }),
    salesCount: counts.sales,
    customersCount: counts.customers,
    notifiedCount: counts.notified,
    openedBy: { id: String(row.opened_by), name: String(row.opened_name) },
    openedAt: new Date(String(row.opened_at)).toISOString(),
    closedBy:
      row.closed_by === null ? null : { id: String(row.closed_by), name: String(row.closed_name) },
    closedAt: row.closed_at === null ? null : new Date(String(row.closed_at)).toISOString(),
    closeNote: text(row.close_note),
    authorityNoticeDueAt: dueAt.toISOString(),
    authorityNotified: disclosures.some((disclosure) => disclosure.kind === "authority"),
    publicNoticeGiven: disclosures.some((disclosure) => disclosure.kind === "public"),
    disclosures: disclosures.map(disclosureDto),
  };
}

export async function get(context: AuthedContext, id: string): Promise<RecallDto> {
  const row = await repository.findRecall(db, id);
  if (!row) throw notFound("Recall");
  return dto(context, row);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof recallListQuerySchema>,
): Promise<{ rows: RecallDto[]; total: number }> {
  const { rows, total } = await repository.listRecalls(
    db,
    {
      status: query.status,
      variantId: query.variantId,
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: await Promise.all(rows.map((row) => dto(context, row))), total };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createRecallBodySchema>,
): Promise<{ recall: RecallDto; created: boolean }> {
  if (await repository.findRecall(db, body.id)) {
    return { recall: await get(context, body.id), created: false };
  }
  const variantIds = [...new Set(body.items.map((item) => item.variantId))];
  if ((await repository.variantsExist(db, variantIds)) !== variantIds.length) {
    throw notFound("Product");
  }
  const branchId =
    context.branchId ?? (await repository.firstBranch(db, listBranchScope(context, undefined)));
  if (!branchId) throw forbidden("You have no branch to open a recall from");
  const noticeHours = await getSetting("sales.recallAuthorityNoticeHours");
  const openedAt = new Date();
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "recall",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertRecall(tx, {
      id: body.id,
      number,
      reason: body.reason,
      severity: body.severity,
      customerAction: body.customerAction,
      openedBy: context.actor.id,
      openedAt,
      authorityNoticeDueAt: new Date(openedAt.getTime() + noticeHours * HOUR_MS),
    });
    await repository.insertItems(
      tx,
      body.items.map((item) => ({
        id: newId(),
        recallId: body.id,
        variantId: item.variantId,
        batchNo: item.batchNo,
      })),
    );
    await audit.record(tx, context, {
      action: "recall.opened",
      entityType: "recall",
      entityId: body.id,
      branchId,
      after: { number, severity: body.severity, items: body.items },
    });
    const holding = await repository.branchesHolding(tx, body.id);
    await Promise.all(
      holding.map((holder) =>
        notify(tx, {
          audience: { roleKey: "manager" },
          branchId: holder,
          type: "recall.opened",
          title: `Product recall ${number}: take the stock off the shelf`,
          body: body.reason,
          link: `/service/recalls/${body.id}`,
          data: { recallId: body.id },
          key: `recall.opened:${body.id}`,
        }),
      ),
    );
  });
  return { recall: await get(context, body.id), created: true };
}

export async function sales(
  context: AuthedContext,
  id: string,
  query: z.output<typeof recallSalesQuerySchema>,
): Promise<{ rows: RecallSaleDto[]; total: number }> {
  if (!(await repository.findRecall(db, id))) throw notFound("Recall");
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.affectedSales(
    db,
    id,
    listBranchScope(context, query.branchId),
    { direction: query.sort.direction, ...pageWindow(query) },
  );
  return {
    rows: rows.map((row) => ({
      sale: { id: String(row.sale_id), number: String(row.sale_number) },
      branch: { id: String(row.branch_id), name: String(row.branch_name) },
      soldAt: new Date(String(row.sold_at)).toISOString(),
      customer:
        row.customer_id === null
          ? null
          : {
              id: String(row.customer_id),
              name: String(row.customer_name),
              phone: text(row.customer_phone),
            },
      variant: { id: String(row.variant_id), sku: String(row.sku) },
      batchNo: text(row.batch_no),
      qtyMilli: num(row.qty),
      notified: row.notified === true,
    })),
    total,
  };
}

/** Tells the next buyers (up to 200 a call). Each buyer is told once; failures may be retried. */
export async function notifyBuyers(
  context: AuthedContext,
  id: string,
  body: z.output<typeof recallNotifyBodySchema>,
): Promise<RecallNotifyResultDto> {
  const recall = await repository.findRecall(db, id);
  if (!recall) throw notFound("Recall");
  if (recall.status !== "open") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This recall is closed");
  }
  const { rows, remaining } = await repository.customersToNotify(db, id, {
    retryFailed: body.retryFailed,
    limit: NOTICES_PER_CALL,
  });
  const outcomes = await rows.reduce<
    Promise<{ sent: number; failed: number; unreachable: number }>
  >(
    async (tally, buyer) => {
      const so = await tally;
      const reachable = buyer.phone !== null || buyer.email !== null;
      const result = reachable
        ? await sendMessage({
            template: "product_recall",
            values: {
              name: String(buyer.name),
              product: String(buyer.skus),
              batch: String(buyer.batches),
              action: String(recall.customer_action),
            },
            channels: ["sms", "email"],
            customerId: String(buyer.customer_id),
            branchId: String(buyer.branch_id),
            related: { type: "recall", id },
          })
        : null;
      const sent = result !== null && result.channel !== null;
      await repository.insertNotice(db, {
        id: newId(),
        recallId: id,
        customerId: String(buyer.customer_id),
        messageId: result?.id ?? null,
        sent,
        createdBy: context.actor.id,
      });
      return {
        sent: so.sent + (sent ? 1 : 0),
        failed: so.failed + (reachable && !sent ? 1 : 0),
        unreachable: so.unreachable + (reachable ? 0 : 1),
      };
    },
    Promise.resolve({ sent: 0, failed: 0, unreachable: 0 }),
  );
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "recall.customers_notified",
      entityType: "recall",
      entityId: id,
      branchId: null,
      after: { ...outcomes, remaining },
    });
  });
  return { ...outcomes, remaining };
}

export async function close(
  context: AuthedContext,
  id: string,
  body: z.output<typeof closeRecallBodySchema>,
): Promise<RecallDto> {
  await db.transaction(async (tx) => {
    const recall = await repository.lockRecall(tx, id);
    if (!recall) throw notFound("Recall");
    if (recall.status !== "open") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This recall is already closed");
    }
    if (await getSetting("sales.recallCloseNeedsNotices")) {
      const kinds = new Set((await repository.disclosuresOf(tx, id)).map((row) => row.kind));
      const missing = (["authority", "public"] as const).filter((kind) => !kinds.has(kind));
      if (missing.length > 0) {
        throw ruleError(
          BUSINESS_RULES.RECALL_NOTICES_MISSING,
          "Record the notice to the authority and the public notice before closing the recall",
          { missing },
        );
      }
    }
    await repository.updateRecall(tx, id, {
      status: "closed",
      closedBy: context.actor.id,
      closedAt: new Date(),
      closeNote: body.note,
    });
    await audit.record(tx, context, {
      action: "recall.closed",
      entityType: "recall",
      entityId: id,
      branchId: null,
      before: { status: "open" },
      after: { status: "closed", note: body.note },
    });
  });
  return get(context, id);
}

/** SVC-08: records a notice given to the authority or the public; idempotent by id. */
export async function addDisclosure(
  context: AuthedContext,
  id: string,
  body: z.output<typeof recallDisclosureBodySchema>,
): Promise<RecallDto> {
  const existing = await repository.disclosureById(db, body.id);
  if (existing) {
    if (existing.recallId !== id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "That id belongs to another recall");
    }
    return get(context, id);
  }
  if (new Date(body.madeAt) > new Date()) {
    throw fieldError("madeAt", "A notice cannot be in the future");
  }
  await db.transaction(async (tx) => {
    const recall = await repository.lockRecall(tx, id);
    if (!recall) throw notFound("Recall");
    if (new Date(body.madeAt) < recall.openedAt) {
      throw fieldError("madeAt", "The notice cannot be before the recall was opened");
    }
    await repository.insertDisclosure(tx, {
      id: body.id,
      recallId: id,
      kind: body.kind,
      authority: body.authority,
      method: body.method,
      channel: body.channel,
      recipient: body.recipient,
      reference: body.reference,
      madeAt: new Date(body.madeAt),
      summary: body.summary,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await repository.updateRecall(tx, id, {});
    await audit.record(tx, context, {
      action: "recall.disclosure_recorded",
      entityType: "recall",
      entityId: id,
      branchId: null,
      after: {
        disclosureId: body.id,
        kind: body.kind,
        authority: body.authority,
        channel: body.channel,
        madeAt: body.madeAt,
      },
    });
  });
  return get(context, id);
}

/** Job `service-deadlines`: alerts managers once when a recall's authority notice is late. */
export async function alertAuthorityNotices(now = new Date()): Promise<number> {
  const rows = await repository.authorityNoticeOverdue(db, now);
  await Promise.all(
    rows.map(async (row) => {
      const recallId = String(row.id);
      await db.transaction(async (tx) => {
        const holding = await repository.branchesHolding(tx, recallId);
        const branches = holding.length > 0 ? holding : [null];
        await Promise.all(
          branches.map((branchId) =>
            notify(tx, {
              audience: { roleKey: "manager" },
              branchId,
              type: "recall.authority_overdue",
              title: `Recall ${String(row.number)}: the authority has not been told yet`,
              link: `/service/recalls/${recallId}`,
              data: { recallId },
              key: `recall.authority_overdue:${recallId}:${branchId ?? "all"}`,
            }),
          ),
        );
        await repository.updateRecall(tx, recallId, { authorityAlertedAt: now });
      });
    }),
  );
  return rows.length;
}
