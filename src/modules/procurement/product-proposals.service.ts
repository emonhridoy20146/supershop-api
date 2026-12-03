/**
 * SUP-13 (D-152): a supplier proposes a new product from the portal — name, brand, barcode,
 * pack, shelf life, proposed cost and MRP, photos. Purchasing reviews it, creates (or chooses)
 * the catalog item through the normal product screens — where category, VAT, prices and labels
 * are set under catalog rules — and approves the proposal against that item: the supplier is
 * linked to it (with its own SKU) so it can be ordered. Or it is rejected with a reason; the
 * supplier may withdraw it while it waits.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type ProductProposalDto,
  type createProductProposalBodySchema,
  type decideProductProposalBodySchema,
  type productProposalListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { barcodes, productProposals, supplierProducts, variants } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, readAttached, requireFreeFileFor } from "../files/files.service";
import { notify } from "../notifications/notify";
import { supplierRefs, userRefs } from "../purchasing/common";

export const PROPOSAL_OWNER_TYPE = "product_proposal";
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

type Row = typeof productProposals.$inferSelect;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

export async function dtos(
  database: DbOrTx,
  rows: readonly Row[],
  usersFrom: DbOrTx | null = database,
): Promise<ProductProposalDto[]> {
  if (rows.length === 0) return [];
  const variantIds = rows.flatMap((row) => (row.variantId ? [row.variantId] : []));
  const [supplierMap, variantRows, users] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    variantIds.length
      ? database
          .select({ id: variants.id, sku: variants.sku, name: variants.name })
          .from(variants)
          .where(inArray(variants.id, variantIds))
      : [],
    usersFrom
      ? userRefs(
          usersFrom,
          rows.map((row) => row.decidedBy),
        )
      : () => null,
  ]);
  return rows.map((row) => {
    const supplier = supplierMap.get(row.supplierId);
    if (!supplier) throw notFound("Product proposal");
    const variant = row.variantId
      ? variantRows.find((candidate) => candidate.id === row.variantId)
      : undefined;
    return {
      id: row.id,
      number: row.number,
      supplier,
      name: row.name,
      brand: row.brand,
      barcode: row.barcode,
      supplierSku: row.supplierSku,
      packDescription: row.packDescription,
      shelfLifeDays: row.shelfLifeDays,
      proposedCostPaisa: row.proposedCostPaisa,
      proposedMrpPaisa: row.proposedMrpPaisa,
      categoryHint: row.categoryHint,
      description: row.description,
      imageFileIds: row.imageFileIds,
      status: row.status,
      variant: variant ?? null,
      decisionNote: row.decisionNote,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: users(row.decidedBy),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function findProposal(database: DbOrTx, id: string): Promise<Row | undefined> {
  const [row] = await database.select().from(productProposals).where(eq(productProposals.id, id));
  return row;
}

export async function one(
  database: DbOrTx,
  row: Row,
  usersFrom: DbOrTx | null = database,
): Promise<ProductProposalDto> {
  const [dto] = await dtos(database, [row], usersFrom);
  if (!dto) throw notFound("Product proposal");
  return dto;
}

export async function listIn(
  database: DbOrTx,
  query: z.output<typeof productProposalListQuerySchema>,
  usersFrom: DbOrTx | null = database,
): Promise<{ rows: ProductProposalDto[]; total: number }> {
  const where = and(
    query.supplierId ? eq(productProposals.supplierId, query.supplierId) : undefined,
    query.status ? eq(productProposals.status, query.status) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(productProposals)
      .where(where)
      .orderBy(by(productProposals.createdAt))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(productProposals)
      .where(where),
  ]);
  return { rows: await dtos(database, rows, usersFrom), total: count?.total ?? 0 };
}

export function list(query: z.output<typeof productProposalListQuerySchema>) {
  return listIn(db, query);
}

export async function get(id: string): Promise<ProductProposalDto> {
  const row = await findProposal(db, id);
  if (!row) throw notFound("Product proposal");
  return one(db, row);
}

/** The supplier proposes a product (idempotent on `id`). */
export async function propose(
  context: AuthedContext,
  supplierId: string,
  body: z.output<typeof createProductProposalBodySchema>,
): Promise<{ id: string; created: boolean }> {
  const existing = await findProposal(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different proposal has this id");
    }
    return { id: existing.id, created: false };
  }
  if (body.barcode) {
    const [known] = await db
      .select({ id: barcodes.id })
      .from(barcodes)
      .where(and(eq(barcodes.code, body.barcode), eq(barcodes.isActive, true)))
      .limit(1);
    if (known) throw invalid("barcode", "We already sell an item with this barcode");
  }
  const imageIds = [...new Set(body.imageFileIds)];
  await db.transaction(async (tx) => {
    for (const [index, fileId] of imageIds.entries()) {
      const file = await requireFreeFileFor(
        fileId,
        "supplier_document",
        `imageFileIds.${index}`,
        { type: PROPOSAL_OWNER_TYPE, id: body.id },
        tx,
      );
      if (!IMAGE_TYPES.has(file.mime)) {
        throw invalid(`imageFileIds.${index}`, "Photos must be JPEG, PNG or WebP");
      }
    }
    if (body.barcode) {
      const [open] = await tx
        .select({ id: productProposals.id })
        .from(productProposals)
        .where(
          and(
            eq(productProposals.supplierId, supplierId),
            eq(productProposals.barcode, body.barcode),
            eq(productProposals.status, "submitted"),
          ),
        );
      if (open) throw invalid("barcode", "You already proposed this barcode; it is waiting");
    }
    const [{ next } = { next: "0" }] = (
      await tx.execute<{ next: string }>(
        sql`select nextval('product_proposal_number_seq')::text as next`,
      )
    ).rows;
    await tx.insert(productProposals).values({
      id: body.id,
      number: `PP-${next.padStart(6, "0")}`,
      supplierId,
      name: body.name,
      brand: body.brand,
      barcode: body.barcode,
      supplierSku: body.supplierSku,
      packDescription: body.packDescription,
      shelfLifeDays: body.shelfLifeDays,
      proposedCostPaisa: body.proposedCostPaisa,
      proposedMrpPaisa: body.proposedMrpPaisa,
      categoryHint: body.categoryHint,
      description: body.description,
      imageFileIds: imageIds,
      createdBy: context.actor.id,
    });
    for (const fileId of imageIds) {
      await attachToOwner(tx, fileId, PROPOSAL_OWNER_TYPE, body.id);
    }
    await notify(tx, {
      audience: { roleKey: "purchaser" },
      branchId: null,
      type: "product_proposal.submitted",
      title: `New product proposed: ${body.name}`,
      body: body.packDescription,
      link: `/purchasing/product-proposals/${body.id}`,
      data: { proposalId: body.id },
    });
    await audit.record(tx, context, {
      action: "product_proposal.submitted",
      entityType: "product_proposal",
      entityId: body.id,
      branchId: null,
      after: { ...body, supplierId },
    });
  });
  return { id: body.id, created: true };
}

