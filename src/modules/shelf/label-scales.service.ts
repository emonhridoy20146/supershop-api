/**
 * INT-12 (task 7.E17, D-217): label-printing scales, with the platform as the only PLU source.
 *
 * A scale's list is every SKU with a scale code that the till sells at its branch (blocked items
 * left out, optionally only some categories), each at the till's regular price for one unit —
 * the till adds its promotions to the printed amount, so the scale never carries a promotion
 * price. A bridge on the shop's network pulls the whole list, replaces every PLU on the scale with
 * it, and reports the load with the list's checksum. A scale gets nothing while it is inactive,
 * not linked to a legally verified weighing scale (CMP-03, `pos.labelScaleRequireVerification`),
 * or holds fewer PLUs than the list has. The `label-scale-check` job tells managers when a scale
 * prints an out-of-date list for longer than `pos.labelScaleStaleMinutes`.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  canonicalJson,
  type CreateLabelScaleBody,
  formatTakaPlain,
  type LabelScaleBlock,
  type LabelScaleDto,
  type LabelScaleFeedDto,
  type LabelScaleLoadBody,
  type LabelScaleLoadDto,
  type labelScaleListQuerySchema,
  type labelScaleLoadListQuerySchema,
  type LabelScaleLoadSummary,
  type LabelScalePluDto,
  type labelScalePluQuerySchema,
  type LabelScaleState,
  type PosCatalogItemDto,
  type PricingRules,
  paisa,
  priceCart,
  type ScalePluAttributesBody,
  type ScalePluAttributesDto,
  type ScaleValueKind,
  scaleLabelName,
  sha256Hex,
  type UpdateLabelScaleBody,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { likePattern } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "../catalog/common";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import * as snapshot from "../pos/snapshot.service";
import { csvCell } from "./esl.service";
import * as repository from "./label-scales.repository";
import type { LabelScaleLoadRow, LabelScaleRow, WeighingScaleRow } from "./label-scales.repository";

const UNIT_MILLI = 1000;
const MINUTE_MS = 60_000;
const SCALE_PAGE = "/inventory/label-scales";

// ------------------------------------------------------------------------------ PLU lists

/** Every PLU the branch's scales may hold, with the categories each SKU sits in. */
interface BranchPlus {
  readonly barcodeFormat: { readonly prefix: string; readonly valueKind: ScaleValueKind };
  readonly plus: readonly { readonly plu: LabelScalePluDto; readonly categoryIds: Set<string> }[];
}

export interface ScalePluList {
  readonly checksum: string;
  readonly barcodeFormat: BranchPlus["barcodeFormat"];
  readonly plus: readonly LabelScalePluDto[];
}

function regularPrice(
  item: PosCatalogItemDto,
  rules: PricingRules,
  branchId: string,
  now: Date,
): { unitPricePaisa: number; mrpPaisa: number | null } {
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
    { items: [item], promotions: [], coupons: [], customer: null },
    rules,
  );
  const line = priced.lines.find((priced) => priced.sourceLineId === item.variantId);
  return {
    unitPricePaisa: line?.unitPricePaisa ?? item.branchPricePaisa ?? item.basePricePaisa,
    mrpPaisa: line?.mrpPaisa ?? item.mrpPaisa,
  };
}

const sellable = (item: PosCatalogItemDto): item is PosCatalogItemDto & { scaleCode: string } =>
  typeof item.scaleCode === "string" &&
  item.bundle === null &&
  item.status !== "blocked" &&
  item.saleBlockedReason === null;

