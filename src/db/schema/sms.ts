import { SMS_PURPOSES, SMS_ROUTES, SMS_STATUSES, SMS_TEMPLATE_KEYS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { users } from "./users";

export const smsStatus = pgEnum("sms_status", SMS_STATUSES);
export const smsPurpose = pgEnum("sms_purpose", SMS_PURPOSES);
export const smsTemplateKey = pgEnum("sms_template_key", SMS_TEMPLATE_KEYS);
/** NTF-05 */
export const smsRoute = pgEnum("sms_route", SMS_ROUTES);

/** NTF-02: a template text the shop changed; a template without a row uses its default text. */
export const smsTemplates = pgTable(
  "sms_templates",
  {
    key: smsTemplateKey().primaryKey(),
    body: text().notNull(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("sms_templates_updated_by_idx").on(t.updatedBy),
    check("sms_templates_body_ck", sql`length(${t.body}) between 1 and 480`),
  ],
);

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
    /** NTF-05: the gateway route it went by. */
    route: smsRoute().notNull().default("masking"),
    providerRef: text(),
    /** Message parts (160 GSM-7 or 70 Unicode characters each). */
    segments: integer().notNull().default(1),
    costPaisa: paisaColumn().notNull().default(0),
    error: text(),
    branchId: uuid().references(() => branches.id, { onDelete: "restrict", onUpdate: "restrict" }),
    relatedType: text(),
    relatedId: uuid(),
    /** MKT-11 (D-166): the customer the number belongs to when it was sent. */
    customerId: uuid().references(() => customers.id, restrict),
    /** INT-04: the failed attempt on another channel this SMS replaced. */
    fallbackOfId: uuid(),
    createdAt: createdAt(),
    sentAt: timestamptz(),
    deliveredAt: timestamptz(),
  },
  (t) => [
    index("sms_messages_created_idx").on(t.createdAt),
    index("sms_messages_phone_idx").on(t.toPhone, t.createdAt),
    index("sms_messages_related_idx").on(t.relatedType, t.relatedId),
    index("sms_messages_branch_id_idx").on(t.branchId),
    index("sms_messages_customer_idx").on(t.customerId, t.createdAt),
    check("sms_messages_cost_ck", sql`${t.costPaisa} >= 0 and ${t.segments} > 0`),
    check("sms_messages_related_ck", sql`(${t.relatedType} is null) = (${t.relatedId} is null)`),
    // CRD-16/17 (D-125): one message per ledger entry or statement, whatever the retries.
    uniqueIndex("sms_messages_credit_once_uq")
      .on(t.template, t.relatedType, t.relatedId)
      .where(sql`${t.template}::text in ('credit_sale', 'credit_payment', 'credit_statement')`),
  ],
);
