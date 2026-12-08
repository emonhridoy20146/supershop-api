/**
 * AUTH-16 part 2 (D-189): VAT-rate changes with joint approval. A request records the product's
 * rate and exemption before and after; a VAT officer (`vat_rate.approve_vat`) and a finance head
 * (`vat_rate.approve_finance`) each approve it — two different people, neither the maker — and
 * the second approval changes the product in the same transaction, with its audit rows.
 */
import {
  BUSINESS_RULES,
  businessDateEnd,
  businessDateStart,
  CONFLICT_REASONS,
  formatPercentBp,
  VAT_APPROVAL_SLOT_LABELS,
  VAT_APPROVAL_SLOTS,
  type CreateVatRateChangeBody,
  type Permission,
  type VatApprovalSlot,
  type VatRateChangeDto,
  type VatRateChangeStatus,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as productsRepository from "../catalog/products.repository";
import { notify } from "../notifications/notify";
import * as changesRepository from "./vat-rate-changes.repository";
import type { VatRateChangeRow, VatRateChangeView } from "./vat-rate-changes.repository";

interface ListQuery {
  readonly page: number;
  readonly pageSize: number;
  readonly productId?: string | undefined;
  readonly status?: VatRateChangeStatus | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** The permission each approval needs. */
const SLOT_PERMISSION: Record<VatApprovalSlot, Permission> = {
  vat: "vat_rate.approve_vat",
  finance: "vat_rate.approve_finance",
};

/** The role told that a request waits for its approval. */
const SLOT_ROLE: Record<VatApprovalSlot, string> = {
  vat: "vat_officer",
  finance: "accountant",
};

function person(names: ReadonlyMap<string, string>, id: string | null) {
  return id ? { id, name: names.get(id) ?? "Unknown user" } : null;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function toDto(view: VatRateChangeView): VatRateChangeDto {
  const { change, names } = view;
  return {
    id: change.id,
    product: { id: change.productId, name: view.productName },
    oldVatRateBp: change.oldVatRateBp,
    oldVatExempt: change.oldVatExempt,
    newVatRateBp: change.newVatRateBp,
    newVatExempt: change.newVatExempt,
    reason: change.reason,
    status: change.status,
    createdBy: person(names, change.createdBy),
    createdAt: change.createdAt.toISOString(),
    vatApprovedBy: person(names, change.vatApprovedBy),
    vatApprovedAt: iso(change.vatApprovedAt),
    financeApprovedBy: person(names, change.financeApprovedBy),
    financeApprovedAt: iso(change.financeApprovedAt),
    rejectedBy: person(names, change.rejectedBy),
    rejectedAt: iso(change.rejectedAt),
    rejectReason: change.rejectReason,
    cancelledBy: person(names, change.cancelledBy),
    cancelledAt: iso(change.cancelledAt),
    appliedAt: iso(change.appliedAt),
  };
}

function rateText(rateBp: number, exempt: boolean): string {
  return exempt ? "exempt" : formatPercentBp(rateBp);
}

export async function get(_context: AuthedContext, id: string): Promise<VatRateChangeDto> {
  const view = await changesRepository.findView(db, id);
  if (!view) throw notFound("VAT-rate change");
  return toDto(view);
}

export async function list(
  _context: AuthedContext,
  parsed: ListQuery,
): Promise<{ rows: VatRateChangeDto[]; total: number }> {
  const result = await changesRepository.listChanges(
    db,
    {
      productId: parsed.productId,
      status: parsed.status,
      from: parsed.from ? businessDateStart(parsed.from) : undefined,
      before: parsed.to ? businessDateEnd(parsed.to) : undefined,
    },
    { page: parsed.page, pageSize: parsed.pageSize },
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

function sameRequest(row: VatRateChangeRow, body: CreateVatRateChangeBody): boolean {
  return (
    row.productId === body.productId &&
    row.newVatRateBp === body.vatRateBp &&
    row.newVatExempt === body.vatExempt
  );
}

/** Asks for a VAT-rate change; repeating the same request (same id) is harmless. */
export async function request(
  context: AuthedContext,
  body: CreateVatRateChangeBody,
): Promise<{ change: VatRateChangeDto; created: boolean }> {
  const created = await db.transaction(async (tx) => {
    const product = await productsRepository.lockProduct(tx, body.productId);
    if (!product) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "productId", message: "This product does not exist" },
      ]);
    }
    const existing = await changesRepository.findChange(tx, body.id);
    if (existing) {
      if (!sameRequest(existing, body)) {
        throw conflictError(
          CONFLICT_REASONS.ID_MISMATCH,
          "A different VAT-rate change already has this id",
        );
      }
      return false;
    }
    if (product.vatRateBp === body.vatRateBp && product.vatExempt === body.vatExempt) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "vatRateBp", message: "This is already the product's VAT rate" },
      ]);
    }
    const open = await changesRepository.pendingFor(tx, product.id);
    if (open) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        "This product already has a VAT-rate change waiting for approval",
        { field: "productId", pendingId: open.id },
      );
    }
    const now = new Date();
    await changesRepository.insertChange(tx, {
      id: body.id,
      productId: product.id,
      oldVatRateBp: product.vatRateBp,
      oldVatExempt: product.vatExempt,
      newVatRateBp: body.vatRateBp,
      newVatExempt: body.vatExempt,
      reason: body.reason,
      createdBy: context.actor.id,
      createdAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "vat_rate.change_requested",
      entityType: "vat_rate_change",
      entityId: body.id,
      branchId: null,
      before: { vatRateBp: product.vatRateBp, vatExempt: product.vatExempt },
      after: { productId: product.id, vatRateBp: body.vatRateBp, vatExempt: body.vatExempt },
      reason: body.reason,
    });
    const change = `${rateText(product.vatRateBp, product.vatExempt)} → ${rateText(body.vatRateBp, body.vatExempt)}`;
    await VAT_APPROVAL_SLOTS.reduce(async (previous, slot) => {
      await previous;
      await notify(tx, {
        audience: { roleKey: SLOT_ROLE[slot] },
        branchId: null,
        type: "vat_rate.change_requested",
        title: `VAT-rate change for ${product.name} needs your approval`,
        body: `${change}, approval as ${VAT_APPROVAL_SLOT_LABELS[slot]}`,
        link: `/vat/rate-changes/${body.id}`,
        data: { vatRateChangeId: body.id, as: slot },
        key: `vat_rate.change_requested:${body.id}:${slot}`,
      });
    }, Promise.resolve());
    return true;
  });
  return { change: await get(context, body.id), created };
}

