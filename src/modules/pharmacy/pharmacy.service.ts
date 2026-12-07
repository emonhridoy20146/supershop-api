/**
 * Pharmacy module (task 7.X1, D-161). Off by default (`pharmacy.enabled`, per branch).
 *
 * - Medicines (products with drug details) sell only at a branch with the module on and a drug
 *   licence in force (`saleBlockFor`, used by the pricing snapshot, so the POS, the storefront and
 *   the server's own re-pricing all refuse them).
 * - Prescription-only and controlled medicines need a prescription recorded by a pharmacist
 *   (`pharmacy.dispense`) that names them, is still valid, belongs to the branch and covers the
 *   quantity; the seller must be a pharmacist too. Every such sale and return goes into the
 *   append-only dispensing register, which also keeps each prescription's balance.
 * - Receiving medicines needs a batch number, enough remaining shelf life and, by default, a
 *   supplier with a drug licence in force; returned medicines go to the damaged location unless
 *   `pharmacy.returnsRestock` is on.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  businessDateOf,
  needsPrescription,
  type DispenseEntryDto,
  type DrugClass,
  type PharmacyStatusDto,
  type PrescriptionDto,
  type PrescriptionStatus,
  type cancelPrescriptionBodySchema,
  type createPrescriptionBodySchema,
  type dispenseRegisterQuerySchema,
  type prescriptionListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { dispenseEntries, prescriptions } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { drugOf } from "../catalog/products.service";
import { attachToOwner, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, branchRef, branchRefs, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import * as repository from "./pharmacy.repository";
import type { PrescriptionRow } from "./pharmacy.repository";

const DAY_MS = 86_400_000;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function today(): string {
  return businessDateOf(new Date());
}

// Branch status ----------------------------------------------------------------------------------

interface BranchPharmacy {
  readonly enabled: boolean;
  readonly licence: { id: string; number: string; expiresOn: string | null } | null;
  readonly reason: string | null;
}

async function branchPharmacy(
  database: DbOrTx,
  branchId: string,
  day: string,
): Promise<BranchPharmacy> {
  const enabled = await getSetting("pharmacy.enabled", branchId, database);
  const licence = await repository.drugLicenceOf(database, branchId, day);
  const reason = !enabled
    ? "Medicines are not sold at this branch (the pharmacy counter is off)"
    : !licence
      ? "The branch has no drug licence in force"
      : null;
  return { enabled, licence, reason };
}

/**
 * Why medicines cannot be sold at the branch today, or null when they can. The pricing snapshot
 * puts it on every drug's `saleBlockedReason`.
 */
export async function saleBlockFor(
  database: DbOrTx,
  branchId: string,
  day: string,
): Promise<string | null> {
  return (await branchPharmacy(database, branchId, day)).reason;
}

export async function status(context: AuthedContext, branchId: string): Promise<PharmacyStatusDto> {
  assertBranchInScope(context, branchId);
  const state = await branchPharmacy(db, branchId, today());
  return {
    branch: await branchRef(db, branchId),
    enabled: state.enabled,
    licence: state.licence,
    canSell: state.reason === null,
    reason: state.reason,
  };
}

// Prescriptions --------------------------------------------------------------------------------

function statusOf(
  row: PrescriptionRow,
  items: readonly { prescribed: number; dispensed: number }[],
  day: string,
): PrescriptionStatus {
  if (row.cancelledAt) return "cancelled";
  if (items.every((item) => item.dispensed >= item.prescribed)) return "dispensed";
  return row.validUntil < day ? "expired" : "open";
}

