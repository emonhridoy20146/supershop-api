/**
 * INT-06 (task 7.16 part 3, D-186): the electronic shelf label feed. For each branch with
 * `display.eslEnabled`, the label of every listed SKU is priced by the same engine as the till
 * (one unit, no customer, automatic line promotions), with its primary barcode and planogram
 * location. A refresh (every 5 minutes, or on demand) compares each label with what was last
 * sent and appends `added` / `changed` / `removed` changes numbered per branch. The ESL system
 * pulls the feed after its last number, and reports which labels it showed or failed on.
 */
import {
  BUSINESS_RULES,
  canonicalJson,
  type EslAckBody,
  type EslAckResultDto,
  type EslChangeDto,
  type EslChangeKind,
  type eslExportQuerySchema,
  type eslFeedQuerySchema,
  type EslFeedDto,
  type EslLabelContent,
  type EslLabelDto,
  type eslLabelListQuerySchema,
  type EslLabelStatus,
  type EslRefreshResultDto,
  type EslSummaryDto,
  ESL_LABEL_STATUSES,
  type PosCatalogItemDto,
  type PricingPromotion,
  priceCart,
  sha256Hex,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { ruleError } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import { type AuthedContext, type RequestContext, systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { resolveBranchId } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import * as snapshot from "../pos/snapshot.service";
import { rowsOf, type SqlRow } from "../reports/report-kit";
import * as repository from "./esl.repository";
import { firstPlacements } from "./planogram.service";

const UNIT_MILLI = 1000;

async function assertEnabled(branchId: string): Promise<void> {
  if (!(await getSetting("display.eslEnabled", branchId))) {
    throw ruleError(BUSINESS_RULES.ESL_DISABLED, "Shelf labels are off for this branch", {
      branchId,
    });
  }
}

function primaryBarcode(item: PosCatalogItemDto): string | null {
  const single = item.barcodes.find((code) => code.packQtyMilli === UNIT_MILLI);
  return (single ?? item.barcodes[0])?.code ?? null;
}

/** Shelf price without the engine: branch, else zone, else base (as the till starts from). */
function listPriceOf(item: PosCatalogItemDto): number {
  return item.branchPricePaisa ?? item.zonePricePaisa ?? item.basePricePaisa;
}

/** What every label of the branch (or of the SKUs given) should show now. */
export async function labelsOf(
  branchId: string,
  now: Date,
  variantIds: readonly string[] | "all" = "all",
): Promise<EslLabelContent[]> {
  const today = snapshot.todayOf(now);
  const { items } = await snapshot.pricingItems(db, {
    branchId,
    variantIds,
    today,
    withStock: false,
  });
  const promotions = await snapshot.pricingPromotions(db, { branchId, now, until: now });
  const rules = await snapshot.pricingRules(db, { branchId, userId: null });
  const places = await firstPlacements(db, branchId);
  const promotionBy = new Map<string, PricingPromotion>(
    promotions.map((promotion) => [promotion.id, promotion]),
  );
  const itemBy = new Map(items.map((item) => [item.variantId, item]));
  // Each label is priced against its own item (and a bundle's parts): one small cart per SKU.
  const scopeOf = (item: PosCatalogItemDto): PosCatalogItemDto[] => [
    item,
    ...(item.bundle?.components ?? [])
      .map((part) => itemBy.get(part.variantId))
      .filter((part): part is PosCatalogItemDto => part !== undefined),
  ];
  return items.map((item): EslLabelContent => {
    const priced = priceCart(
      {
        branchId,
        channel: "pos",
        at: now.toISOString(),
        customerId: null,
        lines: [{ id: item.variantId, variantId: item.variantId, qtyMilli: UNIT_MILLI }],
        payments: [],
        couponCodes: [],
      },
      { items: scopeOf(item), promotions, coupons: [], customer: null },
      rules,
    );
    const line = priced.lines.find((priced) => priced.sourceLineId === item.variantId);
    const promotion =
      line?.promotionId && line.lineDiscountPaisa > 0 ? promotionBy.get(line.promotionId) : null;
    const place = places.get(item.variantId);
    return {
      variantId: item.variantId,
      sku: item.sku,
      name: item.name,
      barcode: primaryBarcode(item),
      unitCode: item.unitCode,
      pricePaisa: line?.lineTotalPaisa ?? listPriceOf(item),
      regularPricePaisa: line?.unitPricePaisa ?? listPriceOf(item),
      mrpPaisa: line?.mrpPaisa ?? item.mrpPaisa,
      promotion: promotion
        ? { id: promotion.id, name: promotion.name, endsAt: promotion.endsAt }
        : null,
      location: place
        ? {
            fixtureCode: place.fixture.code,
            aisle: place.aisle,
            bay: place.bay,
            shelf: place.shelf,
            position: place.position,
          }
        : null,
      saleBlocked: item.status === "blocked" || item.saleBlockedReason !== null,
    };
  });
}

const hashOf = (label: EslLabelContent) => sha256Hex(canonicalJson(label));

/** Brings the branch's labels up to date and appends the changes to its feed. */
export async function refreshBranch(
  context: RequestContext,
  branchId: string,
  now: Date = new Date(),
): Promise<EslRefreshResultDto> {
  const labels = await labelsOf(branchId, now);
  return db.transaction(async (tx) => {
    let seq = await repository.lockFeed(tx, branchId);
    const current = await repository.labelHashes(tx, branchId);
    const wanted = new Set(labels.map((label) => label.variantId));
    const next = () => {
      seq += 1;
      return seq;
    };
    const changes: { kind: EslChangeKind; label: EslLabelContent; hash: string }[] = [];
    labels.forEach((label) => {
      const hash = hashOf(label);
      const before = current.get(label.variantId);
      if (before === hash) return;
      changes.push({ kind: before === undefined ? "added" : "changed", label, hash });
    });
    const removed = [...current.keys()].filter((variantId) => !wanted.has(variantId));
    const numbered = changes.map((change) => ({ ...change, seq: next() }));
    const removedNumbered = removed.map((variantId) => ({ variantId, seq: next() }));
    await repository.insertChanges(tx, [
      ...numbered.map((change) => ({
        branchId,
        seq: change.seq,
        kind: change.kind,
        variantId: change.label.variantId,
        content: change.label,
      })),
      ...removedNumbered.map((change) => ({
        branchId,
        seq: change.seq,
        kind: "removed" as const,
        variantId: change.variantId,
        content: null,
      })),
    ]);
    await repository.upsertLabels(
      tx,
      numbered.map((change) => ({
        branchId,
        variantId: change.label.variantId,
        hash: change.hash,
        content: change.label,
        seq: change.seq,
        status: "pending" as const,
        changedAt: now,
      })),
    );
    await repository.deleteLabels(tx, branchId, removed);
    await repository.saveFeed(tx, branchId, seq, now);
    const result = {
      branchId,
      added: numbered.filter((change) => change.kind === "added").length,
      changed: numbered.filter((change) => change.kind === "changed").length,
      removed: removed.length,
    };
    if (numbered.length + removed.length > 0) {
      await audit.record(tx, context, {
        action: "esl.refreshed",
        entityType: "esl_feed",
        entityId: null,
        branchId,
        after: { ...result, lastSeq: seq },
      });
    }
    return result;
  });
}

export async function refresh(
  context: AuthedContext,
  branchId: string,
): Promise<EslRefreshResultDto> {
  const branch = resolveBranchId(context, branchId);
  await assertEnabled(branch);
  return refreshBranch(context, branch);
}

/** Job `esl-refresh`: every active branch with shelf labels on. */
export async function refreshAll(now: Date = new Date()) {
  const branches = await rowsOf(db, sql`select id::text from branches where is_active order by id`);
  const context = systemContext("job:esl-refresh");
  const results = await branches.reduce<Promise<EslRefreshResultDto[]>>(async (done, row) => {
    const list = await done;
    const branchId = String(row.id);
    if (!(await getSetting("display.eslEnabled", branchId))) return list;
    return [...list, await refreshBranch(context, branchId, now)];
  }, Promise.resolve([]));
  return {
    branches: results.length,
    changes: results.reduce(
      (sum, result) => sum + result.added + result.changed + result.removed,
      0,
    ),
  };
}

function changeDto(row: SqlRow): EslChangeDto {
  return {
    seq: Number(row.seq),
    kind: String(row.kind) as EslChangeKind,
    variantId: String(row.variant_id),
    label: (row.content ?? null) as EslLabelContent | null,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export async function feed(
  context: AuthedContext,
  query: z.output<typeof eslFeedQuerySchema>,
): Promise<EslFeedDto> {
  const branchId = resolveBranchId(context, query.branchId);
  const rows = await repository.changesAfter(db, branchId, query.after, query.limit + 1);
  const changes = rows.slice(0, query.limit).map(changeDto);
  return {
    branchId,
    changes,
    nextAfter: changes.at(-1)?.seq ?? query.after,
    hasMore: rows.length > query.limit,
  };
}

export async function acknowledge(
  context: AuthedContext,
  body: EslAckBody,
): Promise<EslAckResultDto> {
  const branchId = resolveBranchId(context, body.branchId);
  const failedSeqs = body.failed.map((failure) => failure.seq);
  const known = await repository.changesBySeq(db, branchId, [...body.shown, ...failedSeqs]);
  const removedSeqs = new Set(
    known.filter((row) => row.kind === "removed").map((row) => Number(row.seq)),
  );
  return db.transaction(async (tx) => {
    const shown = await repository.markLabels(tx, branchId, body.shown, { status: "shown" });
    const failed = await body.failed.reduce<Promise<number[]>>(async (done, failure) => {
      const list = await done;
      const marked = await repository.markLabels(tx, branchId, [failure.seq], {
        status: "failed",
        failure: failure.error,
      });
      return [...list, ...marked];
    }, Promise.resolve([]));
    const removedShown = body.shown.filter((seq) => removedSeqs.has(seq));
    const counted = new Set([...shown, ...failed, ...removedShown]);
    const ignored = [...body.shown, ...failedSeqs].filter((seq) => !counted.has(seq));
    if (failed.length > 0) {
      await audit.record(tx, context, {
        action: "esl.acknowledged",
        entityType: "esl_feed",
        entityId: null,
        branchId,
        after: {
          shown: shown.length + removedShown.length,
          failed: body.failed.filter((failure) => failed.includes(failure.seq)),
        },
      });
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId,
        type: "esl.label_failed",
        title: `${failed.length} shelf label(s) could not be updated`,
        body: "Check those shelf labels: the till price may differ from the shelf.",
        link: "/inventory/shelf-labels?status=failed",
        data: { branchId, seqs: failed },
      });
    }
    return {
      shown: shown.length + removedShown.length,
      failed: failed.length,
      ignored,
    };
  });
}

function labelDto(row: SqlRow): EslLabelDto {
  return {
    variantId: String(row.variant_id),
    label: row.content as EslLabelContent,
    seq: Number(row.seq),
    status: String(row.status) as EslLabelStatus,
    changedAt: new Date(String(row.changed_at)).toISOString(),
    shownAt: row.shown_at ? new Date(String(row.shown_at)).toISOString() : null,
    failure: row.failure === null || row.failure === undefined ? null : String(row.failure),
  };
}

export async function labels(
  context: AuthedContext,
  query: z.output<typeof eslLabelListQuerySchema>,
): Promise<{ rows: EslLabelDto[]; total: number }> {
  const branchId = resolveBranchId(context, query.branchId);
  const { rows, total } = await repository.listLabels(
    db,
    branchId,
    { status: query.status, search: query.q ? likePattern(query.q) : undefined },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(labelDto), total };
}

export async function summary(
  context: AuthedContext,
  branchIdQuery: string | undefined,
): Promise<EslSummaryDto> {
  const branchId = resolveBranchId(context, branchIdQuery);
  const rows = await repository.statusCounts(db, branchId);
  const feedRow = await repository.feedOf(db, branchId);
  const byStatus = new Map(rows.map((row) => [String(row.status), row]));
  const pending = byStatus.get("pending");
  return {
    branchId,
    enabled: await getSetting("display.eslEnabled", branchId),
    counts: Object.fromEntries(
      ESL_LABEL_STATUSES.map((status) => [status, Number(byStatus.get(status)?.count ?? 0)]),
    ) as Record<EslLabelStatus, number>,
    oldestPendingAt: pending?.oldest ? new Date(String(pending.oldest)).toISOString() : null,
    lastRefreshAt: feedRow?.last_refresh_at
      ? new Date(String(feedRow.last_refresh_at)).toISOString()
      : null,
  };
}

const CSV_COLUMNS = [
  "variant_id",
  "sku",
  "barcode",
  "name",
  "unit",
  "price_paisa",
  "regular_price_paisa",
  "mrp_paisa",
  "promotion",
  "promotion_ends_at",
  "fixture",
  "aisle",
  "bay",
  "shelf",
  "position",
  "sale_blocked",
  "seq",
] as const;

/**
 * Spreadsheet formula injection: a leading =, +, - or @ is quoted with an apostrophe.
 * Matches "=SUM(A1)", "-5"; rejects "Rice 5kg". https://regex101.com/?regex=%5E%5B%3D%2B%5C-%40%5D&testString=%3DSUM(A1)%0A-5%0ARice%205kg
 */
const FORMULA_START = /^[=+\-@]/;
/**
 * Cells with a quote, comma or line break are wrapped in quotes.
 * Matches "Oil, 1L", 'say "hi"'; rejects "Oil 1L". https://regex101.com/?regex=%5B%22%2C%5Cr%5Cn%5D&testString=Oil%2C%201L%0AOil%201L
 */
const NEEDS_QUOTES = /[",\r\n]/;

export function csvCell(value: string | number | boolean | null): string {
  const raw = value === null ? "" : String(value);
  const safe = FORMULA_START.test(raw) ? `'${raw}` : raw;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function csvRow(label: EslLabelContent, seq: number): string {
  const cells = [
    label.variantId,
    label.sku,
    label.barcode,
    label.name,
    label.unitCode,
    label.pricePaisa,
    label.regularPricePaisa,
    label.mrpPaisa,
    label.promotion?.name ?? null,
    label.promotion?.endsAt ?? null,
    label.location?.fixtureCode ?? null,
    label.location?.aisle ?? null,
    label.location?.bay ?? null,
    label.location?.shelf ?? null,
    label.location?.position ?? null,
    label.saleBlocked,
    seq,
  ];
  return cells.map(csvCell).join(",");
}

/** Every current label of the branch, for a full load into the ESL system. */
export async function exportLabels(
  context: AuthedContext,
  query: z.output<typeof eslExportQuerySchema>,
): Promise<
  | { format: "json"; data: { branchId: string; lastSeq: number; labels: EslLabelContent[] } }
  | { format: "csv"; bytes: Buffer; fileName: string; contentType: string }
> {
  const branchId = resolveBranchId(context, query.branchId);
  const rows = await repository.allLabels(db, branchId);
  const feedRow = await repository.feedOf(db, branchId);
  const lastSeq = Number(feedRow?.last_seq ?? 0);
  if (query.format === "json") {
    return {
      format: "json",
      data: { branchId, lastSeq, labels: rows.map((row) => row.content as EslLabelContent) },
    };
  }
  const lines = [
    CSV_COLUMNS.join(","),
    ...rows.map((row) => csvRow(row.content as EslLabelContent, Number(row.seq))),
  ];
  return {
    format: "csv",
    bytes: Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8"),
    fileName: `shelf-labels-${lastSeq}.csv`,
    contentType: "text/csv; charset=utf-8",
  };
}
