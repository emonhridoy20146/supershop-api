import { sql } from "drizzle-orm";
import { check, index, integer, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, updatedAt, restrict } from "./columns";
import { users } from "./users";

/** What a file is for; decides allowed types, size, processing and visibility (modules/files). */
export const filePurpose = pgEnum("file_purpose", [
  "business_logo",
  "document_attachment",
  "catalog_image",
  "display_image",
  "payment_qr",
  "banner_image",
  "supplier_document",
  "employee_document",
  "delivery_proof",
  "transfer_slip",
  "dispute_evidence",
  "order_problem_photo",
  "whatsapp_media",
]);
export const fileVisibility = pgEnum("file_visibility", ["public", "private"]);

/** Stored outside the database under a random key (docs/06-security.md §7). */
export const files = pgTable(
  "files",
  {
    id: id(),
    storageKey: text().notNull().unique("files_storage_key_uq"),
    purpose: filePurpose().notNull(),
    visibility: fileVisibility().notNull(),
    mime: text().notNull(),
    size: integer().notNull(),
    sha256: text().notNull(),
    width: integer(),
    height: integer(),
    originalName: text(),
    ownerType: text(),
    ownerId: uuid(),
    uploadedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("files_uploaded_by_idx").on(t.uploadedBy),
    index("files_owner_idx").on(t.ownerType, t.ownerId),
    check("files_size_ck", sql`${t.size} > 0`),
    check("files_sha256_ck", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("files_owner_ck", sql`(${t.ownerType} is null) = (${t.ownerId} is null)`),
  ],
);
