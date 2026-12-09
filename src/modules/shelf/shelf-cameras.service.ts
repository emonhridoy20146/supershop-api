/**
 * INT-17 (task 7.E17, D-218): shelf cameras, a single-store pilot.
 *
 * Cameras run only in the branch named by `inventory.shelfCameraPilotBranchId`. Each camera
 * watches one planogram fixture (or some of its bays). A capture lists what each slot shows; the
 * platform judges every planned slot it reported with enough confidence
 * (`inventory.shelfCameraMinConfidenceBp`) against the planogram, stock and the till price:
 *
 * - nothing there → `gap` (with stock on hand: above zero means refill from the back);
 * - an item the catalog does not know → `unknown_item`; another item → `misplaced`;
 * - the planned item with fewer facings than planned → `low_facings`;
 * - no shelf label → `label_missing`; a label price unlike the till's → `price_mismatch`.
 *
 * Items in slots the planogram leaves empty are `misplaced` too. A finding stays open (one per
 * slot and kind) until fixed or dismissed by staff, or until a later capture shows the slot
 * right (`cleared`). New findings of a capture become one floor task for the inventory team.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type CreateShelfCameraBody,
  emptyFindingCounts,
  formatBDT,
  formatQty,
  milliQty,
  osaBasisPoints,
  paisa,
  type ResolveShelfFindingBody,
  type ShelfCameraDto,
  type shelfCameraListQuerySchema,
  type ShelfCameraReportDayDto,
  type ShelfCameraReportDto,
  type shelfCameraReportQuerySchema,
  type ShelfCaptureBody,
  type ShelfCaptureDto,
  type shelfCaptureListQuerySchema,
  type ShelfCaptureSlot,
  SHELF_FINDING_KIND_LABELS,
  SHELF_FINDING_STATUSES,
  type ShelfFindingCounts,
  type ShelfFindingDto,
  type ShelfFindingKind,
  type shelfFindingListQuerySchema,
  type ShelfFindingStatus,
  type UpdateShelfCameraBody,
  barcodeLookupKeys,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "../catalog/common";
import { assertBranchInScope, isBranchVisible, resolveBranchId } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { checklistFrom, generated } from "../workflow/tasks.service";
import * as taskRepository from "../workflow/tasks.repository";
import { labelsOf } from "./esl.service";
import * as planogramRepository from "./planogram.repository";
import * as repository from "./shelf-cameras.repository";
import type {
  FixtureRef,
  ShelfCameraRow,
  ShelfCaptureRow,
  ShelfFindingRow,
} from "./shelf-cameras.repository";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** A capture may say it was taken at most this far in the future (clock drift). */
const FUTURE_SLACK_MINUTES = 5;
const FUTURE_SLACK_MS = FUTURE_SLACK_MINUTES * MINUTE_MS;
/** A median of an even count is the mean of the two middle values. */
const HALVES = 2;
/** New findings are due for the floor team within this time. */
const TASK_DUE_MS = HOUR_MS;
const MAX_CHECKLIST_LABEL = 200;
const PAGE = "/inventory/shelf-cameras";

// ------------------------------------------------------------------------------ pilot gate

async function pilotBranchId(database: DbOrTx = db): Promise<string | null> {
  return getSetting("inventory.shelfCameraPilotBranchId", undefined, database);
}

async function assertPilot(branchId: string): Promise<void> {
  const pilot = await pilotBranchId();
  if (pilot !== branchId) {
    throw ruleError(
      BUSINESS_RULES.SHELF_CAMERA_NOT_PILOT,
      "Shelf cameras run only in the pilot store",
      { branchId, pilotBranchId: pilot },
    );
  }
}

// ------------------------------------------------------------------------------ cameras

const silentOf = (row: ShelfCameraRow, silentHours: number, now: Date): boolean =>
  row.isActive &&
  now.getTime() - (row.lastCaptureAt ?? row.createdAt).getTime() >= silentHours * HOUR_MS;

