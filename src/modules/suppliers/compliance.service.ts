/**
 * SUP-14 (D-152): a supplier's compliance profile — BIN, TIN, trade licence, BFSA registration,
 * BSTI licence and PSR, with expiries. The supplier keeps it up to date from the portal by
 * request, backed by its uploaded documents; purchasing verifies and approves (the supplier row
 * changes, audited) or rejects. Staff with `supplier.manage` can also edit the fields directly
 * on the supplier. Expiring and expired items are flagged and announced daily.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  complianceState,
  type ComplianceChanges,
  type ComplianceItemDto,
  type ComplianceProfileDto,
  type ComplianceRequestDto,
  type complianceRequestListQuerySchema,
  type createComplianceRequestBodySchema,
  type decideComplianceRequestBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { supplierComplianceRequests, supplierDocuments, suppliers } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { supplierRefs, userRefs } from "../purchasing/common";
import * as suppliersRepository from "./suppliers.repository";

type SupplierRow = typeof suppliers.$inferSelect;
type RequestRow = typeof supplierComplianceRequests.$inferSelect;

const CHANGE_KEYS = [
  "bin",
  "tin",
  "tradeLicenceNo",
  "tradeLicenceExpiresOn",
  "bfsaRegNo",
  "bfsaExpiresOn",
  "bstiLicenceNo",
  "bstiExpiresOn",
  "psrValidUntil",
] as const satisfies readonly (keyof ComplianceChanges & keyof SupplierRow)[];

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function noticeDays(): Promise<number> {
  return getSetting("purchasing.documentExpiryNoticeDays");
}

/** The profile items of a supplier row. */
export function profileItems(
  row: Pick<SupplierRow, (typeof CHANGE_KEYS)[number]>,
  today: string,
  days: number,
): ComplianceItemDto[] {
  const item = (
    key: ComplianceItemDto["item"],
    number: string | null,
    expiresOn: string | null,
  ): ComplianceItemDto => ({
    item: key,
    number,
    expiresOn,
    state: complianceState(number, expiresOn, today, days),
  });
  return [
    item("bin", row.bin, null),
    item("tin", row.tin, null),
    item("trade_licence", row.tradeLicenceNo, row.tradeLicenceExpiresOn),
    item("bfsa", row.bfsaRegNo, row.bfsaExpiresOn),
    item("bsti", row.bstiLicenceNo, row.bstiExpiresOn),
    item("psr", null, row.psrValidUntil),
  ];
}

export async function profileIn(
  database: DbOrTx,
  supplierId: string,
): Promise<ComplianceProfileDto> {
  const [row] = await database.select().from(suppliers).where(eq(suppliers.id, supplierId));
  if (!row) throw notFound("Supplier");
  const [pending] = await database
    .select({ id: supplierComplianceRequests.id })
    .from(supplierComplianceRequests)
    .where(
      and(
        eq(supplierComplianceRequests.supplierId, supplierId),
        eq(supplierComplianceRequests.status, "submitted"),
      ),
    );
  return {
    supplierId,
    items: profileItems(row, businessDateOf(new Date()), await noticeDays()),
    pendingRequestId: pending?.id ?? null,
  };
}

export function profile(supplierId: string): Promise<ComplianceProfileDto> {
  return profileIn(db, supplierId);
}

export function listRequests(query: z.output<typeof complianceRequestListQuerySchema>) {
  return listRequestsIn(db, query);
}

function currentOf(row: SupplierRow, changes: ComplianceChanges): ComplianceChanges {
  const current: Record<string, string | null> = {};
  for (const key of CHANGE_KEYS) {
    if (changes[key] !== undefined) current[key] = row[key];
  }
  return current as ComplianceChanges;
}