async function branchPlus(database: DbOrTx, branchId: string, now: Date): Promise<BranchPlus> {
  const { items } = await snapshot.pricingItems(database, {
    branchId,
    variantIds: "all",
    today: snapshot.todayOf(now),
    withStock: false,
  });
  const rules = await snapshot.pricingRules(database, { branchId, userId: null });
  const scaled = items.filter(sellable);
  const ids = scaled.map((item) => item.variantId);
  const attributes = await repository.attributesOf(database, ids);
  const shelfLives = await repository.shelfLives(database, ids);
  const plus = scaled
    .map((item) => {
      const extra = attributes.get(item.variantId);
      const price = regularPrice(item, rules, branchId, now);
      const plu: LabelScalePluDto = {
        plu: Number(item.scaleCode),
        scaleCode: item.scaleCode,
        variantId: item.variantId,
        sku: item.sku,
        labelName: extra?.labelName ?? scaleLabelName(item.name),
        name: item.name,
        pricing: item.saleType === "piece" ? "piece" : "weight",
        unitCode: item.unitCode,
        unitPricePaisa: price.unitPricePaisa,
        mrpPaisa: price.mrpPaisa,
        tareMilli: extra?.tareMilli ?? 0,
        useByDays: extra?.useByDays ?? shelfLives.get(item.variantId) ?? null,
        labelText: extra?.labelText ?? null,
      };
      return { plu, categoryIds: new Set(item.categoryIds) };
    })
    .sort((a, b) => a.plu.plu - b.plu.plu);
  return {
    barcodeFormat: {
      prefix: await getSetting("pos.scaleBarcodePrefix", branchId, database),
      valueKind: await getSetting("pos.scaleBarcodeValue", branchId, database),
    },
    plus,
  };
}

function listFor(scale: LabelScaleRow, source: BranchPlus): ScalePluList {
  const wanted = scale.categoryIds;
  const plus = source.plus
    .filter(
      (entry) =>
        wanted.length === 0 || wanted.some((categoryId) => entry.categoryIds.has(categoryId)),
    )
    .map((entry) => entry.plu);
  const checksum = sha256Hex(canonicalJson({ barcodeFormat: source.barcodeFormat, plus }));
  return { checksum, barcodeFormat: source.barcodeFormat, plus };
}

/** Works out the scale's list now and keeps its checksum as the current one. */
async function currentList(
  scale: LabelScaleRow,
  now: Date,
  cache: Map<string, Promise<BranchPlus>> = new Map(),
): Promise<ScalePluList> {
  const cached = cache.get(scale.branchId) ?? branchPlus(db, scale.branchId, now);
  cache.set(scale.branchId, cached);
  const list = listFor(scale, await cached);
  await repository.saveCurrent(db, scale.id, {
    checksum: list.checksum,
    pluCount: list.plus.length,
    at: now,
  });
  return list;
}

// ------------------------------------------------------------------------------ states

function blocksOf(input: {
  readonly scale: LabelScaleRow;
  readonly weighing: WeighingScaleRow | undefined;
  readonly requireVerification: boolean;
  readonly today: string;
  readonly pluCount: number | null;
}): LabelScaleBlock[] {
  const { scale, weighing } = input;
  const unverified = input.requireVerification && (!weighing || !weighing.isActive);
  const expired =
    input.requireVerification &&
    weighing !== undefined &&
    weighing.isActive &&
    weighing.expiresOn < input.today;
  const overCapacity = input.pluCount !== null && input.pluCount > scale.pluCapacity;
  const flags: Readonly<Record<LabelScaleBlock, boolean>> = {
    unverified,
    verification_expired: expired,
    over_capacity: overCapacity,
  };
  return (Object.keys(flags) as LabelScaleBlock[]).filter((block) => flags[block]);
}

function stateOf(
  scale: LabelScaleRow,
  blocks: readonly LabelScaleBlock[],
  last: LabelScaleLoadRow | undefined,
  good: LabelScaleLoadRow | undefined,
): LabelScaleState {
  if (!scale.isActive) return "inactive";
  if (blocks.length > 0) return "blocked";
  if (good && good.checksum === scale.currentChecksum) return "current";
  if (last?.status === "failed") return "failed";
  return good ? "out_of_date" : "never_loaded";
}

const loadSummary = (row: LabelScaleLoadRow | undefined): LabelScaleLoadSummary | null =>
  row
    ? {
        status: row.status,
        checksum: row.checksum,
        pluCount: row.pluCount,
        error: row.error,
        at: row.reportedAt.toISOString(),
      }
    : null;

interface DtoContext {
  readonly weighing: Map<string, WeighingScaleRow>;
  readonly last: Map<string, LabelScaleLoadRow>;
  readonly good: Map<string, LabelScaleLoadRow>;
  readonly requireVerification: boolean;
  readonly today: string;
}

