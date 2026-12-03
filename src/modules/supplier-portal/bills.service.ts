/**
 * Supplier portal: bills, receiving outcome and invoices (SUP-07, SUP-08, SUP-17; D-152). Reads
 * run inside `asSupplier()` (RLS) with the supplier also filtered explicitly; writes run as the
 * application role, scoped to the signed-in supplier.
 */
import type {
  ReceivingOutcomeDto,
  SupplierAgeingDto,
  SupplierBillDto,
  SupplierInvoiceDto,
  billListQuerySchema,
  submitSupplierInvoiceBodySchema,
  supplierInvoiceListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as bills from "../purchasing/supplier-bills.service";
import { supplierIdOf } from "./portal.service";
import { asSupplier } from "./scope";

export async function myBills(
  context: AuthedContext,
  query: z.output<typeof billListQuerySchema>,
): Promise<{ rows: SupplierBillDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) =>
    bills.billsIn(tx, { supplierId, branchIds: "all", branchId: query.branchId }, query),
  );
}

export async function myAgeing(context: AuthedContext): Promise<SupplierAgeingDto> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => bills.ageingIn(tx, { supplierId, branchIds: "all" }));
}

export async function receiptOutcome(
  context: AuthedContext,
  receiptId: string,
): Promise<ReceivingOutcomeDto> {
  const supplierId = await supplierIdOf(context);
  const result = await asSupplier(supplierId, (tx) => bills.outcomeIn(tx, receiptId, supplierId));
  if (!result) throw notFound("Goods receipt");
  return result;
}

export async function myInvoices(
  context: AuthedContext,
  query: z.output<typeof supplierInvoiceListQuerySchema>,
): Promise<{ rows: SupplierInvoiceDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) =>
    bills.listInvoicesIn(tx, "all", { ...query, supplierId }, null),
  );
}

export async function myInvoice(context: AuthedContext, id: string): Promise<SupplierInvoiceDto> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, async (tx) => {
    const row = await bills.findInvoice(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Invoice");
    return bills.oneDto(tx, row, null);
  });
}

export async function submitInvoice(
  context: AuthedContext,
  body: z.output<typeof submitSupplierInvoiceBodySchema>,
): Promise<{ invoice: SupplierInvoiceDto; created: boolean }> {
  const supplierId = await supplierIdOf(context);
  const { invoice, created } = await bills.recordInvoice(context, supplierId, body, "portal");
  return { invoice: await myInvoice(context, invoice.id), created };
}

export async function withdrawInvoice(
  context: AuthedContext,
  id: string,
): Promise<SupplierInvoiceDto> {
  const supplierId = await supplierIdOf(context);
  await bills.withdrawInvoice(context, supplierId, id);
  return myInvoice(context, id);
}

export async function invoiceFile(context: AuthedContext, id: string) {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => bills.findInvoice(tx, id));
  if (!row || row.supplierId !== supplierId) throw notFound("Invoice");
  return bills.invoiceFile(row);
}
