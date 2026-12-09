/**
 * WFL-06 (task 7.4, D-165): finds any commentable document and checks that the caller may read
 * it — the document type's read permission and, for branch documents, one of its branches.
 */
import { DOC_REF_VIEW_PERMISSIONS, can, type DocRefType } from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import type { PersonAccess } from "./workflow.repository";

interface Locator {
  readonly table: string;
  /** The column holding the document id (the anchor table of partitioned sales). */
  readonly idColumn: string;
  /** Empty: a business-wide record (products, customers, suppliers). */
  readonly branchColumns: readonly string[];
  /** The `audit_log.entity_type` of the document. */
  readonly auditEntity: string;
}

const branch = (table: string, auditEntity = table.replace(/s$/, "")): Locator => ({
  table,
  idColumn: "id",
  branchColumns: ["branch_id"],
  auditEntity,
});

export const DOCUMENT_LOCATORS: Readonly<Record<DocRefType, Locator>> = {
  purchase_order: branch("purchase_orders"),
  goods_receipt: branch("goods_receipts"),
  purchase_return: branch("purchase_returns"),
  requisition: branch("requisitions"),
  rfq: branch("rfqs"),
  supplier_claim: branch("supplier_claims"),
  debit_note: branch("debit_notes"),
  adjustment: branch("adjustments"),
  transfer: {
    table: "transfers",
    idColumn: "id",
    branchColumns: ["from_branch_id", "to_branch_id"],
    auditEntity: "transfer",
  },
  stock_count: branch("stock_counts"),
  destruction: branch("destructions"),
  repack: branch("repacks"),
  production_order: branch("production_orders"),
  pick_list: branch("pick_lists"),
  quote: branch("quotes"),
  sales_order: branch("sales_orders"),
  challan: branch("challans"),
  shipment: {
    table: "shipments",
    idColumn: "id",
    branchColumns: ["from_branch_id", "to_branch_id"],
    auditEntity: "shipment",
  },
  sale: {
    table: "sale_invoices",
    idColumn: "sale_id",
    branchColumns: ["branch_id"],
    auditEntity: "sale",
  },
  sale_return: branch("sale_returns"),
  online_order: branch("orders", "order"),
  supplier_payment: branch("supplier_payments"),
  payment_batch: branch("payment_batches", "payment_batch"),
  expense: branch("expenses"),
  journal_entry: branch("journal_entries", "journal_entry"),
  consignment_settlement: branch("consignment_settlements"),
  payroll_run: branch("payroll_runs"),
  customer: { table: "customers", idColumn: "id", branchColumns: [], auditEntity: "customer" },
  supplier: { table: "suppliers", idColumn: "id", branchColumns: [], auditEntity: "supplier" },
  product: { table: "products", idColumn: "id", branchColumns: [], auditEntity: "product" },
  task: branch("tasks"),
  shelf_capture: branch("shelf_captures"),
};

export interface LocatedDocument {
  /** The document's branches (two for transfers and shipments); empty when business-wide. */
  readonly branchIds: readonly string[];
  /** True for products, customers and suppliers. */
  readonly businessWide: boolean;
}

export async function locateDocument(
  database: DbOrTx,
  refType: DocRefType,
  refId: string,
): Promise<LocatedDocument | null> {
  const locator = DOCUMENT_LOCATORS[refType];
  const columns =
    locator.branchColumns.length === 0
      ? sql`1 as one`
      : sql.join(
          locator.branchColumns.map((column) => sql`${sql.identifier(column)}::text`),
          sql`, `,
        );
  const result = await database.execute<Record<string, string | null>>(
    sql`select ${columns} from ${sql.identifier(locator.table)}
        where ${sql.identifier(locator.idColumn)} = ${refId} limit 1`,
  );
  const row = result.rows[0];
  if (!row) return null;
  const branchIds = locator.branchColumns
    .map((column) => row[column])
    .filter((value): value is string => typeof value === "string");
  return { branchIds: [...new Set(branchIds)], businessWide: locator.branchColumns.length === 0 };
}

function visibleTo(scope: ReadonlySet<string> | "all", located: LocatedDocument): boolean {
  if (located.businessWide || scope === "all") return true;
  // A branch document without a branch (business-wide expense, journal, payroll) needs every branch.
  return located.branchIds.some((id) => scope.has(id));
}

/** The document, if the caller may read it; otherwise 404 (its existence is not revealed). */
export async function readableDocument(
  database: DbOrTx,
  context: AuthedContext,
  refType: DocRefType,
  refId: string,
): Promise<LocatedDocument> {
  const located = can(context.actor.permissions, DOC_REF_VIEW_PERMISSIONS[refType])
    ? await locateDocument(database, refType, refId)
    : null;
  if (!located || !visibleTo(context.actor.branchIds, located)) throw notFound("Document");
  return located;
}

/** Whether someone else (by their loaded access) may read the document. */
export function canPersonRead(
  person: PersonAccess,
  refType: DocRefType,
  located: LocatedDocument,
): boolean {
  if (!person.isActive) return false;
  const owner = person.roleKeys.includes("owner");
  if (!owner && !person.permissions.has(DOC_REF_VIEW_PERMISSIONS[refType])) return false;
  return visibleTo(person.branchIds, located);
}
