/**
 * INT-17 (task 7.E17, D-218): shelf cameras, a single-store pilot. A camera watches one planogram
 * fixture; each capture its system sends is kept append-only with the slots it read, and the
 * differences from the planogram, the till price and stock become findings — a worklist that
 * stays open until fixed, dismissed or cleared by a later capture.
 */
import { SHELF_FINDING_KINDS, SHELF_FINDING_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { variants } from "./catalog";
import { branches } from "./org";
import { shelfFixtures } from "./shelf";
import { users } from "./users";
import { tasks } from "./workflow";

export const shelfFindingKind = pgEnum("shelf_finding_kind", SHELF_FINDING_KINDS);
export const shelfFindingStatus = pgEnum("shelf_finding_status", SHELF_FINDING_STATUSES);

export const shelfCameras = pgTable(
  "shelf_cameras",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    vendor: text().notNull(),
    fixtureId: uuid()
      .notNull()
      .references(() => shelfFixtures.id, restrict),
    /** Bays in view; empty = the whole fixture. */
    bays: jsonb().$type<number[]>().notNull().default([]),
    note: text(),
    isActive: boolean().notNull().default(true),
    lastCaptureAt: timestamptz(),
    /** Set when managers were told the camera went silent; cleared by the next capture. */
    silentAlertedAt: timestamptz(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("shelf_cameras_branch_code_uq").on(t.branchId, t.code),
    index("shelf_cameras_fixture_idx").on(t.fixtureId),
    index("shelf_cameras_created_by_idx").on(t.createdBy),
    index("shelf_cameras_updated_by_idx").on(t.updatedBy),
  ],
);

/** Every capture a camera system sent, append-only, with the slots it read. */
export const shelfCaptures = pgTable(
  "shelf_captures",
  {
    id: id(),
    cameraId: uuid()
      .notNull()
      .references(() => shelfCameras.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    fixtureId: uuid()
      .notNull()
      .references(() => shelfFixtures.id, restrict),
    capturedAt: timestamptz().notNull(),
    receivedAt: timestamptz().notNull().defaultNow(),
    imageRef: text(),
    /** The slots as sent (`ShelfCaptureSlot[]`). */
    slots: jsonb().notNull(),
    plannedSlots: integer().notNull(),
    checkedSlots: integer().notNull(),
    onShelfSlots: integer().notNull(),
    /** Findings of the capture by kind (`ShelfFindingCounts`). */
    findings: jsonb().notNull(),
    newFindings: integer().notNull(),
    clearedFindings: integer().notNull(),
    taskId: uuid().references(() => tasks.id, restrict),
    reportedBy: uuid().references(() => users.id, restrict),
    apiKeyId: uuid(),
  },
  (t) => [
    index("shelf_captures_camera_idx").on(t.cameraId, t.capturedAt),
    index("shelf_captures_branch_idx").on(t.branchId, t.capturedAt),
    index("shelf_captures_fixture_idx").on(t.fixtureId),
    index("shelf_captures_task_idx").on(t.taskId),
    index("shelf_captures_reported_by_idx").on(t.reportedBy),
    check(
      "shelf_captures_slots_ck",
      sql`${t.onShelfSlots} between 0 and ${t.checkedSlots} and ${t.checkedSlots} <= ${t.plannedSlots}`,
    ),
  ],
);

/** What the cameras found: one open row per slot and kind; closed rows are kept. */
export const shelfFindings = pgTable(
  "shelf_findings",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    cameraId: uuid()
      .notNull()
      .references(() => shelfCameras.id, restrict),
    fixtureId: uuid()
      .notNull()
      .references(() => shelfFixtures.id, restrict),
    bay: integer().notNull(),
    shelf: integer().notNull(),
    position: integer().notNull(),
    kind: shelfFindingKind().notNull(),
    status: shelfFindingStatus().notNull().default("open"),
    expectedVariantId: uuid().references(() => variants.id, restrict),
    seenVariantId: uuid().references(() => variants.id, restrict),
    seenCode: text(),
    facingsExpected: integer(),
    facingsSeen: integer(),
    labelPricePaisa: paisaColumn(),
    tillPricePaisa: paisaColumn(),
    onHandMilli: milliColumn(),
    firstCaptureId: uuid()
      .notNull()
      .references(() => shelfCaptures.id, restrict),
    lastCaptureId: uuid()
      .notNull()
      .references(() => shelfCaptures.id, restrict),
    firstSeenAt: timestamptz().notNull(),
    lastSeenAt: timestamptz().notNull(),
    taskId: uuid().references(() => tasks.id, restrict),
    resolvedAt: timestamptz(),
    resolvedBy: uuid().references(() => users.id, restrict),
    note: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("shelf_findings_open_uq")
      .on(t.fixtureId, t.bay, t.shelf, t.position, t.kind)
      .where(sql`${t.status} = 'open'`),
    index("shelf_findings_branch_status_idx").on(t.branchId, t.status, t.firstSeenAt),
    index("shelf_findings_camera_idx").on(t.cameraId),
    index("shelf_findings_expected_idx").on(t.expectedVariantId),
    index("shelf_findings_seen_idx").on(t.seenVariantId),
    index("shelf_findings_first_capture_idx").on(t.firstCaptureId),
    index("shelf_findings_last_capture_idx").on(t.lastCaptureId),
    index("shelf_findings_task_idx").on(t.taskId),
    index("shelf_findings_resolved_by_idx").on(t.resolvedBy),
    check("shelf_findings_resolved_ck", sql`(${t.status} = 'open') = (${t.resolvedAt} is null)`),
  ],
);