async function lockPending(tx: Tx, id: string): Promise<VatRateChangeRow> {
  const current = await changesRepository.lockChange(tx, id);
  if (!current) throw notFound("VAT-rate change");
  if (current.status !== "pending") {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "Only a VAT-rate change that waits for approval can be approved, rejected or withdrawn",
      { status: current.status },
    );
  }
  return current;
}

function assertNotMaker(context: AuthedContext, change: VatRateChangeRow, verb: string): void {
  if (change.createdBy === context.actor.id) {
    throw ruleError(
      BUSINESS_RULES.MAKER_CHECKER,
      `The person who asked for a VAT-rate change cannot ${verb} it`,
      { createdBy: change.createdBy },
    );
  }
}

/** Applies a change both people approved: the product, then the request, with audit rows. */
async function apply(
  tx: Tx,
  context: AuthedContext,
  change: VatRateChangeRow,
  now: Date,
): Promise<void> {
  const product = await productsRepository.lockProduct(tx, change.productId);
  if (!product) throw notFound("Product");
  await productsRepository.updateProduct(tx, product.id, {
    vatRateBp: change.newVatRateBp,
    vatExempt: change.newVatExempt,
    updatedAt: now,
    updatedBy: context.actor.id,
  });
  await changesRepository.updateChange(tx, change.id, {
    status: "applied",
    appliedAt: now,
    updatedAt: now,
  });
  await audit.record(tx, context, {
    action: "product.vat_changed",
    entityType: "product",
    entityId: product.id,
    branchId: null,
    before: { vatRateBp: product.vatRateBp, vatExempt: product.vatExempt },
    after: {
      vatRateBp: change.newVatRateBp,
      vatExempt: change.newVatExempt,
      vatRateChangeId: change.id,
      requestedBy: change.createdBy,
      vatApprovedBy: change.vatApprovedBy,
      financeApprovedBy: change.financeApprovedBy,
    },
    reason: change.reason,
  });
  await notify(tx, {
    audience: { userId: change.createdBy },
    branchId: null,
    type: "vat_rate.change_applied",
    title: `VAT rate of ${product.name} changed`,
    body: `${rateText(product.vatRateBp, product.vatExempt)} → ${rateText(change.newVatRateBp, change.newVatExempt)}`,
    link: `/vat/rate-changes/${change.id}`,
    data: { vatRateChangeId: change.id },
    key: `vat_rate.change_applied:${change.id}`,
  });
}

