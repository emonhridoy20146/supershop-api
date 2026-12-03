/**
 * Supplier portal, part 3 of task 6.E7 (D-152): cost-change proposals (SUP-17), delivery
 * appointments (SUP-16) and product proposals (SUP-13). Reads run inside `asSupplier()` (RLS);
 * writes run as the application role, scoped to the signed-in supplier.
 */
import { businessDateOf } from "@supershop/shared";
import type {
  DockAppointmentDto,
  DockBranchDto,
  PortalCatalogItemDto,
  PortalPriceListDto,
  ProductProposalDto,
  bookDockAppointmentBodySchema,
  createProductProposalBodySchema,
  dockAppointmentListQuerySchema,
  productProposalListQuerySchema,
  proposePriceListBodySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as dock from "../procurement/dock-appointments.service";
import * as priceLists from "../procurement/price-lists.service";
import * as proposals from "../procurement/product-proposals.service";
import { supplierIdOf } from "./portal.service";
import { asSupplier } from "./scope";

// SUP-17 ------------------------------------------------------------------------------------------

async function priceListsOf(
  tx: Tx,
  supplierId: string,
  id: string | null,
): Promise<PortalPriceListDto[]> {
  const lists = await tx.execute<{
    id: string;
    effective_from: string;
    status: PortalPriceListDto["status"];
    note: string | null;
    proposed_by_supplier: boolean;
    decision_note: string | null;
    decided_at: Date | null;
    created_at: Date;
  }>(sql`
    select id, effective_from::text, status::text as status, note, proposed_by_supplier,
      decision_note, decided_at, created_at
    from supplier_price_lists
    where supplier_id = ${supplierId} and status <> 'draft' ${id ? sql`and id = ${id}` : sql``}
    order by effective_from desc, created_at desc
    limit 200`);
  if (lists.rows.length === 0) return [];
  const items = await tx.execute<{
    price_list_id: string;
    sku: string;
    name: string;
    product_name: string;
    cost_paisa: string;
    previous_cost_paisa: string | null;
  }>(sql`
    select i.price_list_id, v.sku, v.name, p.name as product_name, i.cost_paisa::text,
      i.previous_cost_paisa::text
    from supplier_price_list_items i
    join variants v on v.id = i.variant_id
    join products p on p.id = v.product_id
    where i.price_list_id in (${sql.join(
      lists.rows.map((row) => sql`${row.id}`),
      sql`, `,
    )})
    order by v.sku`);
  return lists.rows.map((row) => ({
    id: row.id,
    effectiveFrom: row.effective_from,
    status: row.status,
    note: row.note,
    proposedBySupplier: row.proposed_by_supplier,
    decisionNote: row.decision_note,
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    lines: items.rows
      .filter((item) => item.price_list_id === row.id)
      .map((item) => ({
        sku: item.sku,
        name: item.name,
        productName: item.product_name,
        costPaisa: Number(item.cost_paisa),
        previousCostPaisa:
          item.previous_cost_paisa === null ? null : Number(item.previous_cost_paisa),
      })),
  }));
}

export async function myPriceLists(context: AuthedContext): Promise<PortalPriceListDto[]> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => priceListsOf(tx, supplierId, null));
}

async function myPriceList(supplierId: string, id: string): Promise<PortalPriceListDto> {
  const [row] = await asSupplier(supplierId, (tx) => priceListsOf(tx, supplierId, id));
  if (!row) throw notFound("Price list");
  return row;
}

export async function getPriceList(context: AuthedContext, id: string) {
  return myPriceList(await supplierIdOf(context), id);
}

export async function proposeCosts(
  context: AuthedContext,
  body: z.output<typeof proposePriceListBodySchema>,
): Promise<{ priceList: PortalPriceListDto; created: boolean }> {
  const supplierId = await supplierIdOf(context);
  const { id, created } = await priceLists.propose(context, supplierId, body);
  return { priceList: await myPriceList(supplierId, id), created };
}

