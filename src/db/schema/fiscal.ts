/**
 * Fiscal devices (task 7.16 part 3b, D-187; INT-09, VAT-18, VAT-19). A branch's registered
 * devices (SDC per counter, EFD per branch, PKI signing key, simulator) and one fiscal receipt per
 * sale or return, written in the document's own transaction. A signed receipt never changes
 * (`fiscal_receipts_signed_final`) and no receipt is deleted.
 */
import {
  FISCAL_DEVICE_MODES,
  FISCAL_DEVICE_STATUSES,
  FISCAL_DOC_TYPES,
  FISCAL_RECEIPT_STATUSES,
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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { branches, terminals } from "./org";
import { users } from "./users";

export const fiscalDeviceMode = pgEnum("fiscal_device_mode", FISCAL_DEVICE_MODES);
export const fiscalDeviceStatus = pgEnum("fiscal_device_status", FISCAL_DEVICE_STATUSES);
export const fiscalDocType = pgEnum("fiscal_doc_type", FISCAL_DOC_TYPES);
export const fiscalReceiptStatus = pgEnum("fiscal_receipt_status", FISCAL_RECEIPT_STATUSES);

export const fiscalDevices = pgTable(
  "fiscal_devices",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    /** The counter an SDC sits on; null = the whole branch. */
    terminalId: uuid().references(() => terminals.id, restrict),
    mode: fiscalDeviceMode().notNull(),
    name: text().notNull(),
    serialNo: text().notNull(),
    nbrRegistrationNo: text(),
    /** PKI: the private key, sealed (AES-256-GCM, `lib/secret-box`). */
    keyEnc: text(),
    certificatePem: text(),
    keyRotatedAt: timestamptz(),
    status: fiscalDeviceStatus().notNull().default("active"),
    retiredAt: timestamptz(),
    retireReason: text(),
    lastSeenAt: timestamptz(),
    lastError: text(),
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
    unique("fiscal_devices_serial_uq").on(t.mode, t.serialNo),
    uniqueIndex("fiscal_devices_active_place_uq")
      .on(t.branchId, sql`coalesce(${t.terminalId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`${t.status} = 'active'`),
    index("fiscal_devices_terminal_idx").on(t.terminalId),
    index("fiscal_devices_created_by_idx").on(t.createdBy),
    index("fiscal_devices_updated_by_idx").on(t.updatedBy),
    check("fiscal_devices_key_ck", sql`(${t.mode} = 'pki') = (${t.keyEnc} is not null)`),
    check("fiscal_devices_sdc_ck", sql`${t.mode} <> 'sdc' or ${t.terminalId} is not null`),
    check(
      "fiscal_devices_retired_ck",
      sql`(${t.status} = 'retired') = (${t.retiredAt} is not null) and (${t.retiredAt} is null) = (${t.retireReason} is null)`,
    ),
  ],
);

export const fiscalReceipts = pgTable(
  "fiscal_receipts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    deviceId: uuid()
      .notNull()
      .references(() => fiscalDevices.id, restrict),
    docType: fiscalDocType().notNull(),
    /** The sale or return (sales are partitioned, so no foreign key; `doc_at` is its time). */
    docId: uuid().notNull(),
    docNo: text().notNull(),
    docAt: timestamptz().notNull(),
    /** The canonical `FiscalDocument` the device signs. */
    payload: jsonb().notNull(),
    payloadHash: text().notNull(),
    status: fiscalReceiptStatus().notNull().default("queued"),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamptz(),
    approvalCode: text(),
    deviceRef: text(),
    signedPayload: text(),
    signedAt: timestamptz(),
    lastError: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("fiscal_receipts_doc_uq").on(t.docType, t.docId),
    index("fiscal_receipts_device_idx").on(t.deviceId, t.status, t.createdAt),
    index("fiscal_receipts_branch_idx").on(t.branchId, t.createdAt),
    index("fiscal_receipts_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'queued'`),
    check(
      "fiscal_receipts_signed_ck",
      sql`(${t.status} = 'signed') = (${t.approvalCode} is not null and ${t.signedAt} is not null and ${t.signedPayload} is not null and ${t.deviceRef} is not null)`,
    ),
    check("fiscal_receipts_attempts_ck", sql`${t.attempts} >= 0`),
  ],
);
