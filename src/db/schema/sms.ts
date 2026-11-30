import { SMS_PURPOSES, SMS_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { check, index, integer, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, timestamptz } from "./columns";
import { branches } from "./org";

export const smsStatus = pgEnum("sms_status", SMS_STATUSES);
export const smsPurpose = pgEnum("sms_purpose", SMS_PURPOSES);

/**
 * NTF-04: every SMS with its status and cost. An OTP's code is never stored: the body of an OTP
 * message is kept with the code masked (docs/06 §7).
 */
export const smsMessages = pgTable(
  "sms_messages",
  {
    id: id(),
    toPhone: text().notNull(),
    template: text().notNull(),
    purpose: smsPurpose().notNull(),
    body: text().notNull(),
    status: smsStatus().notNull().default("queued"),
    provider: text().notNull(),
    providerRef: text(),
    /** Message parts (160 GSM-7 or 70 Unicode characters each). */
    segments: integer().notNull().default(1),
    costPaisa: paisaColumn().notNull().default(0),
    error: text(),
    branchId: uuid().references(() => branches.id, { onDelete: "restrict", onUpdate: "restrict" }),
    relatedType: text(),
    relatedId: uuid(),
    createdAt: createdAt(),
    sentAt: timestamptz(),
    deliveredAt: timestamptz(),
  },
  (t) => [
    index("sms_messages_created_idx").on(t.createdAt),
    index("sms_messages_phone_idx").on(t.toPhone, t.createdAt),
    index("sms_messages_related_idx").on(t.relatedType, t.relatedId),
    index("sms_messages_branch_id_idx").on(t.branchId),
    check("sms_messages_cost_ck", sql`${t.costPaisa} >= 0 and ${t.segments} > 0`),
    check("sms_messages_related_ck", sql`(${t.relatedType} is null) = (${t.relatedId} is null)`),
  ],
);