export async function requestDtos(
  database: DbOrTx,
  rows: readonly RequestRow[],
  usersFrom: DbOrTx | null = database,
): Promise<ComplianceRequestDto[]> {
  if (rows.length === 0) return [];
  const [supplierRows, refs, users] = await Promise.all([
    database
      .select()
      .from(suppliers)
      .where(
        inArray(
          suppliers.id,
          rows.map((row) => row.supplierId),
        ),
      ),
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    usersFrom
      ? userRefs(
          usersFrom,
          rows.map((row) => row.decidedBy),
        )
      : () => null,
  ]);
  return rows.map((row) => {
    const supplier = supplierRows.find((candidate) => candidate.id === row.supplierId);
    const ref = refs.get(row.supplierId);
    if (!supplier || !ref) throw notFound("Compliance update");
    return {
      id: row.id,
      supplier: ref,
      changes: row.changes,
      current: currentOf(supplier, row.changes),
      documentIds: row.documentIds,
      note: row.note,
      status: row.status,
      decisionNote: row.decisionNote,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: users(row.decidedBy),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function findRequest(database: DbOrTx, id: string): Promise<RequestRow | undefined> {
  const [row] = await database
    .select()
    .from(supplierComplianceRequests)
    .where(eq(supplierComplianceRequests.id, id));
  return row;
}

export async function listRequestsIn(
  database: DbOrTx,
  query: z.output<typeof complianceRequestListQuerySchema>,
  usersFrom: DbOrTx | null = database,
): Promise<{ rows: ComplianceRequestDto[]; total: number }> {
  const where = and(
    query.supplierId ? eq(supplierComplianceRequests.supplierId, query.supplierId) : undefined,
    query.status ? eq(supplierComplianceRequests.status, query.status) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(supplierComplianceRequests)
      .where(where)
      .orderBy(by(supplierComplianceRequests.createdAt))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(supplierComplianceRequests)
      .where(where),
  ]);
  return { rows: await requestDtos(database, rows, usersFrom), total: count?.total ?? 0 };
}

export async function getRequest(id: string): Promise<ComplianceRequestDto> {
  const row = await findRequest(db, id);
  if (!row) throw notFound("Compliance update");
  const [dto] = await requestDtos(db, [row]);
  if (!dto) throw notFound("Compliance update");
  return dto;
}

/** The supplier asks for its details to change (one pending request at a time). */
export async function createRequest(
  context: AuthedContext,
  supplierId: string,
  body: z.output<typeof createComplianceRequestBodySchema>,
): Promise<{ id: string; created: boolean }> {
  const existing = await findRequest(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different request has this id");
    }
    return { id: existing.id, created: false };
  }
  if (body.documentIds.length > 0) {
    const documents = await db
      .select({ id: supplierDocuments.id })
      .from(supplierDocuments)
      .where(
        and(
          inArray(supplierDocuments.id, body.documentIds),
          eq(supplierDocuments.supplierId, supplierId),
          eq(supplierDocuments.isActive, true),
        ),
      );
    if (documents.length !== new Set(body.documentIds).size) {
      throw invalid("documentIds", "Choose your own active documents");
    }
  }
  await db.transaction(async (tx) => {
    const supplier = await suppliersRepository.lockSupplier(tx, supplierId);
    if (!supplier) throw notFound("Supplier");
    const [pending] = await tx
      .select({ id: supplierComplianceRequests.id })
      .from(supplierComplianceRequests)
      .where(
        and(
          eq(supplierComplianceRequests.supplierId, supplierId),
          eq(supplierComplianceRequests.status, "submitted"),
        ),
      );
    if (pending) {
      throw ruleError(
        BUSINESS_RULES.COMPLIANCE_REQUEST_STATE,
        "An earlier update is still waiting; withdraw it first",
        { requestId: pending.id },
      );
    }
    await tx.insert(supplierComplianceRequests).values({
      id: body.id,
      supplierId,
      changes: body.changes,
      documentIds: [...new Set(body.documentIds)],
      note: body.note,
      createdBy: context.actor.id,
    });
    await notify(tx, {
      audience: { roleKey: "purchaser" },
      branchId: null,
      type: "supplier_compliance.requested",
      title: `${supplier.name} asked to update its compliance details`,
      body: body.note,
      link: `/suppliers/${supplierId}?tab=compliance`,
      data: { supplierId, requestId: body.id },
    });
    await audit.record(tx, context, {
      action: "supplier_compliance.requested",
      entityType: "supplier_compliance_request",
      entityId: body.id,
      branchId: null,
      before: currentOf(supplier, body.changes),
      after: body.changes,
    });
  });
  return { id: body.id, created: true };
}

async function lockRequest(tx: Tx, id: string): Promise<RequestRow | undefined> {
  const [row] = await tx
    .select()
    .from(supplierComplianceRequests)
    .where(eq(supplierComplianceRequests.id, id))
    .for("update");
  return row;
}

function assertPending(row: RequestRow): void {
  if (row.status !== "submitted") {
    throw ruleError(
      BUSINESS_RULES.COMPLIANCE_REQUEST_STATE,
      "Only a waiting update can be decided or withdrawn",
      { status: row.status },
    );
  }
}

export async function withdrawRequest(
  context: AuthedContext,
  supplierId: string,
  id: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lockRequest(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Compliance update");
    assertPending(row);
    await tx
      .update(supplierComplianceRequests)
      .set({ status: "withdrawn", updatedAt: new Date() })
      .where(eq(supplierComplianceRequests.id, id));
    await audit.record(tx, context, {
      action: "supplier_compliance.withdrawn",
      entityType: "supplier_compliance_request",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "withdrawn" },
    });
  });
}

