/**
 * Returns and voids (task 3.10; POS-09, POS-10, docs/07 §8.6, §9, D-060). A return always refers
 * to lines of the original sale; refunds follow the shared maths (`refundForReturn`,
 * `planRefund`): redeemed points first, a credit sale's balance next, then the original methods
 * (cash as cash, store credit and gift cards as store credit, MFS/card/bank as cash or store
 * credit). A void cancels a whole paid sale on its own business date with a manager's approval.
 * Every change — stock, drawer, credit, points, store credit, promotion usage — is written in
 * the same transaction with the audit row.
 */
import {
  addPaisa,
  allocate,
  subtractPaisa,
  BUSINESS_RULES,
  rewardDeduction,
  vatFromInclusive,
  type RefundChannelValue,
  businessDateOf,
  CONFLICT_REASONS,
  lineAmount,
  maskName,
  milliQty,
  paisa,
  planRefund,
  pointsToReverse,
  proRata,
  refundForReturn,
  returnWindowStatus,
  voidRule,
  type createSaleReturnBodySchema,
  type saleReturnListQuerySchema,
  type PaymentMethod,
  type SaleDto,
  type SaleReturnDto,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { returnLines } from "../accounting/document-postings";
import * as fiscal from "../fiscal/fiscal.service";
import * as pharmacy from "../pharmacy/pharmacy.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as serials from "../warehouse/serials.service";
import * as creditLedger from "../credit/credit-ledger.service";
import * as creditLedgerRepository from "../credit/credit-ledger.repository";
import * as pointsService from "../customers/points.service";
import * as storeCreditService from "../customers/store-credit.service";
import * as giftCardsService from "../stored-value/gift-cards.service";
import * as onlinePayments from "../online-payments/intents.service";
import * as locationsRepository from "../inventory/locations.repository";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import { canSeeDetails } from "../customers/customers.service";
import * as stockLedger from "../inventory/stock-ledger.service";
import { getSetting } from "../org/settings.service";
import { documentNow } from "../../lib/document-time";
import { issueNumber } from "../org/number-series.service";
import * as overridesService from "../overrides/overrides.service";
import { expectedCashOf, lockIfOpen, lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as returnsRepository from "./returns.repository";
import * as rounding from "../pos/rounding.service";
import * as changeCredit from "./change-credit";
import * as salesRepository from "./sales.repository";
import { get as getSale } from "./sales.service";

type ReturnBody = z.output<typeof createSaleReturnBodySchema>;

async function loyaltyRule(tx: Tx) {
  if (!(await getSetting("loyalty.enabled", undefined, tx))) return null;
  return {
    earnUnitPaisa: await getSetting("loyalty.earnUnitPaisa", undefined, tx),
    pointsPerUnit: await getSetting("loyalty.pointsPerUnit", undefined, tx),
    redeemValuePaisa: await getSetting("loyalty.redeemValuePaisa", undefined, tx),
    minRedeemPoints: await getSetting("loyalty.minRedeemPoints", undefined, tx),
  };
}

/** Per SKU of a sale line: what left stock (a bundle: its components), batch, place and cost. */
function stockOf(
  item: { readonly variantId: string; readonly qtyMilli: number },
  moved: Awaited<ReturnType<typeof returnsRepository.soldMovements>>,
) {
  const own = moved.filter((m) => m.variantId === item.variantId);
  const rows = own.length > 0 ? own : moved;
  const byVariant = new Map<
    string,
    { qtyMilli: number; batchId: string | null; locationId: string; unitCostPaisa: number }
  >();
  for (const row of rows) {
    const seen = byVariant.get(row.variantId);
    byVariant.set(row.variantId, {
      qtyMilli: (seen?.qtyMilli ?? 0) - row.qtyMilli,
      batchId: seen?.batchId ?? row.batchId,
      locationId: seen?.locationId ?? row.locationId,
      unitCostPaisa: row.unitCostPaisa,
    });
  }
  return { isBundle: own.length === 0, parts: byVariant };
}

// ---------------------------------------------------------------------------------------------
// Returns

async function returnDto(id: string, context: AuthedContext): Promise<SaleReturnDto> {
  const row = await returnsRepository.findReturn(db, id);
  if (!row) throw notFound("Return");
  // Out-of-scope returns read as missing; the customer is masked at the counter (AUTH-14).
  if (!inScope(context, row.ret.branchId)) throw notFound("Return");
  const customerName = !canSeeDetails(context)
    ? maskName(row.customerName ?? "")
    : (row.customerName ?? "");
  const { ret } = row;
  const items = await returnsRepository.returnItems(db, id);
  const refunds = await returnsRepository.returnRefunds(db, id);
  const givenBack = await returnsRepository.returnPromotionsOf(db, id);
  return {
    id: ret.id,
    number: ret.number,
    sale: { id: ret.originalSaleId, invoiceNo: row.invoiceNo },
    fiscal: (await fiscal.stampsOf(db, "return", [ret.id])).get(ret.id) ?? null,
    branch: { id: ret.branchId, code: row.branchCode, name: row.branchName },
    customer: ret.customerId ? { id: ret.customerId, name: customerName } : null,
    businessDate: ret.businessDate,
    returnedAt: ret.returnedAt.toISOString(),
    lines: items.map(({ item, lineNo, sku, name }) => ({
      saleItemId: item.saleItemId,
      lineNo,
      variant: { id: item.variantId, sku, name },
      qtyMilli: item.qtyMilli,
      amountPaisa: item.amountPaisa,
      vatPaisa: item.vatPaisa,
      restock: item.restock,
    })),
    amountPaisa: ret.amountPaisa,
    vatPaisa: ret.vatPaisa,
    creditReducedPaisa: ret.creditReducedPaisa,
    refundPaisa: ret.refundPaisa,
    cashRoundingPaisa: ret.cashRoundingPaisa,
    refunds: refunds.map((refund) => ({
      againstMethod: refund.method,
      to: refund.refundTo,
      amountPaisa: refund.amountPaisa,
    })),
    pointsReversed: ret.pointsReversed,
    pointsRestored: ret.pointsRestored,
    rewardDeductionPaisa: ret.rewardDeductionPaisa,
    fundedPaisa: ret.fundedPaisa,
    promotions: givenBack.map((row) => ({
      promotionId: row.promotionId,
      name: row.name,
      fundedPaisa: row.fundedPaisa,
      funder: row.funder?.id ? row.funder : null,
    })),
    reason: ret.reason,
    createdBy: ret.createdBy ? { id: ret.createdBy, name: row.userName ?? "" } : null,
  };
}

function inScope(context: AuthedContext, branchId: string): boolean {
  return context.actor.branchIds === "all" || context.actor.branchIds.has(branchId);
}

export async function getReturn(context: AuthedContext, id: string): Promise<SaleReturnDto> {
  return returnDto(id, context);
}

/** Sale returns in the caller's branches (task 3.16), newest first by default. */
export async function list(
  context: AuthedContext,
  query: z.output<typeof saleReturnListQuerySchema>,
): Promise<{ rows: SaleReturnDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const result = await returnsRepository.listReturns(
    db,
    { ...query, branchIds: scope === "all" ? "all" : [...scope] },
    query,
  );
  const rows: SaleReturnDto[] = [];
  for (const row of result.rows) rows.push(await returnDto(row.id, context));
  return { rows, total: result.total };
}

export async function createReturn(
  context: AuthedContext,
  saleId: string,
  body: ReturnBody,
): Promise<{ saleReturn: SaleReturnDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await returnsRepository.findReturn(db, body.id);
  if (existing) {
    if (existing.ret.originalSaleId !== saleId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different return has this id");
    }
    return { saleReturn: await returnDto(body.id, context), created: false };
  }
  const anchor = await salesRepository.findAnchor(db, saleId);
  if (!anchor) throw notFound("Sale");
  await db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    await writeReturn(tx, context, {
      branchId,
      saleId,
      soldAt: anchor.soldAt,
      body,
      counter: { terminalId: shift.terminalId, shift },
      codDuePaisa: 0,
    });
  });
  return { saleReturn: await returnDto(body.id, context), created: true };
}