async function lock(tx: Tx, id: string): Promise<Row | undefined> {
  const [row] = await tx
    .select()
    .from(productProposals)
    .where(eq(productProposals.id, id))
    .for("update");
  return row;
}

function assertWaiting(row: Row): void {
  if (row.status !== "submitted") {
    throw ruleError(
      BUSINESS_RULES.PRODUCT_PROPOSAL_STATE,
      "Only a waiting proposal can be decided or withdrawn",
      { status: row.status },
    );
  }
}

export async function withdraw(
  context: AuthedContext,
  supplierId: string,
  id: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Product proposal");
    assertWaiting(row);
    await tx
      .update(productProposals)
      .set({ status: "withdrawn", updatedAt: new Date() })
      .where(eq(productProposals.id, id));
    await audit.record(tx, context, {
      action: "product_proposal.withdrawn",
      entityType: "product_proposal",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "withdrawn" },
    });
  });
}

/** Approves against the catalog item staff made for it (the supplier is linked), or rejects. */
export async function decide(
  context: AuthedContext,
  id: string,
  body: z.output<typeof decideProductProposalBodySchema>,
): Promise<ProductProposalDto> {
  if (body.variantId) {
    const [variant] = await db
      .select({ id: variants.id })
      .from(variants)
      .where(eq(variants.id, body.variantId));
    if (!variant) throw invalid("variantId", "Choose a catalog item");
  }
  await db.transaction(async (tx) => {
    const row = await lock(tx, id);
    if (!row) throw notFound("Product proposal");
    assertWaiting(row);
    const approve = body.decision === "approve" && body.variantId !== null;
    if (approve && body.variantId) {
      const now = new Date();
      await tx
        .insert(supplierProducts)
        .values({
          id: newId(),
          supplierId: row.supplierId,
          variantId: body.variantId,
          supplierSku: row.supplierSku,
          createdAt: now,
          updatedAt: now,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        })
        .onConflictDoNothing();
    }
    await tx
      .update(productProposals)
      .set({
        status: approve ? "approved" : "rejected",
        variantId: approve ? body.variantId : null,
        decisionNote: body.note,
        decidedAt: new Date(),
        decidedBy: context.actor.id,
        updatedAt: new Date(),
      })
      .where(eq(productProposals.id, id));
    await audit.record(tx, context, {
      action: approve ? "product_proposal.approved" : "product_proposal.rejected",
      entityType: "product_proposal",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: {
        status: approve ? "approved" : "rejected",
        variantId: body.variantId,
        note: body.note,
      },
    });
  });
  return get(id);
}

/** A photo of a proposal. */
export function image(row: Row, fileId: string) {
  if (!row.imageFileIds.includes(fileId)) throw notFound("Photo");
  return readAttached(fileId, { type: PROPOSAL_OWNER_TYPE, id: row.id });
}

export async function staffImage(id: string, fileId: string) {
  const row = await findProposal(db, id);
  if (!row) throw notFound("Product proposal");
  return image(row, fileId);
}
