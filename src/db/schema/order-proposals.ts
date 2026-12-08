/** PUR-14 (D-193): order proposals reviewed by exception in the buyer workbench. */
import {
  ORDER_PROPOSAL_DECISIONS,
  ORDER_PROPOSAL_STATUSES,
  type OrderProposalException,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { branches } from "./org";
import { purchaseOrders } from "./purchasing";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const orderProposalStatus = pgEnum("order_proposal_status", ORDER_PROPOSAL_STATUSES);
export const orderProposalDecision = pgEnum("order_proposal_decision", ORDER_PROPOSAL_DECISIONS);

export const orderProposals = pgTable(
  "order_proposals",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    /** The supplier the proposal was limited to, if any. */
    supplierId: uuid().references(() => suppliers.id, restrict),
    status: orderProposalStatus().notNull().default("open"),
    /** The settings the quantities were worked out with. */
    settings: jsonb().$type<Record<string, number | boolean>>().notNull(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    convertedAt: timestamptz(),
    convertedBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("order_proposals_branch_idx").on(t.branchId, t.createdAt),
    index("order_proposals_supplier_id_idx").on(t.supplierId),
    index("order_proposals_created_by_idx").on(t.createdBy),
    index("order_proposals_converted_by_idx").on(t.convertedBy),
  ],
);

export const orderProposalLines = pgTable(
  "order_proposal_lines",
  {
    id: id(),
    proposalId: uuid()
      .notNull()
      .references(() => orderProposals.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    supplierId: uuid().references(() => suppliers.id, restrict),
    onHandMilli: milliColumn().notNull(),
    onOrderMilli: milliColumn().notNull(),
    dailySalesMilli: milliColumn().notNull(),
    dailySource: text().notNull(),
    historyDailyMilli: milliColumn().notNull(),
    leadTimeDays: integer().notNull(),
    safetyStockMilli: milliColumn().notNull(),
    suggestedQtyMilli: milliColumn().notNull(),
    shelfLifeCapMilli: milliColumn(),
    wasteBp: integer().notNull(),
    markdowns: integer().notNull(),
    feedbackBp: integer().notNull(),
    proposedQtyMilli: milliColumn().notNull(),
    packFactorMilli: milliColumn(),
    minOrderMilli: milliColumn(),
    packId: uuid(),
    lastCostPaisa: paisaColumn(),
    exceptions: text().array().$type<OrderProposalException[]>().notNull(),
    decision: orderProposalDecision().notNull(),
    finalQtyMilli: milliColumn(),
    note: text(),
    decidedBy: uuid().references(() => users.id, restrict),
    decidedAt: timestamptz(),
    purchaseOrderId: uuid().references(() => purchaseOrders.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("order_proposal_lines_line_uq").on(t.proposalId, t.lineNo),
    unique("order_proposal_lines_variant_uq").on(t.proposalId, t.variantId),
    index("order_proposal_lines_variant_id_idx").on(t.variantId),
    index("order_proposal_lines_supplier_id_idx").on(t.supplierId),
    index("order_proposal_lines_decided_by_idx").on(t.decidedBy),
    index("order_proposal_lines_purchase_order_id_idx").on(t.purchaseOrderId),
    check(
      "order_proposal_lines_qty_ck",
      sql`${t.proposedQtyMilli} >= 0 and (${t.finalQtyMilli} is null or ${t.finalQtyMilli} > 0)`,
    ),
    check(
      "order_proposal_lines_decision_ck",
      sql`(${t.decision} = 'pending') = (cardinality(${t.exceptions}) > 0 and ${t.decidedAt} is null)`,
    ),
  ],
);