/** Purchasing approves (the supplier's details change) or rejects a waiting update. */
export async function decideRequest(
  context: AuthedContext,
  id: string,
  body: z.output<typeof decideComplianceRequestBodySchema>,
): Promise<ComplianceRequestDto> {
  await db.transaction(async (tx) => {
    const row = await lockRequest(tx, id);
    if (!row) throw notFound("Compliance update");
    assertPending(row);
    const supplier = await suppliersRepository.lockSupplier(tx, row.supplierId);
    if (!supplier) throw notFound("Supplier");
    const approve = body.decision === "approve";
    if (approve) {
      const values: Partial<Record<(typeof CHANGE_KEYS)[number], string | null>> = {};
      for (const key of CHANGE_KEYS) {
        const value = row.changes[key];
        if (value !== undefined) values[key] = value;
      }
      await suppliersRepository.updateSupplier(tx, row.supplierId, {
        ...values,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "supplier.updated",
        entityType: "supplier",
        entityId: row.supplierId,
        branchId: null,
        before: currentOf(supplier, row.changes),
        after: row.changes,
        reason: `Compliance update approved`,
      });
    }
    await tx
      .update(supplierComplianceRequests)
      .set({
        status: approve ? "approved" : "rejected",
        decisionNote: body.note,
        decidedAt: new Date(),
        decidedBy: context.actor.id,
        updatedAt: new Date(),
      })
      .where(eq(supplierComplianceRequests.id, id));
    await audit.record(tx, context, {
      action: approve ? "supplier_compliance.approved" : "supplier_compliance.rejected",
      entityType: "supplier_compliance_request",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: approve ? "approved" : "rejected", note: body.note },
    });
  });
  return getRequest(id);
}

/** Daily (with the supplier-document reminder): licences and PSR entering notice or expired. */
export async function remindExpiringProfiles(): Promise<number> {
  const days = await noticeDays();
  const today = businessDateOf(new Date());
  const rows = await db.select().from(suppliers).where(eq(suppliers.isActive, true));
  let notified = 0;
  for (const row of rows) {
    for (const item of profileItems(row, today, days)) {
      if (item.state !== "expiring" && item.state !== "expired") continue;
      for (const roleKey of ["purchaser", "owner"]) {
        const sent = await notify(db, {
          audience: { roleKey },
          branchId: null,
          type: `supplier_compliance.${item.state}`,
          title:
            item.state === "expired"
              ? `${row.name}: ${item.item.replace("_", " ").toUpperCase()} has expired`
              : `${row.name}: ${item.item.replace("_", " ").toUpperCase()} expires on ${item.expiresOn ?? ""}`,
          link: `/suppliers/${row.id}?tab=compliance`,
          data: { supplierId: row.id, item: item.item, expiresOn: item.expiresOn },
          key: `${row.id}:${item.item}:${item.expiresOn ?? ""}:${item.state}`,
        });
        if (sent) notified += 1;
      }
    }
  }
  return notified;
}