async function cameraDtos(rows: readonly ShelfCameraRow[], now: Date): Promise<ShelfCameraDto[]> {
  const fixtures = await repository.fixturesByIds(
    db,
    rows.map((row) => row.fixtureId),
  );
  const open = await repository.openCounts(
    db,
    rows.map((row) => row.id),
  );
  const pilot = await pilotBranchId();
  return Promise.all(
    rows.map(async (row) => {
      const fixture = fixtures.get(row.fixtureId);
      const silentHours = await getSetting("inventory.shelfCameraSilentHours", row.branchId);
      return {
        id: row.id,
        branchId: row.branchId,
        code: row.code,
        name: row.name,
        vendor: row.vendor,
        fixture: {
          id: row.fixtureId,
          code: fixture?.code ?? "",
          name: fixture?.name ?? "",
        },
        bays: row.bays,
        note: row.note,
        isActive: row.isActive,
        inPilot: pilot === row.branchId,
        lastCaptureAt: row.lastCaptureAt?.toISOString() ?? null,
        silent: silentOf(row, silentHours, now),
        openFindings: open.get(row.id) ?? 0,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
  );
}

async function oneCamera(id: string, now: Date): Promise<ShelfCameraDto> {
  const row = await repository.findCamera(db, id);
  if (!row) throw notFound("Shelf camera");
  const [dto] = await cameraDtos([row], now);
  if (!dto) throw notFound("Shelf camera");
  return dto;
}

async function visibleCamera(context: AuthedContext, id: string): Promise<ShelfCameraRow> {
  const row = await repository.findCamera(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Shelf camera");
  return row;
}

async function assertFixture(
  database: DbOrTx,
  branchId: string,
  fixtureId: string,
  bays: readonly number[],
): Promise<void> {
  const fixture = (await repository.fixturesByIds(database, [fixtureId])).get(fixtureId);
  if (!fixture || fixture.branchId !== branchId || !fixture.isActive) {
    throw fieldError("fixtureId", "Pick an active fixture of this branch");
  }
  if (bays.some((bay) => bay > fixture.bayCount)) {
    throw fieldError("bays", `The fixture has ${String(fixture.bayCount)} bays`);
  }
}

export async function create(
  context: AuthedContext,
  body: CreateShelfCameraBody,
  now: Date = new Date(),
): Promise<{ camera: ShelfCameraDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findCamera(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Shelf camera");
    return { camera: await oneCamera(body.id, now), created: false };
  }
  await assertPilot(body.branchId);
  await assertFixture(db, body.branchId, body.fixtureId, body.bays);
  if (await repository.codeTaken(db, body.branchId, body.code, null)) {
    throw duplicateError("code", "Another camera of this branch has this code");
  }
  await db.transaction(async (tx) => {
    await repository.insertCamera(tx, {
      ...body,
      bays: [...body.bays],
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "shelf_camera.created",
      entityType: "shelf_camera",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  return { camera: await oneCamera(body.id, now), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateShelfCameraBody,
  now: Date = new Date(),
): Promise<ShelfCameraDto> {
  await visibleCamera(context, id);
  const { ifUnmodifiedSince, ...changes } = body;
  await db.transaction(async (tx) => {
    const before = await repository.lockCamera(tx, id);
    if (!before) throw notFound("Shelf camera");
    assertFresh(before, ifUnmodifiedSince, "camera");
    if (changes.fixtureId !== undefined || changes.bays !== undefined) {
      await assertFixture(
        tx,
        before.branchId,
        changes.fixtureId ?? before.fixtureId,
        changes.bays ?? before.bays,
      );
    }
    if (changes.code !== undefined && changes.code !== before.code) {
      if (await repository.codeTaken(tx, before.branchId, changes.code, id)) {
        throw duplicateError("code", "Another camera of this branch has this code");
      }
    }
    const patch = Object.fromEntries(
      Object.entries(changes).filter(([, value]) => value !== undefined),
    ) as Partial<ShelfCameraRow>;
    await repository.updateCamera(tx, id, {
      ...patch,
      updatedBy: context.actor.id,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "shelf_camera.updated",
      entityType: "shelf_camera",
      entityId: id,
      branchId: before.branchId,
      before: { ...before },
      after: { ...changes },
    });
  });
  return oneCamera(id, now);
}

export async function get(
  context: AuthedContext,
  id: string,
  now: Date = new Date(),
): Promise<ShelfCameraDto> {
  await visibleCamera(context, id);
  return oneCamera(id, now);
}

const ACTIVE_FILTER: Readonly<Record<"active" | "inactive" | "all", boolean | undefined>> = {
  active: true,
  inactive: false,
  all: undefined,
};

type CameraSortField = z.output<typeof shelfCameraListQuerySchema>["sort"]["field"];
const CAMERA_SORT_KEYS: Readonly<Record<CameraSortField, (dto: ShelfCameraDto) => string>> = {
  code: (dto) => dto.code,
  name: (dto) => dto.name.toLowerCase(),
  lastCaptureAt: (dto) => dto.lastCaptureAt ?? "",
};

const scopeOf = (context: AuthedContext): readonly string[] | "all" =>
  context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds];

export async function list(
  context: AuthedContext,
  query: z.output<typeof shelfCameraListQuerySchema>,
  now: Date = new Date(),
): Promise<{ rows: ShelfCameraDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const rows = await repository.listCameras(db, {
    branchIds: scopeOf(context),
    branchId: query.branchId,
    isActive: ACTIVE_FILTER[query.active],
    search: query.q ? likePattern(query.q) : undefined,
  });
  const keyOf = CAMERA_SORT_KEYS[query.sort.field];
  const sign = query.sort.direction === "asc" ? 1 : -1;
  const dtos = (await cameraDtos(rows, now)).sort(
    (a, b) => sign * keyOf(a).localeCompare(keyOf(b)) || a.id.localeCompare(b.id),
  );
  const start = (query.page - 1) * query.pageSize;
  return { rows: dtos.slice(start, start + query.pageSize), total: dtos.length };
}

// ------------------------------------------------------------------------------ judging a capture

interface Judged {
  readonly bay: number;
  readonly shelf: number;
  readonly position: number;
  readonly kind: ShelfFindingKind;
  readonly expectedVariantId: string | null;
  readonly seenVariantId: string | null;
  readonly seenCode: string | null;
  readonly facingsExpected: number | null;
  readonly facingsSeen: number | null;
  readonly labelPricePaisa: number | null;
  readonly tillPricePaisa: number | null;
  readonly onHandMilli: number | null;
}

interface Planned {
  readonly bay: number;
  readonly shelf: number;
  readonly position: number;
  readonly variantId: string;
  readonly facings: number;
}

interface Lookups {
  readonly byBarcode: Map<string, string>;
  readonly bySku: Map<string, string>;
  readonly tillPrice: Map<string, number>;
  readonly onHand: Map<string, number>;
}

const slotKey = (slot: { bay: number; shelf: number; position: number }) =>
  `${String(slot.bay)}|${String(slot.shelf)}|${String(slot.position)}`;

function seenVariant(slot: ShelfCaptureSlot, lookups: Lookups): string | null {
  const byCode = slot.barcode
    ? barcodeLookupKeys(slot.barcode)
        .map((key) => lookups.byBarcode.get(key))
        .find((found) => found !== undefined)
    : undefined;
  return byCode ?? (slot.sku ? lookups.bySku.get(slot.sku.toUpperCase()) : undefined) ?? null;
}

/** What one reported slot shows against its plan (`planned` null: the planogram leaves it empty). */
function judgeSlot(
  slot: ShelfCaptureSlot,
  planned: Planned | null,
  lookups: Lookups,
): {
  findings: Judged[];
  onShelf: boolean;
} {
  const seen = seenVariant(slot, lookups);
  const hasItem = slot.facings > 0;
  const expected = planned?.variantId ?? null;
  const till = expected === null ? null : (lookups.tillPrice.get(expected) ?? null);
  const base = {
    bay: slot.bay,
    shelf: slot.shelf,
    position: slot.position,
    expectedVariantId: expected,
    seenVariantId: hasItem ? seen : null,
    seenCode: hasItem && seen === null ? (slot.barcode ?? slot.sku) : null,
    facingsExpected: planned?.facings ?? null,
    facingsSeen: slot.facings,
    labelPricePaisa: slot.labelPricePaisa,
    tillPricePaisa: till,
    onHandMilli: expected === null ? null : (lookups.onHand.get(expected) ?? 0),
  };
  const itemKind = ((): ShelfFindingKind | null => {
    if (planned === null) return hasItem ? "misplaced" : null;
    if (!hasItem) return "gap";
    if (seen === null) return "unknown_item";
    if (seen !== planned.variantId) return "misplaced";
    return slot.facings < planned.facings ? "low_facings" : null;
  })();
  const labelKind = ((): ShelfFindingKind | null => {
    if (planned === null) return null;
    if (!slot.labelSeen) return "label_missing";
    return slot.labelPricePaisa !== null && till !== null && slot.labelPricePaisa !== till
      ? "price_mismatch"
      : null;
  })();
  const kinds = [itemKind, labelKind].filter((kind): kind is ShelfFindingKind => kind !== null);
  return {
    findings: kinds.map((kind) => ({ ...base, kind })),
    onShelf: planned !== null && hasItem && seen === planned.variantId,
  };
}

function judgeCapture(
  slots: readonly ShelfCaptureSlot[],
  planned: readonly Planned[],
  inView: (bay: number) => boolean,
  minConfidenceBp: number,
  lookups: Lookups,
) {
  const plan = new Map(planned.map((slot) => [slotKey(slot), slot]));
  const trusted = slots.filter(
    (slot) =>
      inView(slot.bay) && (slot.confidenceBp === null || slot.confidenceBp >= minConfidenceBp),
  );
  const judged = trusted.map((slot) => judgeSlot(slot, plan.get(slotKey(slot)) ?? null, lookups));
  const checked = trusted.filter((slot) => plan.has(slotKey(slot))).length;
  return {
    plannedSlots: planned.length,
    checkedSlots: checked,
    onShelfSlots: judged.filter((result) => result.onShelf).length,
    checkedKeys: new Set(trusted.map(slotKey)),
    findings: judged.flatMap((result) => result.findings),
  };
}

async function lookupsFor(
  branchId: string,
  slots: readonly ShelfCaptureSlot[],
  planned: readonly Planned[],
  now: Date,
): Promise<Lookups> {
  const codes = [
    ...new Set(slots.flatMap((slot) => (slot.barcode ? barcodeLookupKeys(slot.barcode) : []))),
  ];
  const skus = [...new Set(slots.flatMap((slot) => (slot.sku ? [slot.sku.toUpperCase()] : [])))];
  const expected = [...new Set(planned.map((slot) => slot.variantId))];
  const labels = expected.length === 0 ? [] : await labelsOf(branchId, now, expected);
  return {
    byBarcode: await repository.variantsByBarcodes(db, codes),
    bySku: await repository.variantsBySkus(db, skus),
    tillPrice: new Map(labels.map((label) => [label.variantId, label.pricePaisa])),
    onHand: await planogramRepository.onHand(db, branchId, expected),
  };
}

const findingKey = (finding: { bay: number; shelf: number; position: number; kind: string }) =>
  `${slotKey(finding)}|${finding.kind}`;

function countsOf(findings: readonly { kind: ShelfFindingKind }[]): ShelfFindingCounts {
  return findings.reduce<Record<ShelfFindingKind, number>>(
    (counts, finding) => ({ ...counts, [finding.kind]: counts[finding.kind] + 1 }),
    emptyFindingCounts(),
  );
}

function captureDto(row: ShelfCaptureRow): ShelfCaptureDto {
  return {
    id: row.id,
    cameraId: row.cameraId,
    branchId: row.branchId,
    fixtureId: row.fixtureId,
    capturedAt: row.capturedAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    imageRef: row.imageRef,
    plannedSlots: row.plannedSlots,
    checkedSlots: row.checkedSlots,
    onShelfSlots: row.onShelfSlots,
    osaBp: osaBasisPoints(row.onShelfSlots, row.checkedSlots),
    findings: { ...emptyFindingCounts(), ...(row.findings as Partial<ShelfFindingCounts>) },
    newFindings: row.newFindings,
    clearedFindings: row.clearedFindings,
    taskId: row.taskId,
  };
}

function checklistLabel(
  finding: Judged,
  names: Map<string, { sku: string; name: string }>,
): string {
  const item = (id: string | null) => {
    const ref = id ? names.get(id) : undefined;
    return ref ? `${ref.sku} ${ref.name}` : "an unplanned item";
  };
  const where = `Bay ${String(finding.bay)} · shelf ${String(finding.shelf)} · position ${String(finding.position)}`;
  const details: Readonly<Record<ShelfFindingKind, () => string>> = {
    gap: () =>
      `refill ${item(finding.expectedVariantId)} (${formatQty(milliQty(finding.onHandMilli ?? 0))} in stock)`,
    low_facings: () =>
      `${item(finding.expectedVariantId)}: ${String(finding.facingsSeen)} of ${String(finding.facingsExpected)} facings`,
    misplaced: () =>
      `remove ${item(finding.seenVariantId)}; ${finding.expectedVariantId ? `put back ${item(finding.expectedVariantId)}` : "the slot stays empty"}`,
    unknown_item: () => `unknown item "${finding.seenCode ?? "?"}"; check it`,
    label_missing: () => `put up the label of ${item(finding.expectedVariantId)}`,
    price_mismatch: () =>
      `label shows ${formatBDT(paisa(finding.labelPricePaisa ?? 0))}, till charges ${formatBDT(paisa(finding.tillPricePaisa ?? 0))}: replace the label`,
  };
  return `${where} — ${SHELF_FINDING_KIND_LABELS[finding.kind]}: ${details[finding.kind]()}`.slice(
    0,
    MAX_CHECKLIST_LABEL,
  );
}

/** A camera system reports one capture. */
export async function receiveCapture(
  context: AuthedContext,
  cameraId: string,
  body: ShelfCaptureBody,
  now: Date = new Date(),
): Promise<ShelfCaptureDto> {
  const camera = await visibleCamera(context, cameraId);
  const known = await repository.findCapture(db, body.id);
  if (known) {
    if (known.cameraId !== camera.id || known.capturedAt.toISOString() !== body.capturedAt) {
      throw conflictError(
        CONFLICT_REASONS.ID_MISMATCH,
        "This capture id was sent with other values",
      );
    }
    return captureDto(known);
  }
  if (!camera.isActive) {
    throw ruleError(BUSINESS_RULES.SHELF_CAMERA_INACTIVE, "This camera is switched off");
  }
  await assertPilot(camera.branchId);
  const capturedAt = new Date(body.capturedAt);
  if (capturedAt.getTime() > now.getTime() + FUTURE_SLACK_MS) {
    throw fieldError("capturedAt", "The capture time is in the future");
  }
  const inView = (bay: number) => camera.bays.length === 0 || camera.bays.includes(bay);
  const positions = await planogramRepository.positionsOf(db, [camera.fixtureId]);
  const planned: Planned[] = positions
    .map((row) => ({
      bay: Number(row.bay),
      shelf: Number(row.shelf),
      position: Number(row.position),
      variantId: String(row.variant_id),
      facings: Number(row.facings),
    }))
    .filter((slot) => inView(slot.bay));
  const lookups = await lookupsFor(camera.branchId, body.slots, planned, now);
  const minConfidenceBp = await getSetting("inventory.shelfCameraMinConfidenceBp", camera.branchId);
  const result = judgeCapture(body.slots, planned, inView, minConfidenceBp, lookups);
  const refIds = [
    ...new Set(
      result.findings.flatMap((finding) =>
        [finding.expectedVariantId, finding.seenVariantId].filter(
          (value): value is string => value !== null,
        ),
      ),
    ),
  ];
  const names = await repository.variantRefs(db, refIds);
  const inventoryRole = await taskRepository.roleByKey(db, "inventory");
  const fixture = (await repository.fixturesByIds(db, [camera.fixtureId])).get(camera.fixtureId);

  await db.transaction(async (tx) => {
    const open = (await repository.openFindingsOf(tx, camera.fixtureId)).filter((row) =>
      inView(row.bay),
    );
    const openBy = new Map(open.map((row) => [findingKey(row), row]));
    const found = new Map(result.findings.map((finding) => [findingKey(finding), finding]));
    const fresh = result.findings.filter((finding) => !openBy.has(findingKey(finding)));
    const still = open.filter((row) => found.has(findingKey(row)));
    const cleared = open.filter(
      (row) =>
        !found.has(findingKey(row)) &&
        result.checkedKeys.has(slotKey(row)) &&
        capturedAt.getTime() > row.lastSeenAt.getTime(),
    );
    const taskId = fresh.length > 0 ? newId() : null;
    if (taskId) {
      const urgent = fresh.some((finding) => finding.kind === "price_mismatch");
      await generated(tx, context, {
        id: taskId,
        branchId: camera.branchId,
        source: "shelf_camera",
        sourceKey: `shelf_camera:${body.id}`,
        refType: "shelf_capture",
        refId: body.id,
        title: `Shelf ${fixture?.code ?? camera.code}: ${String(fresh.length)} thing${fresh.length === 1 ? "" : "s"} to fix`,
        description: `Camera ${camera.code} saw these at ${capturedAt.toISOString()}. Fix each, then tick it.`,
        priority: urgent ? "urgent" : "high",
        dueAt: new Date(now.getTime() + TASK_DUE_MS),
        assignedToRoleId: inventoryRole?.id ?? null,
        checklist: checklistFrom(
          fresh.map((finding) => ({ label: checklistLabel(finding, names), required: true })),
        ),
      });
    }
    await repository.insertCapture(tx, {
      id: body.id,
      cameraId: camera.id,
      branchId: camera.branchId,
      fixtureId: camera.fixtureId,
      capturedAt,
      receivedAt: now,
      imageRef: body.imageRef,
      slots: body.slots,
      plannedSlots: result.plannedSlots,
      checkedSlots: result.checkedSlots,
      onShelfSlots: result.onShelfSlots,
      findings: countsOf(result.findings),
      newFindings: fresh.length,
      clearedFindings: cleared.length,
      taskId,
      reportedBy: context.actor.type === "staff" ? context.actor.id : null,
      apiKeyId: context.actor.apiKeyId ?? null,
    });
    await repository.insertFindings(
      tx,
      fresh.map((finding) => ({
        id: newId(),
        branchId: camera.branchId,
        cameraId: camera.id,
        fixtureId: camera.fixtureId,
        ...finding,
        status: "open" as const,
        firstCaptureId: body.id,
        lastCaptureId: body.id,
        firstSeenAt: capturedAt,
        lastSeenAt: capturedAt,
        taskId,
      })),
    );
    await still
      .filter((row) => capturedAt.getTime() >= row.lastSeenAt.getTime())
      .reduce<Promise<void>>(async (previous, row) => {
        await previous;
        const latest = found.get(findingKey(row));
        await repository.updateFinding(tx, row.id, {
          ...(latest ?? {}),
          lastCaptureId: body.id,
          lastSeenAt: capturedAt,
        });
      }, Promise.resolve());
    await cleared.reduce<Promise<void>>(async (previous, row) => {
      await previous;
      await repository.updateFinding(tx, row.id, {
        status: "cleared",
        lastCaptureId: body.id,
        resolvedAt: capturedAt,
      });
    }, Promise.resolve());
    await repository.markCaptured(tx, camera.id, capturedAt);
    await audit.record(tx, context, {
      action: "shelf_capture.received",
      entityType: "shelf_capture",
      entityId: body.id,
      branchId: camera.branchId,
      after: {
        cameraId: camera.id,
        capturedAt: body.capturedAt,
        checkedSlots: result.checkedSlots,
        onShelfSlots: result.onShelfSlots,
        newFindings: fresh.length,
        clearedFindings: cleared.length,
      },
    });
  });
  const row = await repository.findCapture(db, body.id);
  if (!row) throw notFound("Capture");
  return captureDto(row);
}

export async function getCapture(context: AuthedContext, id: string): Promise<ShelfCaptureDto> {
  const row = await repository.findCapture(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Capture");
  return captureDto(row);
}

export async function listCaptures(
  context: AuthedContext,
  query: z.output<typeof shelfCaptureListQuerySchema>,
): Promise<{ rows: ShelfCaptureDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listCaptures(
    db,
    {
      branchIds: scopeOf(context),
      branchId: query.branchId,
      cameraId: query.cameraId,
      ascending: query.sort.direction === "asc",
    },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { rows: rows.map(captureDto), total };
}

// ------------------------------------------------------------------------------ findings

async function findingDtos(
  rows: readonly { finding: ShelfFindingRow; resolverName: string | null }[],
): Promise<ShelfFindingDto[]> {
  const fixtures = await repository.fixturesByIds(db, [
    ...new Set(rows.map((row) => row.finding.fixtureId)),
  ]);
  const ids = [
    ...new Set(
      rows.flatMap((row) =>
        [row.finding.expectedVariantId, row.finding.seenVariantId].filter(
          (value): value is string => value !== null,
        ),
      ),
    ),
  ];
  const refs = await repository.variantRefs(db, ids);
  const ref = (id: string | null) => (id ? (refs.get(id) ?? null) : null);
  const fixtureOf = (id: string): FixtureRef | undefined => fixtures.get(id);
  return rows.map(({ finding, resolverName }) => ({
    id: finding.id,
    branchId: finding.branchId,
    cameraId: finding.cameraId,
    fixture: {
      id: finding.fixtureId,
      code: fixtureOf(finding.fixtureId)?.code ?? "",
      name: fixtureOf(finding.fixtureId)?.name ?? "",
    },
    bay: finding.bay,
    shelf: finding.shelf,
    position: finding.position,
    kind: finding.kind,
    status: finding.status,
    expected: ref(finding.expectedVariantId),
    seen: ref(finding.seenVariantId),
    seenCode: finding.seenCode,
    facingsExpected: finding.facingsExpected,
    facingsSeen: finding.facingsSeen,
    labelPricePaisa: finding.labelPricePaisa,
    tillPricePaisa: finding.tillPricePaisa,
    onHandMilli: finding.onHandMilli,
    firstSeenAt: finding.firstSeenAt.toISOString(),
    lastSeenAt: finding.lastSeenAt.toISOString(),
    taskId: finding.taskId,
    resolvedAt: finding.resolvedAt?.toISOString() ?? null,
    resolvedBy:
      finding.resolvedBy && resolverName !== null
        ? { id: finding.resolvedBy, name: resolverName }
        : null,
    note: finding.note,
  }));
}

export async function listFindings(
  context: AuthedContext,
  query: z.output<typeof shelfFindingListQuerySchema>,
): Promise<{ rows: ShelfFindingDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listFindings(
    db,
    {
      branchIds: scopeOf(context),
      branchId: query.branchId,
      cameraId: query.cameraId,
      kind: query.kind,
      status: query.status,
      order: repository.FINDING_SORT[query.sort.field](query.sort.direction),
    },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { rows: await findingDtos(rows), total };
}

export async function resolveFinding(
  context: AuthedContext,
  id: string,
  body: ResolveShelfFindingBody,
  now: Date = new Date(),
): Promise<ShelfFindingDto> {
  const visible = await repository.findFinding(db, id);
  if (!visible || !isBranchVisible(context, visible.branchId)) throw notFound("Finding");
  await db.transaction(async (tx) => {
    const row = await repository.lockFinding(tx, id);
    if (!row) throw notFound("Finding");
    if (row.status !== "open") {
      throw ruleError(BUSINESS_RULES.SHELF_FINDING_CLOSED, "This finding is already closed", {
        status: row.status,
      });
    }
    await repository.updateFinding(tx, id, {
      status: body.status,
      resolvedAt: now,
      resolvedBy: context.actor.id,
      note: body.note,
    });
    await audit.record(tx, context, {
      action: "shelf_finding.resolved",
      entityType: "shelf_finding",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: body.status, note: body.note },
    });
  });
  const row = await repository.findFinding(db, id);
  if (!row) throw notFound("Finding");
  const [dto] = await findingDtos([
    { finding: row, resolverName: await repository.userName(db, context.actor.id) },
  ]);
  if (!dto) throw notFound("Finding");
  return dto;
}

// ------------------------------------------------------------------------------ pilot report

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / HALVES);
  const upper = sorted[middle] ?? 0;
  const lower = sorted[middle - 1] ?? upper;
  return sorted.length % HALVES === 0 ? Math.round((lower + upper) / HALVES) : upper;
};

const addCounts = (
  total: Record<ShelfFindingKind, number>,
  counts: Partial<ShelfFindingCounts>,
): Record<ShelfFindingKind, number> =>
  Object.fromEntries(
    Object.entries(total).map(([kind, value]) => [
      kind,
      value + (counts[kind as ShelfFindingKind] ?? 0),
    ]),
  ) as Record<ShelfFindingKind, number>;

export async function report(
  context: AuthedContext,
  query: z.output<typeof shelfCameraReportQuerySchema>,
): Promise<ShelfCameraReportDto> {
  const branchId = query.branchId
    ? resolveBranchId(context, query.branchId)
    : resolveBranchId(context, (await pilotBranchId()) ?? undefined);
  const days = await repository.capturesByDay(db, branchId, query.from, query.to);
  const findings = await repository.findingsInRange(db, branchId, query.from, query.to);
  const dayDtos: ShelfCameraReportDayDto[] = days.map((day) => {
    const checked = Number(day.checked);
    const onShelf = Number(day.on_shelf);
    return {
      date: String(day.day),
      captures: Number(day.captures),
      checkedSlots: checked,
      onShelfSlots: onShelf,
      osaBp: osaBasisPoints(onShelf, checked),
      findings: (day.findings as Partial<ShelfFindingCounts>[]).reduce(
        addCounts,
        emptyFindingCounts(),
      ),
    };
  });
  const checked = dayDtos.reduce((sum, day) => sum + day.checkedSlots, 0);
  const onShelf = dayDtos.reduce((sum, day) => sum + day.onShelfSlots, 0);
  const kinds = findings.map((row) => ({ kind: String(row.kind) as ShelfFindingKind }));
  const outcomes = Object.fromEntries(
    SHELF_FINDING_STATUSES.map((status) => [
      status,
      findings.filter((row) => String(row.status) === status).length,
    ]),
  ) as Record<ShelfFindingStatus, number>;
  const minutes = findings.flatMap((row) =>
    row.minutes === null || row.minutes === undefined ? [] : [Number(row.minutes)],
  );
  const counted = countsOf(kinds);
  return {
    branchId,
    from: query.from,
    to: query.to,
    captures: dayDtos.reduce((sum, day) => sum + day.captures, 0),
    osaBp: osaBasisPoints(onShelf, checked),
    days: dayDtos,
    findings: counted,
    outcomes,
    medianMinutesToFix: median(minutes),
    priceMismatches: counted.price_mismatch,
  };
}

// ------------------------------------------------------------------------------ the job

/**
 * Job `shelf-camera-check`: tells the branch's managers, once per silence, when an active pilot
 * camera has sent no picture for `inventory.shelfCameraSilentHours`.
 */
export async function checkSilent(now: Date = new Date()) {
  const pilot = await pilotBranchId();
  const cameras = (await repository.activeCameras(db)).filter(
    (camera) => camera.branchId === pilot && camera.silentAlertedAt === null,
  );
  const told = await cameras.reduce<Promise<number>>(async (done, camera) => {
    const count = await done;
    const hours = await getSetting("inventory.shelfCameraSilentHours", camera.branchId);
    if (!silentOf(camera, hours, now)) return count;
    await db.transaction(async (tx) => {
      await repository.markSilentAlerted(tx, camera.id, now);
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: camera.branchId,
        type: "shelf_camera.silent",
        title: `Shelf camera ${camera.code} sent no picture for ${String(hours)} hours`,
        body: "Check the camera and its connection: its shelf is not being watched.",
        link: `${PAGE}/${camera.id}`,
        data: { cameraId: camera.id },
      });
    });
    return count + 1;
  }, Promise.resolve(0));
  return { cameras: cameras.length, told };
}