async function prescriptionDtos(
  database: DbOrTx,
  rows: readonly PrescriptionRow[],
): Promise<PrescriptionDto[]> {
  const ids = rows.map((row) => row.id);
  const [items, dispensed, branches, users, customers] = await Promise.all([
    repository.itemsOf(database, ids),
    repository.dispensedOf(database, ids),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(database, [
      ...rows.map((row) => row.recordedBy),
      ...rows.flatMap((row) => (row.cancelledBy ? [row.cancelledBy] : [])),
    ]),
    repository.customerNames(
      database,
      rows.flatMap((row) => (row.customerId ? [row.customerId] : [])),
    ),
  ]);
  const drugs = new Map(
    (
      await repository.drugVariants(
        database,
        items.map((item) => item.variantId),
      )
    ).map((row) => [row.variantId, row]),
  );
  const day = today();
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const recordedBy = users(row.recordedBy);
    if (!branch || !recordedBy) throw notFound("Prescription");
    const lines = items
      .filter((item) => item.prescriptionId === row.id)
      .map((item) => {
        const variant = drugs.get(item.variantId);
        if (!variant) throw notFound("Product");
        const done = dispensed.find(
          (entry) => entry.prescriptionId === row.id && entry.variantId === item.variantId,
        );
        const dispensedMilli = Number(done?.qtyMilli ?? 0);
        return {
          variant: {
            id: variant.variantId,
            sku: variant.sku,
            name: variant.name,
            unitCode: variant.unitCode,
          },
          drug: drugOf(variant),
          prescribedMilli: item.qtyMilli,
          dispensedMilli,
          remainingMilli: Math.max(0, item.qtyMilli - dispensedMilli),
        };
      });
    const customer = customers.find((candidate) => candidate.id === row.customerId);
    return {
      id: row.id,
      branch,
      customer: customer ? { id: customer.id, name: customer.name } : null,
      patientName: row.patientName,
      patientAge: row.patientAge,
      prescriberName: row.prescriberName,
      prescriberRegNo: row.prescriberRegNo,
      issuedOn: row.issuedOn,
      validUntil: row.validUntil,
      status: statusOf(
        row,
        lines.map((line) => ({ prescribed: line.prescribedMilli, dispensed: line.dispensedMilli })),
        day,
      ),
      items: lines,
      fileIds: row.fileIds,
      note: row.note,
      recordedBy,
      recordedAt: row.recordedAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
    };
  });
}