/** Where a return is made: a cashier's open shift, or the online-orders counter (no shift). */
export interface ReturnCounter {
  readonly terminalId: string;
  readonly shift: Awaited<ReturnType<typeof lockOpenShiftOf>> | null;
}

/** Payment methods refunded by the branch's electronic refund setting (D-159). */
const ELECTRONIC_METHODS: ReadonlySet<PaymentMethod> = new Set([
  "bkash",
  "nagad",
  "rocket",
  "bangla_qr",
  "card",
  "bank_points",
  "bank",
]);

/**
 * Writes a return inside the caller's transaction: refund plan, points, credit, store credit,
 * cash (only with a shift), cash on delivery still due (D-122), stock back, the return, its
 * journal entry and its audit row.
 */
/**
 * PRC-19 (D-191, D-192): each promotion's funded share given back with a return, in proportion
 * to what comes back; the last return of a sale gives back whatever is left, so the shares add
 * up exactly.
 */
async function fundedBack(
  tx: Tx,
  input: {
    saleId: string;
    soldAt: Date;
    saleTotalPaisa: number;
    returnedBeforePaisa: number;
    amountPaisa: number;
  },
): Promise<{ promotionId: string; fundedPaisa: number }[]> {
  const funded = await returnsRepository.fundedOfSale(tx, input.saleId, input.soldAt);
  const returnedAfter = addPaisa(paisa(input.returnedBeforePaisa), paisa(input.amountPaisa));
  const last = returnedAfter >= input.saleTotalPaisa;
  const kept = Math.max(0, subtractPaisa(paisa(input.saleTotalPaisa), paisa(input.amountPaisa)));
  return funded
    .map((row) => {
      const left = subtractPaisa(paisa(row.fundedPaisa), paisa(row.givenBackPaisa));
      const [share = paisa(0)] = allocate(paisa(row.fundedPaisa), [input.amountPaisa, kept]);
      return { promotionId: row.promotionId, fundedPaisa: last ? left : Math.min(share, left) };
    })
    .filter((row) => row.fundedPaisa > 0);
}

