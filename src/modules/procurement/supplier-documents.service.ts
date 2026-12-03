/**
 * Supplier documents (SRM-10): trade licences, BIN/TIN/BSTI certificates and agreements with
 * their validity. The supplier adds its own in the portal; staff who manage suppliers add and
 * withdraw any. A daily job reminds purchasing before a document expires and when it has.
 */
import {
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  type SupplierDocumentDto,
  type SupplierDocumentState,
  type createSupplierDocumentBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { idTaken } from "../inventory/doc-support";
import { notFound } from "../../lib/errors";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, fileUrl, requireFreeFileFor } from "../files/files.service";
import * as filesRepository from "../files/files.repository";
import { notify } from "../notifications/notify";
import { remindExpiringProfiles } from "../suppliers/compliance.service";
import { getSetting } from "../org/settings.service";
import { supplierRefs } from "../purchasing/common";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./collaboration.repository";
import type { SupplierDocumentRow } from "./collaboration.repository";

export const OWNER_TYPE = "supplier_document";

export async function documentDtos(
  database: DbOrTx,
  rows: readonly SupplierDocumentRow[],
  noticeDays: number,
): Promise<SupplierDocumentDto[]> {
  const suppliers = await supplierRefs(
    database,
    rows.map((row) => row.supplierId),
  );
  const today = businessDateOf(new Date());
  const out: SupplierDocumentDto[] = [];
  for (const row of rows) {
    const supplier = suppliers.get(row.supplierId);
    const file = await filesRepository.findFile(database, row.fileId);
    if (!supplier || !file) throw notFound("Document");
    const days = row.expiresOn === null ? null : businessDaysBetween(today, row.expiresOn);
    const state: SupplierDocumentState =
      days === null
        ? "no_expiry"
        : days < 0
          ? "expired"
          : days <= noticeDays
            ? "expiring"
            : "valid";
    const uploader = row.uploadedBy
      ? await database.query.users.findFirst({
          where: (users, { eq }) => eq(users.id, row.uploadedBy ?? ""),
        })
      : undefined;
    out.push({
      id: row.id,
      supplier,
      type: row.type,
      title: row.title,
      file: { id: file.id, url: fileUrl(file), mime: file.mime },
      issuedOn: row.issuedOn,
      expiresOn: row.expiresOn,
      daysToExpiry: days,
      state,
      uploadedAt: row.uploadedAt.toISOString(),
      uploadedBySupplier: uploader?.type === "supplier",
      isActive: row.isActive,
    });
  }
  return out;
}

export async function noticeDays(): Promise<number> {
  return getSetting("purchasing.documentExpiryNoticeDays");
}

/** Adds a document of a supplier inside the caller's transaction (staff or the portal). */
export async function addIn(
  tx: Tx,
  context: AuthedContext,
  supplierId: string,
  body: z.output<typeof createSupplierDocumentBodySchema>,
): Promise<SupplierDocumentRow> {
  await requireActiveSupplier(tx, supplierId);
  await requireFreeFileFor(
    body.fileId,
    "supplier_document",
    "fileId",
    { type: OWNER_TYPE, id: body.id },
    tx,
  );
  const row = await repository.insertDocument(tx, {
    id: body.id,
    supplierId,
    type: body.type,
    title: body.title,
    fileId: body.fileId,
    issuedOn: body.issuedOn,
    expiresOn: body.expiresOn,
    uploadedAt: new Date(),
    uploadedBy: context.actor.id,
  });
  await attachToOwner(tx, body.fileId, OWNER_TYPE, body.id);
  await audit.record(tx, context, {
    action: "supplier_document.added",
    entityType: "supplier_document",
    entityId: body.id,
    branchId: null,
    after: { supplierId, type: body.type, title: body.title, expiresOn: body.expiresOn },
  });
  return row;
}

/** Staff add a document to a supplier. Idempotent on `id`. */
export async function add(
  context: AuthedContext,
  supplierId: string,
  body: z.output<typeof createSupplierDocumentBodySchema>,
): Promise<{ document: SupplierDocumentDto; created: boolean }> {
  const existing = await repository.findDocument(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId) throw idTaken();
    const [dto] = await documentDtos(db, [existing], await noticeDays());
    if (!dto) throw notFound("Document");
    return { document: dto, created: false };
  }
  const row = await db.transaction((tx) => addIn(tx, context, supplierId, body));
  const [dto] = await documentDtos(db, [row], await noticeDays());
  if (!dto) throw notFound("Document");
  return { document: dto, created: true };
}

export async function list(
  supplierId: string,
  status: "active" | "inactive" | "all",
  state?: SupplierDocumentState,
): Promise<SupplierDocumentDto[]> {
  const rows = await repository.documentsOf(db, supplierId, status);
  const dtos = await documentDtos(db, rows, await noticeDays());
  return state ? dtos.filter((dto) => dto.state === state) : dtos;
}

/** Withdraws a document (replaced, or added by mistake); it stays on record. */
export async function deactivateIn(
  tx: Tx,
  context: AuthedContext,
  row: SupplierDocumentRow,
  reason: string,
): Promise<void> {
  if (!row.isActive) return;
  await repository.deactivateDocument(tx, row.id);
  await audit.record(tx, context, {
    action: "supplier_document.deactivated",
    entityType: "supplier_document",
    entityId: row.id,
    branchId: null,
    before: { isActive: true },
    after: { isActive: false },
    reason,
  });
}

export async function deactivate(context: AuthedContext, id: string, reason: string) {
  const row = await repository.findDocument(db, id);
  if (!row) throw notFound("Document");
  await db.transaction((tx) => deactivateIn(tx, context, row, reason));
  const refreshed = await repository.findDocument(db, id);
  if (!refreshed) throw notFound("Document");
  const [dto] = await documentDtos(db, [refreshed], await noticeDays());
  if (!dto) throw notFound("Document");
  return dto;
}

/**
 * Daily (job `supplier-document-expiry`): tells purchasing once when a document enters its
 * notice window and once when it has expired.
 */
export async function remindExpiring(_context: RequestContext): Promise<{ notified: number }> {
  const days = await noticeDays();
  const today = businessDateOf(new Date());
  const rows = await repository.expiringBy(db, addBusinessDays(today, days));
  const suppliers = await supplierRefs(
    db,
    rows.map((row) => row.supplierId),
  );
  let notified = 0;
  for (const row of rows) {
    if (!row.expiresOn) continue;
    const supplier = suppliers.get(row.supplierId);
    const expired = row.expiresOn < today;
    for (const roleKey of ["purchaser", "owner"]) {
      const sent = await notify(db, {
        audience: { roleKey },
        branchId: null,
        type: expired ? "supplier_document.expired" : "supplier_document.expiring",
        title: expired
          ? `${supplier?.name ?? "A supplier"}: ${row.title} has expired`
          : `${supplier?.name ?? "A supplier"}: ${row.title} expires on ${row.expiresOn}`,
        link: `/suppliers/${row.supplierId}?tab=documents`,
        data: { supplierId: row.supplierId, documentId: row.id, expiresOn: row.expiresOn },
        key: `${row.id}:${expired ? "expired" : "expiring"}`,
      });
      if (sent) notified += 1;
    }
  }
  // SUP-14: licence numbers and PSR kept on the supplier itself.
  notified += await remindExpiringProfiles();
  return { notified };
}
