/**
 * VAT-rate change requests (task 7.E1 part 2, D-189; AUTH-16). A product's VAT rate or exemption
 * changes only when a VAT officer and a finance head — two different people, neither the maker —
 * have approved the request; the second approval applies it.
 */
import { VAT_RATE_CHANGE_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { products } from "./catalog";
import { users } from "./users";

export const vatRateChangeStatus = pgEnum("vat_rate_change_status", VAT_RATE_CHANGE_STATUSES);

export const vatRateChanges = pgTable(
  "vat_rate_changes",
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    oldVatRateBp: integer().notNull(),
    oldVatExempt: boolean().notNull(),
    newVatRateBp: integer().notNull(),
    newVatExempt: boolean().notNull(),
    reason: text().notNull(),
    status: vatRateChangeStatus().notNull().default("pending"),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    vatApprovedBy: uuid().references(() => users.id, restrict),
    vatApprovedAt: timestamptz(),
    financeApprovedBy: uuid().references(() => users.id, restrict),
    financeApprovedAt: timestamptz(),
    rejectedBy: uuid().references(() => users.id, restrict),
    rejectedAt: timestamptz(),
    rejectReason: text(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    appliedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One open request per product: a second would race the first.
    uniqueIndex("vat_rate_changes_pending_uq")
      .on(t.productId)
      .where(sql`${t.status} = 'pending'`),
    index("vat_rate_changes_product_idx").on(t.productId, t.createdAt),
    index("vat_rate_changes_created_by_idx").on(t.createdBy),
    index("vat_rate_changes_vat_approved_by_idx").on(t.vatApprovedBy),
    index("vat_rate_changes_finance_approved_by_idx").on(t.financeApprovedBy),
    index("vat_rate_changes_rejected_by_idx").on(t.rejectedBy),
    index("vat_rate_changes_cancelled_by_idx").on(t.cancelledBy),
    check("vat_rate_changes_rate_ck", sql`${t.newVatRateBp} between 0 and 10000`),
    check(
      "vat_rate_changes_differs_ck",
      sql`${t.newVatRateBp} <> ${t.oldVatRateBp} or ${t.newVatExempt} <> ${t.oldVatExempt}`,
    ),
    check(
      "vat_rate_changes_people_ck",
      sql`${t.vatApprovedBy} is distinct from ${t.createdBy} and ${t.financeApprovedBy} is distinct from ${t.createdBy} and (${t.vatApprovedBy} is null or ${t.vatApprovedBy} is distinct from ${t.financeApprovedBy})`,
    ),
    check(
      "vat_rate_changes_applied_ck",
      sql`(${t.status} = 'applied') = (${t.appliedAt} is not null and ${t.vatApprovedBy} is not null and ${t.financeApprovedBy} is not null)`,
    ),
    check(
      "vat_rate_changes_rejected_ck",
      sql`(${t.status} = 'rejected') = (${t.rejectedBy} is not null and ${t.rejectedAt} is not null and ${t.rejectReason} is not null)`,
    ),
    check(
      "vat_rate_changes_cancelled_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledBy} is not null and ${t.cancelledAt} is not null)`,
    ),
  ],
);
