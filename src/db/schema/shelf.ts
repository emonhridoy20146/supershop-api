/**
 * Shelf data (task 7.16 part 3, D-186). CAT-17 planograms: fixtures in a branch and the SKU in
 * each bay/shelf/position slot with its facings and capacity. INT-06 electronic shelf labels:
 * the label each SKU should show per branch, and an append-only change feed the ESL system
 * reads by a per-branch sequence (gapless, numbered under the branch feed's row lock).
 */
import { ESL_CHANGE_KINDS, ESL_LABEL_STATUSES, FIXTURE_KINDS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, milliColumn, restrict, timestamptz, updatedAt } from "./columns";
import { variants } from "./catalog";
import { locations } from "./inventory";
import { branches } from "./org";
import { users } from "./users";

export const fixtureKind = pgEnum("fixture_kind", FIXTURE_KINDS);
export const eslChangeKind = pgEnum("esl_change_kind", ESL_CHANGE_KINDS);
export const eslLabelStatus = pgEnum("esl_label_status", ESL_LABEL_STATUSES);

export const shelfFixtures = pgTable(
  "shelf_fixtures",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    kind: fixtureKind().notNull(),
    aisle: text(),
    bays: integer().notNull(),
    shelvesPerBay: integer().notNull(),
    locationId: uuid().references(() => locations.id, restrict),
    notes: text(),
    isActive: boolean().notNull().default(true),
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
    unique("shelf_fixtures_branch_code_uq").on(t.branchId, t.code),
    index("shelf_fixtures_location_idx").on(t.locationId),
    index("shelf_fixtures_created_by_idx").on(t.createdBy),
    index("shelf_fixtures_updated_by_idx").on(t.updatedBy),
    check("shelf_fixtures_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'`),
    check("shelf_fixtures_bays_ck", sql`${t.bays} between 1 and 50`),
    check("shelf_fixtures_shelves_ck", sql`${t.shelvesPerBay} between 1 and 20`),
  ],
);

export const planogramPositions = pgTable(
  "planogram_positions",
  {
    id: id(),
    fixtureId: uuid()
      .notNull()
      .references(() => shelfFixtures.id, restrict),
    /** The fixture's branch, kept here for branch-scoped lookups by SKU. */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    bay: integer().notNull(),
    shelf: integer().notNull(),
    position: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    facings: integer().notNull(),
    depth: integer().notNull(),
    stack: integer().notNull().default(1),
    capacityMilli: milliColumn(),
    minDisplayMilli: milliColumn(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("planogram_positions_slot_uq").on(t.fixtureId, t.bay, t.shelf, t.position),
    index("planogram_positions_variant_idx").on(t.branchId, t.variantId),
    index("planogram_positions_variant_fk_idx").on(t.variantId),
    check(
      "planogram_positions_slot_ck",
      sql`${t.bay} >= 1 and ${t.shelf} >= 1 and ${t.position} between 1 and 60`,
    ),
    check(
      "planogram_positions_size_ck",
      sql`${t.facings} between 1 and 99 and ${t.depth} between 1 and 99 and ${t.stack} between 1 and 20`,
    ),
    check(
      "planogram_positions_qty_ck",
      sql`(${t.capacityMilli} is null or ${t.capacityMilli} > 0) and (${t.minDisplayMilli} is null or ${t.minDisplayMilli} >= 0)`,
    ),
  ],
);

/** One row per branch with a label feed: the last sequence number given out. */
export const eslFeeds = pgTable("esl_feeds", {
  branchId: uuid()
    .primaryKey()
    .references(() => branches.id, restrict),
  lastSeq: bigint({ mode: "number" }).notNull().default(0),
  lastRefreshAt: timestamptz(),
  updatedAt: updatedAt(),
});

/** What each label of the branch should show now, and whether the ESL system showed it. */
export const eslLabels = pgTable(
  "esl_labels",
  {
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** SHA-256 of the canonical label content. */
    hash: text().notNull(),
    content: jsonb().notNull(),
    /** The change that set this content. */
    seq: bigint({ mode: "number" }).notNull(),
    status: eslLabelStatus().notNull().default("pending"),
    changedAt: timestamptz().notNull(),
    shownAt: timestamptz(),
    failure: text(),
  },
  (t) => [
    primaryKey({ name: "esl_labels_pk", columns: [t.branchId, t.variantId] }),
    index("esl_labels_variant_idx").on(t.variantId),
    index("esl_labels_status_idx").on(t.branchId, t.status, t.changedAt),
    check(
      "esl_labels_failure_ck",
      sql`(${t.status} = 'failed') = (${t.failure} is not null)`,
    ),
  ],
);

/** Append-only feed of label changes, numbered per branch. */
export const eslChanges = pgTable(
  "esl_changes",
  {
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    seq: bigint({ mode: "number" }).notNull(),
    kind: eslChangeKind().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    /** Null for `removed`. */
    content: jsonb(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "esl_changes_pk", columns: [t.branchId, t.seq] }),
    index("esl_changes_variant_idx").on(t.variantId),
    check(
      "esl_changes_content_ck",
      sql`(${t.kind} = 'removed') = (${t.content} is null)`,
    ),
  ],
);