/**
 * One of the two approvals. The person names which one they give (`as`), must hold its
 * permission, must not be the maker and must not have given the other one.
 */
export async function approve(
  context: AuthedContext,
  id: string,
  as: VatApprovalSlot,
): Promise<VatRateChangeDto> {
  if (!context.actor.permissions.has(SLOT_PERMISSION[as])) {
    throw forbidden(`Only a ${VAT_APPROVAL_SLOT_LABELS[as]} may give this approval`, {
      required: [SLOT_PERMISSION[as]],
    });
  }
  await db.transaction(async (tx) => {
    const current = await lockPending(tx, id);
    assertNotMaker(context, current, "approve");
    const mine = as === "vat" ? current.vatApprovedBy : current.financeApprovedBy;
    const other = as === "vat" ? current.financeApprovedBy : current.vatApprovedBy;
    if (mine) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        `This change already has its ${VAT_APPROVAL_SLOT_LABELS[as]} approval`,
        { as },
      );
    }
    if (other === context.actor.id) {
      throw ruleError(
        BUSINESS_RULES.JOINT_APPROVAL,
        "You already approved this change; the other approval must come from someone else",
        { as },
      );
    }
    const now = new Date();
    const updated = await changesRepository.updateChange(
      tx,
      id,
      as === "vat"
        ? { vatApprovedBy: context.actor.id, vatApprovedAt: now, updatedAt: now }
        : { financeApprovedBy: context.actor.id, financeApprovedAt: now, updatedAt: now },
    );
    await audit.record(tx, context, {
      action: "vat_rate.change_approved",
      entityType: "vat_rate_change",
      entityId: id,
      branchId: null,
      before: { status: current.status },
      after: { as, productId: current.productId, complete: other !== null },
    });
    if (updated.vatApprovedBy && updated.financeApprovedBy) await apply(tx, context, updated, now);
  });
  return get(context, id);
}

/** Either approver may turn a request down, with a reason. */
export async function reject(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<VatRateChangeDto> {
  await db.transaction(async (tx) => {
    const current = await lockPending(tx, id);
    assertNotMaker(context, current, "reject");
    const now = new Date();
    await changesRepository.updateChange(tx, id, {
      status: "rejected",
      rejectedBy: context.actor.id,
      rejectedAt: now,
      rejectReason: reason,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "vat_rate.change_rejected",
      entityType: "vat_rate_change",
      entityId: id,
      branchId: null,
      before: { status: current.status },
      after: { status: "rejected", productId: current.productId },
      reason,
    });
    await notify(tx, {
      audience: { userId: current.createdBy },
      branchId: null,
      type: "vat_rate.change_rejected",
      title: "Your VAT-rate change was rejected",
      body: reason,
      link: `/vat/rate-changes/${id}`,
      data: { vatRateChangeId: id },
      key: `vat_rate.change_rejected:${id}`,
    });
  });
  return get(context, id);
}

/** Withdraws a request that still waits (the maker, or anyone who may edit products). */
export async function cancel(context: AuthedContext, id: string): Promise<VatRateChangeDto> {
  await db.transaction(async (tx) => {
    const current = await lockPending(tx, id);
    const now = new Date();
    await changesRepository.updateChange(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "vat_rate.change_cancelled",
      entityType: "vat_rate_change",
      entityId: id,
      branchId: null,
      before: { status: current.status },
      after: { status: "cancelled", productId: current.productId },
    });
  });
  return get(context, id);
}