/** The products the supplier supplies, with the cost in force (no stock or sales figures). */
export async function catalog(context: AuthedContext): Promise<PortalCatalogItemDto[]> {
  const supplierId = await supplierIdOf(context);
  const today = businessDateOf(new Date());
  return asSupplier(supplierId, async (tx) => {
    const result = await tx.execute<{
      variant_id: string;
      sku: string;
      name: string;
      product_name: string;
      unit_code: string | null;
      supplier_sku: string | null;
      cost: string | null;
    }>(sql`
      select v.id as variant_id, v.sku, v.name, p.name as product_name, u.code as unit_code,
        sp.supplier_sku,
        (select i.cost_paisa from supplier_price_list_items i
          join supplier_price_lists l on l.id = i.price_list_id
          where l.supplier_id = ${supplierId} and l.status = 'approved'
            and l.effective_from <= ${today}::date and i.variant_id = v.id
          order by l.effective_from desc, l.created_at desc limit 1)::text as cost
      from supplier_products sp
      join variants v on v.id = sp.variant_id
      join products p on p.id = v.product_id
      left join units u on u.id = p.base_unit_id
      where sp.supplier_id = ${supplierId} and v.status = 'active' and p.status = 'active'
      order by p.name, v.sku`);
    return result.rows.map((row) => ({
      variantId: row.variant_id,
      sku: row.sku,
      name: row.name,
      productName: row.product_name,
      unitCode: row.unit_code,
      supplierSku: row.supplier_sku,
      currentCostPaisa: row.cost === null ? null : Number(row.cost),
    }));
  });
}

// SUP-16 ------------------------------------------------------------------------------------------

/** Branches that take delivery bookings, with their dock hours. */
export async function dockBranches(context: AuthedContext): Promise<DockBranchDto[]> {
  await supplierIdOf(context);
  return dock.bookableBranches();
}

export async function dockSlots(context: AuthedContext, branchId: string, date: string) {
  await supplierIdOf(context);
  return dock.slots(branchId, date);
}

export async function myAppointments(
  context: AuthedContext,
  query: z.output<typeof dockAppointmentListQuerySchema>,
): Promise<{ rows: DockAppointmentDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => dock.listIn(tx, "all", { ...query, supplierId }));
}

async function myAppointment(supplierId: string, id: string): Promise<DockAppointmentDto> {
  return asSupplier(supplierId, async (tx) => {
    const row = await dock.findAppointment(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Delivery appointment");
    return dock.one(tx, row);
  });
}

export async function getAppointment(context: AuthedContext, id: string) {
  return myAppointment(await supplierIdOf(context), id);
}

export async function bookDelivery(
  context: AuthedContext,
  body: z.output<typeof bookDockAppointmentBodySchema>,
): Promise<{ appointment: DockAppointmentDto; created: boolean }> {
  const supplierId = await supplierIdOf(context);
  const { appointment, created } = await dock.book(context, supplierId, body);
  return { appointment: await myAppointment(supplierId, appointment.id), created };
}

export async function cancelDelivery(context: AuthedContext, id: string, reason: string) {
  const supplierId = await supplierIdOf(context);
  await dock.cancel(context, id, reason, (row) => row.supplierId === supplierId);
  return myAppointment(supplierId, id);
}

// SUP-13 ------------------------------------------------------------------------------------------

export async function myProposals(
  context: AuthedContext,
  query: z.output<typeof productProposalListQuerySchema>,
): Promise<{ rows: ProductProposalDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => proposals.listIn(tx, { ...query, supplierId }, null));
}

async function myProposal(supplierId: string, id: string): Promise<ProductProposalDto> {
  return asSupplier(supplierId, async (tx) => {
    const row = await proposals.findProposal(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Product proposal");
    return proposals.one(tx, row, null);
  });
}

export async function getProposal(context: AuthedContext, id: string) {
  return myProposal(await supplierIdOf(context), id);
}

export async function proposeProduct(
  context: AuthedContext,
  body: z.output<typeof createProductProposalBodySchema>,
): Promise<{ proposal: ProductProposalDto; created: boolean }> {
  const supplierId = await supplierIdOf(context);
  const { id, created } = await proposals.propose(context, supplierId, body);
  return { proposal: await myProposal(supplierId, id), created };
}

export async function withdrawProposal(context: AuthedContext, id: string) {
  const supplierId = await supplierIdOf(context);
  await proposals.withdraw(context, supplierId, id);
  return myProposal(supplierId, id);
}

export async function proposalImage(context: AuthedContext, id: string, fileId: string) {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => proposals.findProposal(tx, id));
  if (!row || row.supplierId !== supplierId) throw notFound("Product proposal");
  return proposals.image(row, fileId);
}