export async function writeReturn(
  tx: Tx,
  context: AuthedContext,
  input: {
    readonly branchId: string;
    readonly saleId: string;
    readonly soldAt: Date;
    readonly body: ReturnBody;
    readonly counter: ReturnCounter;
    /** Cash on delivery of the sale not yet collected (online orders). */
    readonly codDuePaisa: number;
    /**
     * ONL-24 (D-207): an approved order problem report — staff approval stands for the return
     * window and refund-channel approvals; `allToStoreCredit` sends the money to the wallet.
     */
    readonly problem?: { readonly allToStoreCredit: boolean };
  },
): Promise<void> {
  const { branchId, saleId, body } = input;
  const anchor = { soldAt: input.soldAt };
  const shift = input.counter.shift;
  const sale = await returnsRepository.lockSale(tx, saleId, anchor.soldAt);
  if (!sale) throw notFound("Sale");
  if (sale.status === "voided") {
    throw ruleError(BUSINESS_RULES.SALE_VOIDED, "This sale was voided; nothing can be returned");
  }
  // A return pushed by a desktop counter is dated when it happened (D-252).
  const now = documentNow();
  const today = businessDateOf(now);
  const window = returnWindowStatus({
    saleBusinessDate: sale.businessDate,
    today,
    windowDays: await getSetting("sales.returnWindowDays", branchId, tx),
  });
  if (window.needsApproval && !input.problem) {
    if (!body.approvalId) {
      throw ruleError(BUSINESS_RULES.RETURN_WINDOW, "This sale is past the return window", {
        daysSinceSale: window.daysSinceSale,
      });
    }
    await overridesService.consume(tx, {
      id: body.approvalId,
      types: ["return_window", "return"],
      branchId,
      refType: "sale_return",
      refId: body.id,
      at: now,
    });
  }

  const items = await returnsRepository.lockItems(tx, saleId, anchor.soldAt);
  const byId = new Map(items.map((item) => [item.id, item]));
  const moved = await returnsRepository.soldMovements(tx, saleId);
  const lines = body.lines.map((line, index) => {
    const item = byId.get(line.saleItemId);
    if (!item) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: `lines.${index}.saleItemId`, message: "This line is not on the sale" },
      ]);
    }
    if (line.qtyMilli > item.qtyMilli - item.returnedMilli) {
      throw ruleError(
        BUSINESS_RULES.RETURN_QTY_EXCEEDED,
        `More of ${item.skuSnapshot} than is left to return`,
        {
          saleItemId: item.id,
          returnableMilli: item.qtyMilli - item.returnedMilli,
        },
      );
    }
    const refund = refundForReturn({
      line: {
        qtyMilli: item.qtyMilli,
        netPaisa: item.netPaisa,
        vatPaisa: item.vatPaisa,
        pointsEligiblePaisa: item.pointsEligiblePaisa,
      },
      returnedBeforeMilli: item.returnedMilli,
      returnQtyMilli: line.qtyMilli,
    });
    return { line, item, refund, stock: stockOf(item, moved) };
  });
  const linesAmount = addPaisa(...lines.map((l) => paisa(l.refund.amountPaisa)));
  const linesVat = addPaisa(...lines.map((l) => paisa(l.refund.vatPaisa)));
  // D-159 (Q-PR7): kept buy-X-get-Y free items no longer earned are taken off the refund.
  const deals = await returnsRepository.rewardDeals(tx, saleId);
  const deducted = await returnsRepository.previousRewardDeductions(tx, saleId);
  const returning = new Map(lines.map((l) => [l.item.id, l.line.qtyMilli]));
  const rewardDeductions: { promotionId: string; amountPaisa: number }[] = [];
  let deductionPaisa = 0;
  let deductionVatPaisa = 0;
  for (const deal of deals) {
    const dealItems = items.filter((item) => item.promotionId === deal.promotionId);
    const rewards = dealItems.filter((item) => item.isReward);
    if (rewards.length === 0 || !dealItems.some((item) => returning.has(item.id))) continue;
    const qualifying = dealItems.filter((item) => !item.isReward);
    const kept = (list: typeof items) =>
      list.reduce(
        (sum, item) => sum + item.qtyMilli - item.returnedMilli - (returning.get(item.id) ?? 0),
        0,
      );
    const sold = (list: typeof items) => list.reduce((sum, item) => sum + item.qtyMilli, 0);
    let amountPaisa = rewardDeduction({
      buyQtyMilli: deal.buyQtyMilli,
      getQtyMilli: deal.getQtyMilli,
      qualifyingSoldMilli: sold(qualifying),
      qualifyingKeptMilli: kept(qualifying),
      rewardSoldMilli: sold(rewards),
      rewardKeptMilli: kept(rewards),
      rewardDiscountPaisa: rewards.reduce((sum, item) => sum + item.discountPaisa, 0),
      alreadyDeductedPaisa: deducted.get(deal.promotionId) ?? 0,
    });
    // Never more than this return refunds; what is left is taken by a later return.
    if (amountPaisa > 0) amountPaisa = Math.min(amountPaisa, linesAmount - deductionPaisa);
    if (amountPaisa === 0) continue;
    const [first] = rewards;
    const rate = first && !first.vatExempt ? first.vatRateBp : 0;
    const vatPart = vatFromInclusive(paisa(Math.abs(amountPaisa)), rate);
    deductionPaisa += amountPaisa;
    deductionVatPaisa += amountPaisa > 0 ? vatPart : -vatPart;
    rewardDeductions.push({ promotionId: deal.promotionId, amountPaisa });
  }
  const amount = paisa(linesAmount - deductionPaisa);
  const vat = paisa(Math.max(linesVat - deductionVatPaisa, 0));
  if (amount <= 0 && linesAmount > 0) {
    throw new AppError(
      "VALIDATION_FAILED",
      "The free item kept is worth what these items would refund; return the free item too",
      [{ path: "lines", message: "Nothing would be refunded while the free item is kept" }],
    );
  }
  if (amount <= 0) {
    throw new AppError("VALIDATION_FAILED", "Nothing of value is being returned");
  }

  const previous = await returnsRepository.previousReturns(tx, saleId);
  const payments = await salesRepository.paymentsOf(tx, saleId, anchor.soldAt);
  const byMethod: Partial<Record<PaymentMethod, number>> = {};
  for (const row of previous.byMethod) byMethod[row.method] = Number(row.amount);
  byMethod.credit = (byMethod.credit ?? 0) + Number(previous.totals?.credit ?? 0);
  const account =
    sale.customerId && sale.creditPaisa > 0
      ? await creditLedgerRepository.findAccount(tx, sale.customerId)
      : undefined;
  const electronicRefund = await getSetting("sales.electronicRefundMethod", branchId, tx);
  const defaultChannel: RefundChannelValue =
    electronicRefund === "original_method_manual" ? "original_method" : electronicRefund;
  const refundChannel = body.nonCashRefundTo ?? defaultChannel;
  const plan = planRefund({
    refundPaisa: amount,
    sale: {
      netPaisa: addPaisa(...items.map((item) => paisa(item.netPaisa))),
      payments: payments.map((p) => ({ method: p.method, amountPaisa: p.amountPaisa })),
      changePaisa: sale.changePaisa,
      pointsRedeemed: sale.pointsRedeemed,
      pointsRedeemedValuePaisa: sale.pointsRedeemedValuePaisa,
    },
    previous: {
      refundedPaisa: Number(previous.totals?.amount ?? 0),
      pointsRestored: previous.totals?.restored ?? 0,
      byMethod,
    },
    creditBalancePaisa: account ? account.balancePaisa : null,
    codDuePaisa: input.codDuePaisa,
    nonCashRefundTo: refundChannel,
    allToStoreCredit: input.problem?.allToStoreCredit ?? false,
    cashRoundingStepPaisa: await getSetting("sales.cashRoundingStepPaisa", branchId, tx),
  });
  // D-159 (Q-PR6): MFS, card and bank money goes back the branch's way unless a manager approves
  // another (the same approval may also cover the return window).
  if (
    !input.problem &&
    refundChannel !== defaultChannel &&
    plan.refunds.some((refund) => ELECTRONIC_METHODS.has(refund.againstMethod))
  ) {
    if (!body.approvalId) {
      throw ruleError(
        BUSINESS_RULES.APPROVAL_REQUIRED,
        "A manager must approve refunding this payment another way than the branch's setting",
        { defaultChannel, chosen: refundChannel },
      );
    }
    await overridesService.consume(tx, {
      id: body.approvalId,
      types: ["return"],
      branchId,
      refType: "sale_return",
      refId: body.id,
      at: now,
    });
  }

  // Points earned on what comes back are taken back (only what the customer still has).
  let pointsReversed = 0;
  if (sale.customerId && sale.pointsEarned > 0) {
    const eligible = addPaisa(...items.map((item) => paisa(item.pointsEligiblePaisa)));
    const returnedEligible = addPaisa(
      ...items.map((item) =>
        paisa(
          item.returnedMilli === 0
            ? 0
            : proRata(item.pointsEligiblePaisa, item.returnedMilli, item.qtyMilli),
        ),
      ),
      ...lines.map((l) => paisa(l.refund.pointsEligiblePaisa)),
    );
    const rule = await loyaltyRule(tx);
    const due = rule
      ? pointsToReverse({
          earnedPoints: sale.pointsEarned,
          eligiblePaisa: eligible,
          returnedEligiblePaisa: returnedEligible,
          alreadyReversedPoints: previous.totals?.reversed ?? 0,
          rule,
        })
      : Math.max(
          0,
          proRata(sale.pointsEarned, Math.min(returnedEligible, eligible), Math.max(eligible, 1)) -
            (previous.totals?.reversed ?? 0),
        );
    if (due > 0) {
      const posted = await pointsService.post(tx, {
        customerId: sale.customerId,
        branchId,
        type: "reverse",
        points: -due,
        businessDate: today,
        refType: "sale_return",
        refId: body.id,
        createdBy: context.actor.id,
        clampToBalance: true,
      });
      pointsReversed = -posted.points;
    }
  }
  if (sale.customerId && plan.pointsRestored > 0) {
    await pointsService.post(tx, {
      customerId: sale.customerId,
      branchId,
      type: "restore",
      points: plan.pointsRestored,
      businessDate: today,
      refType: "sale_return",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }
  if (sale.customerId && plan.creditReductionPaisa > 0) {
    await creditLedger.postCredit(tx, {
      customerId: sale.customerId,
      branchId,
      amountPaisa: plan.creditReductionPaisa,
      businessDate: today,
      ledgerType: "return",
      refType: "sale_return",
      refId: body.id,
      apply: { kind: "item_first", itemId: saleId },
      createdBy: context.actor.id,
    });
  }
  if (plan.storeCreditPaisa > 0) {
    if (!sale.customerId) {
      throw ruleError(
        BUSINESS_RULES.STORE_CREDIT_INSUFFICIENT,
        "Store credit belongs to a customer; refund in cash for a walk-in sale",
      );
    }
    await storeCreditService.post(tx, {
      customerId: sale.customerId,
      branchId,
      type: "refund",
      amountPaisa: plan.storeCreditPaisa,
      businessDate: today,
      refType: "sale_return",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }
  if (plan.giftCardPaisa > 0) {
    // D-169: back onto the cards that paid, never into store credit.
    await giftCardsService.refundForReturn(tx, {
      saleId,
      returnId: body.id,
      amountPaisa: plan.giftCardPaisa,
      branchId,
      businessDate: today,
      createdBy: context.actor.id,
    });
  }
  if (plan.cashPaisa > 0) {
    if (!shift) {
      throw ruleError(
        BUSINESS_RULES.SHIFT_NOT_OPEN,
        "Cash goes back to the customer: return this at a counter with an open shift",
      );
    }
    if ((await expectedCashOf(tx, shift.id)) < plan.cashPaisa) {
      throw ruleError(
        BUSINESS_RULES.CASH_INSUFFICIENT,
        "The drawer does not hold enough cash for this refund",
      );
    }
    await recordCash(tx, {
      shift,
      type: "refund",
      amountPaisa: -plan.cashPaisa,
      refType: "sale_return",
      refId: body.id,
      reason: body.reason,
      createdBy: context.actor.id,
    });
  }

  // Goods come back: resaleable to the selling floor, damaged to the damaged location.
  const floor = await locationsRepository.defaultLocation(tx, branchId);
  const damaged = await returnsRepository.damagedLocation(tx, branchId);
  if (!floor || !damaged) throw new AppError("INTERNAL", `branch ${branchId} lacks its locations`);
  const ref = { refType: "sale_return", refId: body.id, businessDate: today };
  const itemRows = [];
  let stockValuePaisa = paisa(0);
  // 7.X1: returned medicines never go back on the shelf unless the branch allows it.
  const noRestock = await pharmacy.noRestockVariants(
    tx,
    branchId,
    lines.map(({ item }) => item.variantId),
  );
  for (const [index, { line, item, refund, stock }] of lines.entries()) {
    const restock = line.restock && !noRestock.has(item.variantId);
    const locationId = restock ? floor.id : damaged.id;
    for (const [variantId, part] of stock.parts) {
      const qtyMilli = stock.isBundle
        ? Math.round((part.qtyMilli * line.qtyMilli) / item.qtyMilli)
        : line.qtyMilli;
      if (qtyMilli <= 0) continue;
      const valuePaisa = lineAmount(paisa(part.unitCostPaisa), milliQty(qtyMilli));
      stockValuePaisa = addPaisa(stockValuePaisa, valuePaisa);
      await stockLedger.receive(tx, context, {
        branchId,
        locationId,
        variantId,
        type: "sale_return",
        qtyMilli,
        valuePaisa,
        batchId: branchId === sale.branchId ? part.batchId : null,
        ref,
      });
    }
    await returnsRepository.addReturned(tx, item.id, anchor.soldAt, line.qtyMilli);
    itemRows.push({
      id: newId(),
      saleReturnId: body.id,
      saleItemId: item.id,
      saleItemSoldAt: anchor.soldAt,
      lineNo: index + 1,
      variantId: item.variantId,
      batchId: item.batchId,
      qtyMilli: line.qtyMilli,
      amountPaisa: refund.amountPaisa,
      vatPaisa: refund.vatPaisa,
      restock,
      locationId,
      unitCostPaisa: item.unitCostPaisa,
    });
  }

  await pharmacy.dispenseForReturn(tx, context, {
    saleId: sale.id,
    saleReturnId: body.id,
    branchId,
    businessDate: today,
    lines: lines.map(({ line, item }) => ({ variantId: item.variantId, qtyMilli: line.qtyMilli })),
  });
  const number = await issueNumber(tx, { branchId, docType: "sale_return", businessDate: today });
  const givenBack = await fundedBack(tx, {
    saleId,
    soldAt: anchor.soldAt,
    saleTotalPaisa: sale.totalPaisa,
    returnedBeforePaisa: Number(previous.totals?.amount ?? 0),
    amountPaisa: amount,
  });
  const fundedPaisa = addPaisa(paisa(0), ...givenBack.map((row) => paisa(row.fundedPaisa)));
  await returnsRepository.insertReturn(tx, {
    id: body.id,
    branchId,
    terminalId: input.counter.terminalId,
    shiftId: shift?.id ?? null,
    originalSaleId: saleId,
    originalSoldAt: anchor.soldAt,
    customerId: sale.customerId,
    number,
    businessDate: today,
    returnedAt: now,
    amountPaisa: amount,
    vatPaisa: vat,
    creditReducedPaisa: plan.creditReductionPaisa,
    refundPaisa: addPaisa(
      paisa(plan.cashPaisa),
      paisa(plan.storeCreditPaisa),
      paisa(plan.giftCardPaisa),
      paisa(plan.originalMethodPaisa),
    ),
    cashRoundingPaisa: plan.cashRoundingPaisa,
    pointsReversed,
    pointsRestored: plan.pointsRestored,
    rewardDeductionPaisa: deductionPaisa,
    rewardDeductions,
    fundedPaisa,
    reason: body.reason,
    overrideId: window.needsApproval ? body.approvalId : null,
    createdBy: context.actor.id,
  });
  await returnsRepository.insertReturnItems(tx, itemRows);
  // POS-27 (D-195): rounding the cash refund up costs the shop; the ledger keeps the shop's side.
  if (plan.cashRoundingPaisa !== 0) {
    await rounding.record(tx, [
      {
        id: newId(),
        kind: "return_rounding",
        branchId,
        businessDate: today,
        shiftId: shift?.id ?? null,
        saleReturnId: body.id,
        customerId: sale.customerId,
        amountPaisa: -plan.cashRoundingPaisa,
        createdBy: context.actor.id,
      },
    ]);
  }
  await returnsRepository.insertReturnPromotions(
    tx,
    givenBack.map((row) => ({ saleReturnId: body.id, ...row })),
  );
  // VAT-18 (D-187): the credit note's fiscal receipt, with the return.
  await fiscal.enqueue(tx, context, {
    docType: "return",
    docId: body.id,
    docNo: number,
    docAt: now,
    businessDate: today,
    branchId,
    terminalId: input.counter.terminalId,
    buyer: { name: sale.buyerName, bin: sale.buyerBin },
    refersTo: sale.invoiceNo,
    lines: await fiscal.returnLines(tx, itemRows),
    netPaisa: amount,
    vatPaisa: vat,
    totalPaisa: amount,
  });
  // ACC-02: the return's journal entry (docs/07 §12).
  await posting.post(tx, context, {
    sourceType: "sale_return",
    sourceId: body.id,
    businessDate: today,
    branchId,
    memo: `Return ${number}`,
    lines: returnLines({
      amountPaisa: amount,
      vatPaisa: vat,
      cashPaisa: plan.cashPaisa,
      cashRoundingPaisa: plan.cashRoundingPaisa,
      storeCreditPaisa: plan.storeCreditPaisa,
      giftCardPaisa: plan.giftCardPaisa,
      originalMethod: plan.refunds
        .filter((refund) => refund.to === "original_method")
        .map((refund) => ({ method: refund.againstMethod, amountPaisa: refund.amountPaisa })),
      creditReductionPaisa: plan.creditReductionPaisa,
      codReductionPaisa: plan.codReductionPaisa,
      pointsRestoredValuePaisa: plan.pointsRestoredValuePaisa,
      stockValuePaisa,
      fundedPaisa,
    }),
  });
  await returnsRepository.insertReturnRefunds(
    tx,
    plan.refunds.map((refund) => ({
      id: newId(),
      saleReturnId: body.id,
      method: refund.againstMethod,
      refundTo: refund.to,
      amountPaisa: refund.amountPaisa,
    })),
  );
  // ONL-14 (D-170): an online prepayment goes back through its gateway (sent after commit).
  const onlineRefund = plan.refunds
    .filter((refund) => refund.againstMethod === "online" && refund.to === "original_method")
    .reduce((sum, refund) => addPaisa(paisa(sum), paisa(refund.amountPaisa)), paisa(0));
  if (onlineRefund > 0) {
    await onlinePayments.refundForReturn(tx, context, {
      saleId,
      returnId: body.id,
      amountPaisa: onlineRefund,
    });
  }
  // WMS-11: the returned units' serials come back (in stock, or held as returned).
  await serials.takeBack(tx, context, {
    branchId,
    returnId: body.id,
    lines: body.lines,
  });
  await audit.record(tx, context, {
    action: "sale.returned",
    entityType: "sale_return",
    entityId: body.id,
    branchId,
    after: {
      number,
      saleId,
      amountPaisa: amount,
      cashPaisa: plan.cashPaisa,
      storeCreditPaisa: plan.storeCreditPaisa,
      giftCardPaisa: plan.giftCardPaisa,
      creditReducedPaisa: plan.creditReductionPaisa,
      pointsReversed,
      pointsRestored: plan.pointsRestored,
    },
    reason: body.reason,
  });
}

// ---------------------------------------------------------------------------------------------
// Voids

/** POS-10: a paid sale is voided only on its business date, with a manager's approval. */
export async function voidSale(
  context: AuthedContext,
  saleId: string,
  body: { readonly reason: string; readonly approvalId: string },
): Promise<SaleDto> {
  const branchId = resolveBranchId(context);
  const anchor = await salesRepository.findAnchor(db, saleId);
  if (!anchor) throw notFound("Sale");
  await db.transaction(async (tx) => {
    const sale = await returnsRepository.lockSale(tx, saleId, anchor.soldAt);
    if (!sale) throw notFound("Sale");
    if (sale.status === "voided") {
      throw ruleError(BUSINESS_RULES.SALE_VOIDED, "This sale is already voided");
    }
    if (sale.branchId !== branchId) throw notFound("Sale");
    const now = documentNow();
    const today = businessDateOf(now);
    if (voidRule({ paid: true, saleBusinessDate: sale.businessDate, today }) === "use_return") {
      throw ruleError(
        BUSINESS_RULES.VOID_USE_RETURN,
        "A sale from an earlier day is returned, not voided",
      );
    }
    const previous = await returnsRepository.previousReturns(tx, saleId);
    if ((previous.totals?.count ?? 0) > 0) {
      throw ruleError(
        BUSINESS_RULES.VOID_USE_RETURN,
        "Goods of this sale were returned already; return the rest",
      );
    }
    const creditItem =
      sale.creditPaisa > 0 ? await returnsRepository.creditItemOf(tx, saleId) : undefined;
    if (creditItem && creditItem.paidPaisa > 0) {
      throw ruleError(
        BUSINESS_RULES.VOID_USE_RETURN,
        "Part of this credit sale was paid; return it instead",
      );
    }
    await overridesService.consume(tx, {
      id: body.approvalId,
      types: ["void"],
      branchId,
      refType: "sale_void",
      refId: saleId,
      at: now,
    });

    // Cash goes back out of the drawer that took it (or the voiding cashier's own drawer).
    const cash = await returnsRepository.cashOfSale(tx, saleId);
    if (cash > 0) {
      const shift =
        (sale.shiftId ? await lockIfOpen(tx, sale.shiftId) : null) ??
        (await lockOpenShiftOf(tx, context.actor.id, context.terminalId));
      await recordCash(tx, {
        shift,
        type: "void",
        amountPaisa: -cash,
        refType: "sale_void",
        refId: saleId,
        reason: body.reason,
        createdBy: context.actor.id,
      });
    }
    const ref = { refType: "sale_void", refId: saleId, businessDate: today };
    for (const movement of await returnsRepository.soldMovements(tx, saleId)) {
      await stockLedger.receive(tx, context, {
        branchId: sale.branchId,
        locationId: movement.locationId,
        variantId: movement.variantId,
        type: "sale_return",
        qtyMilli: -movement.qtyMilli,
        valuePaisa: lineAmount(paisa(movement.unitCostPaisa), milliQty(-movement.qtyMilli)),
        batchId: movement.batchId,
        ref,
      });
    }
    if (sale.customerId && sale.creditPaisa > 0) {
      await creditLedger.postCredit(tx, {
        customerId: sale.customerId,
        branchId,
        amountPaisa: sale.creditPaisa,
        businessDate: today,
        ledgerType: "void",
        refType: "sale_void",
        refId: saleId,
        apply: { kind: "items", items: [{ itemId: saleId, amountPaisa: sale.creditPaisa }] },
        createdBy: context.actor.id,
      });
    }
    if (sale.customerId && sale.pointsEarned > 0) {
      await pointsService.post(tx, {
        customerId: sale.customerId,
        branchId,
        type: "reverse",
        points: -sale.pointsEarned,
        businessDate: today,
        refType: "sale_void",
        refId: saleId,
        createdBy: context.actor.id,
        clampToBalance: true,
      });
    }
    if (sale.customerId && sale.pointsRedeemed > 0) {
      await pointsService.post(tx, {
        customerId: sale.customerId,
        branchId,
        type: "restore",
        points: sale.pointsRedeemed,
        businessDate: today,
        refType: "sale_void",
        refId: saleId,
        createdBy: context.actor.id,
      });
    }
    const payments = await salesRepository.paymentsOf(tx, saleId, anchor.soldAt);
    const storeCredit = addPaisa(
      ...payments.filter((p) => p.method === "store_credit").map((p) => paisa(p.amountPaisa)),
    );
    if (sale.customerId && storeCredit > 0) {
      await storeCreditService.post(tx, {
        customerId: sale.customerId,
        branchId,
        type: "restore",
        amountPaisa: storeCredit,
        businessDate: today,
        refType: "sale_void",
        refId: saleId,
        createdBy: context.actor.id,
      });
    }
    // POS-27 (D-195): the cash went back, so change kept for the customer is taken back.
    await changeCredit.reverse(tx, {
      sale,
      branchId,
      businessDate: today,
      createdBy: context.actor.id,
    });
    await giftCardsService.restoreForVoid(tx, {
      saleId,
      branchId,
      businessDate: today,
      createdBy: context.actor.id,
    });
    await returnsRepository.uncountPromotions(tx, saleId);
    // ACC-02: a void reverses the sale's whole journal entry on its own business date.
    await posting.reverse(tx, context, {
      sourceType: "sale",
      sourceId: saleId,
      businessDate: sale.businessDate,
      memo: `Void of ${sale.invoiceNo}`,
    });
    await returnsRepository.voidSale(tx, saleId, anchor.soldAt, {
      voidedAt: now,
      voidedBy: context.actor.id,
      voidReason: body.reason,
      voidOverrideId: body.approvalId,
    });
    // VAT-18 (D-187): a fiscalised sale's void gets its own signed cancellation document.
    if ((await fiscal.stampsOf(tx, "sale", [saleId])).has(saleId)) {
      await fiscal.enqueueVoid(tx, context, {
        id: saleId,
        soldAt: anchor.soldAt,
        invoiceNo: sale.invoiceNo,
        branchId: sale.branchId,
        terminalId: sale.terminalId,
        businessDate: today,
        netPaisa: sale.netPaisa,
        vatPaisa: sale.vatPaisa,
        totalPaisa: sale.totalPaisa,
        buyer: { name: sale.buyerName, bin: sale.buyerBin },
      });
    }
    await audit.record(tx, context, {
      action: "sale.voided",
      entityType: "sale",
      entityId: saleId,
      branchId,
      before: { status: "completed" },
      after: { status: "voided", cashPaisa: cash, creditPaisa: sale.creditPaisa },
      reason: body.reason,
    });
  });
  return getSale(context, saleId);
}