async function visiblePrescription(context: AuthedContext, id: string): Promise<PrescriptionRow> {
  const row = await repository.findPrescription(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Prescription");
  return row;
}

export async function getPrescription(
  context: AuthedContext,
  id: string,
): Promise<PrescriptionDto> {
  const [dto] = await prescriptionDtos(db, [await visiblePrescription(context, id)]);
  if (!dto) throw notFound("Prescription");
  return dto;
}

export async function listPrescriptions(
  context: AuthedContext,
  query: z.output<typeof prescriptionListQuerySchema>,
): Promise<{ rows: PrescriptionDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const day = today();
  const open = and(isNull(prescriptions.cancelledAt), gte(prescriptions.validUntil, day));
  const fullyDispensed = sql`not exists (
    select 1 from prescription_items pi
    where pi.prescription_id = ${prescriptions.id}
      and pi.qty_milli > coalesce((select sum(d.qty_milli) from dispense_entries d
        where d.prescription_id = pi.prescription_id and d.variant_id = pi.variant_id), 0))`;
  const statusWhere =
    query.status === "cancelled"
      ? isNotNull(prescriptions.cancelledAt)
      : query.status === "dispensed"
        ? and(isNull(prescriptions.cancelledAt), fullyDispensed)
        : query.status === "open"
          ? and(open, sql`not (${fullyDispensed})`)
          : query.status === "expired"
            ? and(
                isNull(prescriptions.cancelledAt),
                lt(prescriptions.validUntil, day),
                sql`not (${fullyDispensed})`,
              )
            : undefined;
  const where = and(
    scope === "all" ? undefined : inArray(prescriptions.branchId, [...scope]),
    query.branchId ? eq(prescriptions.branchId, query.branchId) : undefined,
    query.customerId ? eq(prescriptions.customerId, query.customerId) : undefined,
    query.from ? gte(prescriptions.issuedOn, query.from) : undefined,
    query.to ? lte(prescriptions.issuedOn, query.to) : undefined,
    query.q
      ? or(
          sql`${prescriptions.patientName} ilike ${`%${query.q}%`}`,
          sql`${prescriptions.prescriberName} ilike ${`%${query.q}%`}`,
          sql`${prescriptions.prescriberRegNo} ilike ${`%${query.q}%`}`,
        )
      : undefined,
    statusWhere,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "issuedOn" ? prescriptions.issuedOn : prescriptions.recordedAt;
  const { rows, total } = await repository.listPrescriptions(
    db,
    where,
    [by(column), asc(prescriptions.id)],
    pageWindow(query),
  );
  return { rows: await prescriptionDtos(db, rows), total };
}

export async function recordPrescription(
  context: AuthedContext,
  body: z.output<typeof createPrescriptionBodySchema>,
): Promise<{ prescription: PrescriptionDto; created: boolean }> {
  const existing = await repository.findPrescription(db, body.id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.patientName !== body.patientName) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different prescription has this id");
    }
    return { prescription: await getPrescription(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  const day = today();
  const state = await branchPharmacy(db, body.branchId, day);
  if (state.reason) {
    throw ruleError(BUSINESS_RULES.PHARMACY_UNAVAILABLE, state.reason, {
      branchId: body.branchId,
    });
  }
  if (body.issuedOn > day) throw invalid("issuedOn", "The prescription date is in the future");
  const validDays = await getSetting("pharmacy.prescriptionValidDays", undefined, db);
  const validUntil = addBusinessDays(body.issuedOn, validDays - 1);
  if (validUntil < day) {
    throw ruleError(
      BUSINESS_RULES.PRESCRIPTION_INVALID,
      `This prescription is older than ${validDays} days`,
      { issuedOn: body.issuedOn, validUntil },
    );
  }
  const drugs = new Map(
    (
      await repository.drugVariants(
        db,
        body.items.map((item) => item.variantId),
      )
    ).map((row) => [row.variantId, row]),
  );
  body.items.forEach((item, index) => {
    const variant = drugs.get(item.variantId);
    if (!variant) throw invalid(`items.${index}.variantId`, "Product not found");
    if (variant.drugClass === null) {
      throw invalid(`items.${index}.variantId`, `${variant.sku} is not a medicine`);
    }
  });
  await db.transaction(async (tx) => {
    const owner = { type: "prescription", id: body.id };
    await repository.insertPrescription(
      tx,
      {
        id: body.id,
        branchId: body.branchId,
        customerId: body.customerId,
        patientName: body.patientName,
        patientAge: body.patientAge,
        prescriberName: body.prescriberName,
        prescriberRegNo: body.prescriberRegNo,
        issuedOn: body.issuedOn,
        validUntil,
        fileIds: body.fileIds,
        note: body.note,
        recordedBy: context.actor.id,
      },
      body.items.map((item, index) => ({
        id: newId(),
        prescriptionId: body.id,
        lineNo: index + 1,
        variantId: item.variantId,
        qtyMilli: item.qtyMilli,
      })),
    );
    for (const [index, fileId] of body.fileIds.entries()) {
      await requireFreeFileFor(fileId, "document_attachment", `fileIds.${index}`, owner, tx);
      await attachToOwner(tx, fileId, owner.type, owner.id);
    }
    await audit.record(tx, context, {
      action: "prescription.recorded",
      entityType: "prescription",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, validUntil },
    });
  });
  return { prescription: await getPrescription(context, body.id), created: true };
}

export async function cancelPrescription(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelPrescriptionBodySchema>,
): Promise<PrescriptionDto> {
  await visiblePrescription(context, id);
  await db.transaction(async (tx) => {
    const row = await repository.lockPrescription(tx, id);
    if (!row) throw notFound("Prescription");
    if (row.cancelledAt) return;
    const dispensed = await repository.dispensedOf(tx, [id]);
    if (dispensed.some((entry) => Number(entry.qtyMilli) > 0)) {
      throw ruleError(
        BUSINESS_RULES.PRESCRIPTION_INVALID,
        "Medicines were already sold against this prescription; it cannot be cancelled",
        { prescriptionId: id },
      );
    }
    await repository.cancelPrescription(tx, id, {
      cancelledAt: new Date(),
      cancelledBy: context.actor.id,
      cancelReason: body.reason,
    });
    await audit.record(tx, context, {
      action: "prescription.cancelled",
      entityType: "prescription",
      entityId: id,
      branchId: row.branchId,
      before: { cancelledAt: null },
      after: { reason: body.reason },
    });
  });
  return getPrescription(context, id);
}

// Selling and returning ----------------------------------------------------------------------------

export interface DispenseLine {
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly drugClass: DrugClass | null | undefined;
}

/**
 * Checks a sale's prescription-only lines and writes them into the dispensing register, inside
 * the sale's transaction. Lines of other goods (and OTC medicines) pass untouched.
 */
export async function dispenseForSale(
  tx: Tx,
  context: AuthedContext,
  sale: {
    readonly id: string;
    readonly branchId: string;
    readonly customerId: string | null;
    readonly businessDate: string;
    readonly prescriptionId: string | null;
    readonly lines: readonly DispenseLine[];
  },
): Promise<void> {
  const quantities = new Map<string, { qtyMilli: number; drugClass: DrugClass }>();
  for (const line of sale.lines) {
    if (!line.drugClass || !needsPrescription(line.drugClass)) continue;
    const before = quantities.get(line.variantId)?.qtyMilli ?? 0;
    quantities.set(line.variantId, {
      qtyMilli: before + line.qtyMilli,
      drugClass: line.drugClass,
    });
  }
  if (quantities.size === 0) return;
  const variantIds = [...quantities.keys()];
  if (!context.actor.permissions.has("pharmacy.dispense")) {
    throw ruleError(
      BUSINESS_RULES.PHARMACIST_REQUIRED,
      "Prescription-only medicines are sold by a pharmacist",
      { variantIds },
    );
  }
  if (!sale.prescriptionId) {
    throw ruleError(
      BUSINESS_RULES.PRESCRIPTION_REQUIRED,
      "Record the prescription for the prescription-only medicines first",
      { variantIds },
    );
  }
  const prescription = await repository.lockPrescription(tx, sale.prescriptionId);
  const refuse = (message: string, details: Record<string, unknown> = {}) =>
    ruleError(BUSINESS_RULES.PRESCRIPTION_INVALID, message, {
      prescriptionId: sale.prescriptionId,
      ...details,
    });
  if (!prescription || prescription.branchId !== sale.branchId) {
    throw refuse("This prescription was not recorded at this branch");
  }
  if (prescription.cancelledAt) throw refuse("This prescription was cancelled");
  if (prescription.validUntil < sale.businessDate) {
    throw refuse(`This prescription expired on ${prescription.validUntil}`, {
      validUntil: prescription.validUntil,
    });
  }
  if (prescription.customerId && sale.customerId && prescription.customerId !== sale.customerId) {
    throw refuse("This prescription belongs to another customer");
  }
  const [items, dispensed] = await Promise.all([
    repository.itemsOf(tx, [prescription.id]),
    repository.dispensedOf(tx, [prescription.id]),
  ]);
  for (const [variantId, { qtyMilli }] of quantities) {
    const item = items.find((candidate) => candidate.variantId === variantId);
    if (!item) throw refuse("The prescription does not name this medicine", { variantId });
    const done = Number(dispensed.find((entry) => entry.variantId === variantId)?.qtyMilli ?? 0);
    const remainingMilli = item.qtyMilli - done;
    if (qtyMilli > remainingMilli) {
      throw refuse("More than the prescription leaves to dispense", {
        variantId,
        remainingMilli: Math.max(0, remainingMilli),
        qtyMilli,
      });
    }
  }
  await repository.insertDispenses(
    tx,
    [...quantities].map(([variantId, { qtyMilli, drugClass }]) => ({
      id: newId(),
      kind: "sale" as const,
      branchId: sale.branchId,
      variantId,
      drugClass,
      qtyMilli,
      prescriptionId: prescription.id,
      saleId: sale.id,
      saleReturnId: null,
      businessDate: sale.businessDate,
      dispensedBy: context.actor.id,
    })),
  );
}

/**
 * A return of a sale's registered medicines: negative register rows on the same prescription
 * (so the patient may collect them again), inside the return's transaction.
 */
export async function dispenseForReturn(
  tx: Tx,
  context: AuthedContext,
  input: {
    readonly saleId: string;
    readonly saleReturnId: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly lines: readonly { readonly variantId: string; readonly qtyMilli: number }[];
  },
): Promise<void> {
  const sold = await repository.saleDispenses(tx, input.saleId);
  if (sold.length === 0) return;
  const rows = [];
  for (const line of input.lines) {
    const entry = sold.find((candidate) => candidate.variantId === line.variantId);
    if (!entry || line.qtyMilli <= 0) continue;
    rows.push({
      id: newId(),
      kind: "return" as const,
      branchId: input.branchId,
      variantId: line.variantId,
      drugClass: entry.drugClass,
      qtyMilli: -line.qtyMilli,
      prescriptionId: entry.prescriptionId,
      saleId: input.saleId,
      saleReturnId: input.saleReturnId,
      businessDate: input.businessDate,
      dispensedBy: context.actor.id,
    });
  }
  await repository.insertDispenses(tx, rows);
}

/** The SKUs among `variantIds` that are medicines and must not go back on the shelf. */
export async function noRestockVariants(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Set<string>> {
  if (await getSetting("pharmacy.returnsRestock", branchId, database)) return new Set();
  const drugs = await repository.drugVariants(database, variantIds);
  return new Set(drugs.filter((row) => row.drugClass !== null).map((row) => row.variantId));
}

/** Receiving medicines: batch number, remaining shelf life and the supplier's drug licence. */
export async function assertReceivable(
  tx: Tx,
  receipt: {
    readonly branchId: string;
    readonly supplierId: string;
    readonly businessDate: string;
    readonly items: readonly {
      readonly variantId: string;
      readonly lineNo: number;
      readonly batchNo: string | null;
      readonly expiryDate: string | null;
    }[];
  },
): Promise<void> {
  const drugs = new Map(
    (
      await repository.drugVariants(
        tx,
        receipt.items.map((item) => item.variantId),
      )
    )
      .filter((row) => row.drugClass !== null)
      .map((row) => [row.variantId, row]),
  );
  if (drugs.size === 0) return;
  if (await getSetting("pharmacy.requireSupplierLicence", undefined, tx)) {
    const supplier = await repository.supplierDrugLicence(tx, receipt.supplierId);
    const valid =
      supplier?.drugLicenceNo &&
      (supplier.drugLicenceExpiresOn === null ||
        supplier.drugLicenceExpiresOn >= receipt.businessDate);
    if (!valid) {
      throw ruleError(
        BUSINESS_RULES.SUPPLIER_DRUG_LICENCE,
        "Medicines are bought only from a supplier whose drug licence is on file and in force",
        {
          supplierId: receipt.supplierId,
          drugLicenceNo: supplier?.drugLicenceNo ?? null,
          drugLicenceExpiresOn: supplier?.drugLicenceExpiresOn ?? null,
        },
      );
    }
  }
  const minDays = await getSetting("pharmacy.minShelfLifeDaysOnReceipt", receipt.branchId, tx);
  for (const item of receipt.items) {
    const drug = drugs.get(item.variantId);
    if (!drug) continue;
    if (!item.batchNo) {
      throw ruleError(BUSINESS_RULES.BATCH_REQUIRED, `${drug.sku} needs a batch number`, {
        variantId: item.variantId,
        sku: drug.sku,
        line: item.lineNo,
      });
    }
    if (item.expiryDate === null) continue;
    const daysLeft = Math.round(
      (Date.parse(`${item.expiryDate}T00:00:00Z`) -
        Date.parse(`${receipt.businessDate}T00:00:00Z`)) /
        DAY_MS,
    );
    if (daysLeft <= 0 || daysLeft < minDays) {
      throw ruleError(
        BUSINESS_RULES.SHORT_SHELF_LIFE,
        `${drug.sku} expires in ${Math.max(0, daysLeft)} days; at least ${minDays} are needed`,
        {
          variantId: item.variantId,
          sku: drug.sku,
          line: item.lineNo,
          expiryDate: item.expiryDate,
          daysLeft,
          minDays,
        },
      );
    }
  }
}

// Dispensing register ----------------------------------------------------------------------------

export async function register(
  context: AuthedContext,
  query: z.output<typeof dispenseRegisterQuerySchema>,
): Promise<{ rows: DispenseEntryDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const where = and(
    scope === "all" ? undefined : inArray(dispenseEntries.branchId, [...scope]),
    query.branchId ? eq(dispenseEntries.branchId, query.branchId) : undefined,
    query.variantId ? eq(dispenseEntries.variantId, query.variantId) : undefined,
    query.prescriptionId ? eq(dispenseEntries.prescriptionId, query.prescriptionId) : undefined,
    query.drugClass ? eq(dispenseEntries.drugClass, query.drugClass) : undefined,
    query.from ? gte(dispenseEntries.businessDate, query.from) : undefined,
    query.to ? lte(dispenseEntries.businessDate, query.to) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listDispenses(
    db,
    where,
    [by(dispenseEntries.dispensedAt), asc(dispenseEntries.id)],
    pageWindow(query),
  );
  const entries = rows.map((row) => row.entry);
  const prescriptionIds = [
    ...new Set(entries.flatMap((entry) => (entry.prescriptionId ? [entry.prescriptionId] : []))),
  ];
  const [branches, users, drugs, scripts] = await Promise.all([
    branchRefs(
      db,
      entries.map((entry) => entry.branchId),
    ),
    userRefs(
      db,
      entries.map((entry) => entry.dispensedBy),
    ),
    repository.drugVariants(
      db,
      entries.map((entry) => entry.variantId),
    ),
    prescriptionIds.length > 0
      ? db.select().from(prescriptions).where(inArray(prescriptions.id, prescriptionIds))
      : Promise.resolve([]),
  ]);
  return {
    rows: rows.map(({ entry, invoiceNo }) => {
      const branch = branches.get(entry.branchId);
      const by = users(entry.dispensedBy);
      const variant = drugs.find((candidate) => candidate.variantId === entry.variantId);
      if (!branch || !by || !variant) throw notFound("Register entry");
      const script = scripts.find((candidate) => candidate.id === entry.prescriptionId);
      return {
        id: entry.id,
        kind: entry.kind,
        branch,
        variant: {
          id: variant.variantId,
          sku: variant.sku,
          name: variant.name,
          unitCode: variant.unitCode,
        },
        drugClass: entry.drugClass,
        qtyMilli: entry.qtyMilli,
        prescription: script
          ? {
              id: script.id,
              patientName: script.patientName,
              prescriberName: script.prescriberName,
              prescriberRegNo: script.prescriberRegNo,
            }
          : null,
        sale: { id: entry.saleId, invoiceNo: invoiceNo ?? "" },
        saleReturnId: entry.saleReturnId,
        businessDate: entry.businessDate,
        dispensedBy: by,
        dispensedAt: entry.dispensedAt.toISOString(),
      };
    }),
    total,
  };
}