async function dtoContext(rows: readonly LabelScaleRow[], now: Date): Promise<DtoContext> {
  const weighingIds = rows.flatMap((row) => (row.weighingScaleId ? [row.weighingScaleId] : []));
  const loads = await repository.lastLoads(
    db,
    rows.map((row) => row.id),
  );
  return {
    weighing: await repository.weighingScalesByIds(db, weighingIds),
    last: loads.last,
    good: loads.good,
    requireVerification: await getSetting("pos.labelScaleRequireVerification"),
    today: snapshot.todayOf(now),
  };
}

function scaleDto(row: LabelScaleRow, context: DtoContext): LabelScaleDto {
  const weighing = row.weighingScaleId ? context.weighing.get(row.weighingScaleId) : undefined;
  const blocks = row.isActive
    ? blocksOf({
        scale: row,
        weighing,
        requireVerification: context.requireVerification,
        today: context.today,
        pluCount: row.currentPluCount,
      })
    : [];
  const last = context.last.get(row.id);
  const good = context.good.get(row.id);
  return {
    id: row.id,
    branchId: row.branchId,
    code: row.code,
    name: row.name,
    vendor: row.vendor,
    model: row.model,
    host: row.host,
    port: row.port,
    categoryIds: row.categoryIds,
    pluCapacity: row.pluCapacity,
    weighingScaleId: row.weighingScaleId,
    verification: weighing
      ? {
          serialNo: weighing.serialNo,
          verificationNo: weighing.verificationNo,
          expiresOn: weighing.expiresOn,
          expired: weighing.expiresOn < context.today,
        }
      : null,
    note: row.note,
    isActive: row.isActive,
    state: stateOf(row, blocks, last, good),
    blocks,
    current:
      row.currentChecksum !== null && row.currentSince !== null
        ? {
            checksum: row.currentChecksum,
            pluCount: row.currentPluCount ?? 0,
            since: row.currentSince.toISOString(),
          }
        : null,
    lastLoad: loadSummary(last),
    lastGoodLoad: loadSummary(good),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function visibleScale(context: AuthedContext, id: string): Promise<LabelScaleRow> {
  const row = await repository.findScale(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Scale");
  return row;
}

async function oneDto(id: string, now: Date): Promise<LabelScaleDto> {
  const row = await repository.findScale(db, id);
  if (!row) throw notFound("Scale");
  return scaleDto(row, await dtoContext([row], now));
}

// ------------------------------------------------------------------------------ set-up

async function assertReferences(
  database: DbOrTx,
  branchId: string,
  values: {
    weighingScaleId?: string | null | undefined;
    categoryIds?: readonly string[] | undefined;
  },
): Promise<void> {
  if (values.weighingScaleId) {
    const found = await repository.weighingScalesByIds(database, [values.weighingScaleId]);
    const weighing = found.get(values.weighingScaleId);
    if (!weighing || weighing.branchId !== branchId) {
      throw fieldError("weighingScaleId", "Pick a weighing scale of this branch");
    }
  }
  if (values.categoryIds && values.categoryIds.length > 0) {
    const known = await repository.existingCategories(database, values.categoryIds);
    const missing = values.categoryIds.filter((categoryId) => !known.has(categoryId));
    if (missing.length > 0) throw fieldError("categoryIds", "Some categories do not exist");
  }
}

export async function create(
  context: AuthedContext,
  body: CreateLabelScaleBody,
  now: Date = new Date(),
): Promise<{ scale: LabelScaleDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findScale(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Scale");
    return { scale: await oneDto(body.id, now), created: false };
  }
  await assertReferences(db, body.branchId, body);
  if (await repository.codeTaken(db, body.branchId, body.code, null)) {
    throw duplicateError("code", "Another scale of this branch has this code");
  }
  await db.transaction(async (tx) => {
    await repository.insertScale(tx, {
      ...body,
      categoryIds: [...body.categoryIds],
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "label_scale.created",
      entityType: "label_scale",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  const row = await repository.findScale(db, body.id);
  if (row) await currentList(row, now);
  return { scale: await oneDto(body.id, now), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateLabelScaleBody,
  now: Date = new Date(),
): Promise<LabelScaleDto> {
  const visible = await visibleScale(context, id);
  const { ifUnmodifiedSince, ...changes } = body;
  await db.transaction(async (tx) => {
    const before = await repository.lockScale(tx, id);
    if (!before) throw notFound("Scale");
    assertFresh(before, ifUnmodifiedSince, "scale");
    await assertReferences(tx, before.branchId, changes);
    if (changes.code !== undefined && changes.code !== before.code) {
      if (await repository.codeTaken(tx, before.branchId, changes.code, id)) {
        throw duplicateError("code", "Another scale of this branch has this code");
      }
    }
    const patch = Object.fromEntries(
      Object.entries(changes).filter(([, value]) => value !== undefined),
    ) as Partial<LabelScaleRow>;
    await repository.updateScale(tx, id, {
      ...patch,
      updatedBy: context.actor.id,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "label_scale.updated",
      entityType: "label_scale",
      entityId: id,
      branchId: before.branchId,
      before: { ...before },
      after: { ...changes },
    });
  });
  const row = await repository.findScale(db, visible.id);
  if (row?.isActive) await currentList(row, now);
  return oneDto(id, now);
}

/** One scale, with its list worked out afresh. */
export async function get(
  context: AuthedContext,
  id: string,
  now: Date = new Date(),
): Promise<LabelScaleDto> {
  const row = await visibleScale(context, id);
  if (row.isActive) await currentList(row, now);
  return oneDto(id, now);
}

const ACTIVE_FILTER: Readonly<Record<"active" | "inactive" | "all", boolean | undefined>> = {
  active: true,
  inactive: false,
  all: undefined,
};

type ScaleSortField = z.output<typeof labelScaleListQuerySchema>["sort"]["field"];
const SORT_KEYS: Readonly<Record<ScaleSortField, (dto: LabelScaleDto) => string>> = {
  code: (dto) => dto.code,
  name: (dto) => dto.name.toLowerCase(),
  lastLoadAt: (dto) => dto.lastLoad?.at ?? "",
};

export async function list(
  context: AuthedContext,
  query: z.output<typeof labelScaleListQuerySchema>,
  now: Date = new Date(),
): Promise<{ rows: LabelScaleDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const branchIds = context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds];
  const rows = await repository.listScales(db, {
    branchIds,
    branchId: query.branchId,
    vendor: query.vendor,
    isActive: ACTIVE_FILTER[query.active],
    search: query.q ? likePattern(query.q) : undefined,
  });
  const dtoCtx = await dtoContext(rows, now);
  const keyOf = SORT_KEYS[query.sort.field];
  const sign = query.sort.direction === "asc" ? 1 : -1;
  const dtos = rows
    .map((row) => scaleDto(row, dtoCtx))
    .filter((dto) => query.state === undefined || dto.state === query.state)
    .sort((a, b) => sign * keyOf(a).localeCompare(keyOf(b)) || a.id.localeCompare(b.id));
  const start = (query.page - 1) * query.pageSize;
  return { rows: dtos.slice(start, start + query.pageSize), total: dtos.length };
}

// ------------------------------------------------------------------------------ the bridge

const CSV_COLUMNS = [
  "plu",
  "scale_code",
  "sku",
  "label_name",
  "pricing",
  "unit",
  "unit_price",
  "unit_price_paisa",
  "mrp",
  "tare_g",
  "use_by_days",
  "label_text",
] as const;

function csvRow(plu: LabelScalePluDto): string {
  return [
    plu.plu,
    plu.scaleCode,
    plu.sku,
    plu.labelName,
    plu.pricing,
    plu.unitCode,
    formatTakaPlain(paisa(plu.unitPricePaisa)),
    plu.unitPricePaisa,
    plu.mrpPaisa === null ? null : formatTakaPlain(paisa(plu.mrpPaisa)),
    plu.tareMilli,
    plu.useByDays,
    plu.labelText,
  ]
    .map(csvCell)
    .join(",");
}

/** The scale's whole PLU list for the bridge (or a manager's preview). */
export async function plus(
  context: AuthedContext,
  id: string,
  query: z.output<typeof labelScalePluQuerySchema>,
  now: Date = new Date(),
): Promise<
  | { format: "json"; data: LabelScaleFeedDto }
  | { format: "csv"; bytes: Buffer; fileName: string; checksum: string }
> {
  const row = await visibleScale(context, id);
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.LABEL_SCALE_BLOCKED, "This scale is switched off", {
      blocks: [],
      inactive: true,
    });
  }
  const list = await currentList(row, now);
  const refreshed = (await repository.findScale(db, id)) ?? row;
  const dto = scaleDto(refreshed, await dtoContext([refreshed], now));
  if (dto.blocks.length > 0) {
    throw ruleError(
      BUSINESS_RULES.LABEL_SCALE_BLOCKED,
      "This scale may not get PLUs until it is fixed",
      { blocks: dto.blocks, pluCount: list.plus.length, pluCapacity: row.pluCapacity },
    );
  }
  if (query.format === "csv") {
    const lines = [CSV_COLUMNS.join(","), ...list.plus.map(csvRow)];
    return {
      format: "csv",
      bytes: Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8"),
      fileName: `scale-${row.code}-plu.csv`,
      checksum: list.checksum,
    };
  }
  const unchanged = query.known === list.checksum;
  return {
    format: "json",
    data: {
      scaleId: row.id,
      branchId: row.branchId,
      code: row.code,
      vendor: row.vendor,
      checksum: list.checksum,
      generatedAt: now.toISOString(),
      unchanged,
      pluCount: list.plus.length,
      barcodeFormat: list.barcodeFormat,
      plus: unchanged ? [] : list.plus,
    },
  };
}

function loadDto(row: LabelScaleLoadRow, reporterName: string | null): LabelScaleLoadDto {
  return {
    id: row.id,
    scaleId: row.scaleId,
    checksum: row.checksum,
    status: row.status,
    pluCount: row.pluCount,
    error: row.error,
    bridge: row.bridge,
    wasCurrent: row.wasCurrent,
    reportedAt: row.reportedAt.toISOString(),
    reportedBy:
      row.reportedBy && reporterName !== null ? { id: row.reportedBy, name: reporterName } : null,
  };
}

/** The bridge reports what it loaded. */
export async function reportLoad(
  context: AuthedContext,
  id: string,
  body: LabelScaleLoadBody,
  now: Date = new Date(),
): Promise<LabelScaleDto> {
  const row = await visibleScale(context, id);
  const known = await repository.findLoad(db, body.id);
  if (known) {
    if (
      known.scaleId !== row.id ||
      known.checksum !== body.checksum ||
      known.status !== body.status
    ) {
      throw conflictError(
        CONFLICT_REASONS.ID_MISMATCH,
        "This load id was reported with other values",
      );
    }
    return oneDto(id, now);
  }
  const checksum = row.currentChecksum ?? (await currentList(row, now)).checksum;
  const wasCurrent = body.checksum === checksum;
  if (body.status === "loaded" && wasCurrent && body.pluCount !== row.currentPluCount) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "The scale holds a different number of PLUs than the list: report the load as failed",
      { expected: row.currentPluCount, reported: body.pluCount },
    );
  }
  await db.transaction(async (tx) => {
    await repository.insertLoad(tx, {
      id: body.id,
      scaleId: row.id,
      branchId: row.branchId,
      checksum: body.checksum,
      status: body.status,
      pluCount: body.pluCount,
      error: body.error,
      bridge: body.bridge,
      wasCurrent,
      reportedAt: now,
      reportedBy: context.actor.type === "staff" ? context.actor.id : null,
      apiKeyId: context.actor.apiKeyId ?? null,
    });
    if (body.status === "failed") {
      await audit.record(tx, context, {
        action: "label_scale.load_failed",
        entityType: "label_scale",
        entityId: row.id,
        branchId: row.branchId,
        after: { checksum: body.checksum, error: body.error, bridge: body.bridge },
      });
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: row.branchId,
        type: "label_scale.load_failed",
        title: `Scale ${row.code} could not load its PLUs`,
        body: `${body.error ?? "Load failed"}. Its labels may print old prices.`,
        link: `${SCALE_PAGE}/${row.id}`,
        data: { scaleId: row.id, checksum: body.checksum },
      });
    }
  });
  return oneDto(id, now);
}

export async function loads(
  context: AuthedContext,
  id: string,
  query: z.output<typeof labelScaleLoadListQuerySchema>,
): Promise<{ rows: LabelScaleLoadDto[]; total: number }> {
  const row = await visibleScale(context, id);
  const { rows, total } = await repository.listLoads(
    db,
    row.id,
    { status: query.status, ascending: query.sort.direction === "asc" },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { rows: rows.map((found) => loadDto(found.load, found.reporterName)), total };
}

// ------------------------------------------------------------------------------ PLU details

function attributesDto(
  variant: { id: string; scaleCode: string | null },
  row: repository.ScalePluAttributesRow | undefined,
): ScalePluAttributesDto {
  return {
    variantId: variant.id,
    scaleCode: variant.scaleCode,
    labelName: row?.labelName ?? null,
    tareMilli: row?.tareMilli ?? 0,
    useByDays: row?.useByDays ?? null,
    labelText: row?.labelText ?? null,
    updatedAt: row ? row.updatedAt.toISOString() : null,
  };
}

export async function getAttributes(variantId: string): Promise<ScalePluAttributesDto> {
  const variant = await repository.variantForScale(db, variantId);
  if (!variant) throw notFound("SKU");
  const found = await repository.attributesOf(db, [variantId]);
  return attributesDto(variant, found.get(variantId));
}

export async function setAttributes(
  context: AuthedContext,
  variantId: string,
  body: ScalePluAttributesBody,
): Promise<ScalePluAttributesDto> {
  const variant = await repository.variantForScale(db, variantId);
  if (!variant) throw notFound("SKU");
  const { ifUnmodifiedSince, ...values } = body;
  await db.transaction(async (tx) => {
    const found = await repository.attributesOf(tx, [variantId]);
    const before = found.get(variantId);
    if (before) assertFresh(before, ifUnmodifiedSince, "scale label");
    await repository.upsertAttributes(tx, {
      variantId,
      ...values,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "scale_plu.attributes_set",
      entityType: "scale_plu",
      entityId: variantId,
      branchId: null,
      before: before ? { ...before } : undefined,
      after: { ...values },
    });
  });
  return getAttributes(variantId);
}

// ------------------------------------------------------------------------------ the job

type AlertState = Extract<LabelScaleState, "never_loaded" | "out_of_date" | "failed" | "blocked">;

const ALERT_TITLES: Readonly<Record<AlertState, (code: string) => string>> = {
  never_loaded: (code) => `Scale ${code} has never loaded its PLUs`,
  out_of_date: (code) => `Scale ${code} prints out-of-date prices`,
  failed: (code) => `Scale ${code} could not load its PLUs`,
  blocked: (code) => `Scale ${code} cannot get PLUs`,
};

/**
 * Job `label-scale-check`: works out every active scale's list (once per branch) and tells the
 * branch's managers, once per list, when a scale has not held it for longer than the branch
 * allows.
 */
export async function checkAll(now: Date = new Date()) {
  const scales = await repository.activeScales(db);
  const cache = new Map<string, Promise<BranchPlus>>();
  const alerted = await scales.reduce<Promise<number>>(async (done, scale) => {
    const count = await done;
    const list = await currentList(scale, now, cache);
    const row = (await repository.findScale(db, scale.id)) ?? scale;
    const dto = scaleDto(row, await dtoContext([row], now));
    const staleMinutes = await getSetting("pos.labelScaleStaleMinutes", row.branchId);
    const since = row.currentSince ?? now;
    const due = now.getTime() - since.getTime() >= staleMinutes * MINUTE_MS;
    const title = (ALERT_TITLES as Partial<Record<LabelScaleState, (code: string) => string>>)[
      dto.state
    ];
    if (!title || !due || row.alertedChecksum === list.checksum) return count;
    await db.transaction(async (tx) => {
      await repository.markAlerted(tx, row.id, list.checksum);
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: row.branchId,
        type: "label_scale.out_of_date",
        title: title(row.code),
        body:
          dto.blocks.length > 0
            ? `Fix it first: ${dto.blocks.join(", ")}.`
            : "Its labels may not match the till. Check the scale bridge.",
        link: `${SCALE_PAGE}/${row.id}`,
        data: { scaleId: row.id, state: dto.state, checksum: list.checksum },
      });
    });
    return count + 1;
  }, Promise.resolve(0));
  return { scales: scales.length, alerted };
}
