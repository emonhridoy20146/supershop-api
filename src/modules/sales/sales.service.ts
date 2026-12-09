/**
 * Sale creation (task 3.9; POS-01…06, 15, 16, 18, VAT-01, 06, 07, docs/07 §3–§11). The server
 * prices the cart again with the shared engine from its own snapshot — never trusting a price,
 * discount, VAT or total from the counter — and refuses a sale whose total differs from what
 * the counter showed. Everything a sale changes is written in one transaction: the invoice
 * number (gapless per terminal), the sale and its lines, stock (components for a bundle), the
 * drawer, the credit ledger, the points ledger, coupon and promotion usage, approvals and the
 * audit row. A repeated request with the same sale id returns the first result.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  firstBrokenLink,
  INVOICE_CHAIN_GENESIS,
  invoiceChainHash,
  MILLI,
  paisa,
  priceCart,
  subtractPaisa,
  unitCostOf,
  milliQty,
  type createSaleBodySchema,
  type FiscalStampDto,
  type OverrideType,
  type PricingCart,
  type PricingIssue,
  type InvoiceChainCheckDto,
  type PosCatalogItemDto,
  type PricingResult,
  type SaleDto,
  type saleListQuerySchema,
  type SaleChannel,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { saleLines } from "../accounting/document-postings";
import * as pharmacy from "../pharmacy/pharmacy.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as serials from "../warehouse/serials.service";
import * as creditLedger from "../credit/credit-ledger.service";
import * as pointsService from "../customers/points.service";
import * as storeCreditService from "../customers/store-credit.service";
import * as giftCardsService from "../stored-value/gift-cards.service";
import * as onlinePayments from "../online-payments/intents.service";
import * as locationsRepository from "../inventory/locations.repository";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import * as stockLedger from "../inventory/stock-ledger.service";
import { assertMethodsEnabled, getSetting } from "../org/settings.service";
import { acceptIssuedNumber, issueNumber } from "../org/number-series.service";
import { currentReplay, noteOnReplay } from "../../lib/document-time";
import * as holdsService from "../sync/holds.service";
import * as overridesService from "../overrides/overrides.service";
import * as fiscal from "../fiscal/fiscal.service";
import * as funders from "../promotions/promotion-funders.service";
import * as snapshot from "../pos/snapshot.service";
import { lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import * as rounding from "../pos/rounding.service";
import * as changeCredit from "./change-credit";
import * as salesRepository from "./sales.repository";

type SaleBody = z.output<typeof createSaleBodySchema>;
type ListQuery = z.output<typeof saleListQuerySchema>;

// ---------------------------------------------------------------------------------------------
// Reading

type HeadRow = Awaited<ReturnType<typeof salesRepository.salesByKeys>>[number];
type ItemRow = Awaited<ReturnType<typeof salesRepository.itemsOfSales>>[number];
type PaymentRow = Awaited<ReturnType<typeof salesRepository.paymentsOfSales>>[number];
type ChargeRow = Awaited<ReturnType<typeof salesRepository.chargesOfSales>>[number];
type PromotionRow = Awaited<ReturnType<typeof salesRepository.promotionsOfSales>>[number];
type ReturnRow = Awaited<ReturnType<typeof salesRepository.returnsOfSales>>[number];

/** Everything one sale's DTO is built from. */
interface SaleParts {
  readonly row: HeadRow;
  readonly items: readonly ItemRow[];
  readonly payments: readonly PaymentRow[];
  readonly charges: readonly ChargeRow[];
  readonly promotions: readonly PromotionRow[];
  readonly returns: readonly ReturnRow[];
  readonly fiscal: FiscalStampDto | null;
  readonly voidFiscal: FiscalStampDto | null;
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  return rows.reduce((groups, row) => {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
    return groups;
  }, new Map<string, T[]>());
}

/**
 * 8.5 (D-242): the DTOs of several sales with one query per part, not six per sale — the
 * sales list read a page of 50 bills one by one before. Missing sales are left out.
 */
async function toDtos(
  context: AuthedContext,
  keys: readonly salesRepository.SaleKey[],
): Promise<SaleDto[]> {
  if (keys.length === 0) return [];
  const ids = keys.map((key) => key.id);
  const [heads, items, payments, charges, promotions, returns, stamps, voidStamps] =
    await Promise.all([
      salesRepository.salesByKeys(db, keys),
      salesRepository.itemsOfSales(db, keys),
      salesRepository.paymentsOfSales(db, keys),
      salesRepository.chargesOfSales(db, ids),
      salesRepository.promotionsOfSales(db, ids),
      salesRepository.returnsOfSales(db, ids),
      fiscal.stampsOf(db, "sale", ids),
      fiscal.stampsOf(db, "void", ids),
    ]);
  const headOf = new Map(heads.map((head) => [head.sale.id, head]));
  const itemsOf = groupBy(items, (item) => item.saleId);
  const paymentsOf = groupBy(payments, (payment) => payment.saleId);
  const chargesOf = groupBy(charges, (charge) => charge.saleId);
  const promotionsOf = groupBy(promotions, (promotion) => promotion.row.saleId);
  const returnsOf = groupBy(returns, (ret) => ret.saleId);
  return keys.flatMap((key) => {
    const row = headOf.get(key.id);
    if (!row || row.sale.soldAt.getTime() !== key.soldAt.getTime()) return [];
    return [
      assemble(context, {
        row,
        items: itemsOf.get(key.id) ?? [],
        payments: paymentsOf.get(key.id) ?? [],
        charges: chargesOf.get(key.id) ?? [],
        promotions: promotionsOf.get(key.id) ?? [],
        returns: returnsOf.get(key.id) ?? [],
        fiscal: stamps.get(key.id) ?? null,
        voidFiscal: voidStamps.get(key.id) ?? null,
      }),
    ];
  });
}

async function toDto(context: AuthedContext, id: string, soldAt: Date): Promise<SaleDto> {
  const [sale] = await toDtos(context, [{ id, soldAt }]);
  if (!sale) throw notFound("Sale");
  return sale;
}

function assemble(context: AuthedContext, parts: SaleParts): SaleDto {
  const { row, items, payments, charges, promotions, returns } = parts;
  const { sale } = row;
  const showCost = context.actor.permissions.has("cost.view");
  const vat = new Map<number, { netPaisa: number; vatPaisa: number }>();
  for (const item of items) {
    const entry = vat.get(item.vatRateBp) ?? { netPaisa: 0, vatPaisa: 0 };
    vat.set(item.vatRateBp, {
      netPaisa: addPaisa(paisa(entry.netPaisa), paisa(item.netPaisa)),
      vatPaisa: addPaisa(paisa(entry.vatPaisa), paisa(item.vatPaisa)),
    });
  }
  // VAT-22: charges (home delivery) are VATable lines too.
  for (const charge of charges) {
    const entry = vat.get(charge.vatRateBp) ?? { netPaisa: 0, vatPaisa: 0 };
    vat.set(charge.vatRateBp, {
      netPaisa: addPaisa(paisa(entry.netPaisa), paisa(charge.amountPaisa)),
      vatPaisa: addPaisa(paisa(entry.vatPaisa), paisa(charge.vatPaisa)),
    });
  }
  return {
    id: sale.id,
    invoiceNo: sale.invoiceNo,
    soldAt: sale.soldAt.toISOString(),
    businessDate: sale.businessDate,
    status: sale.status,
    origin: sale.origin,
    branch: { id: sale.branchId, code: row.branchCode, name: row.branchName },
    terminal: { id: sale.terminalId, code: row.terminalCode },
    shift: sale.shiftId && row.shiftNumber ? { id: sale.shiftId, number: row.shiftNumber } : null,
    cashier: { id: sale.cashierId, name: row.cashierName },
    customer:
      sale.customerId && row.customerCode
        ? { id: sale.customerId, code: row.customerCode, name: row.customerName ?? "" }
        : null,
    lines: items.map((item) => ({
      id: item.id,
      lineNo: item.lineNo,
      lineRef: item.lineRef,
      sourceLineRef: item.sourceLineRef,
      variant: { id: item.variantId, sku: item.skuSnapshot, name: item.nameSnapshot },
      batchId: item.batchId,
      qtyMilli: item.qtyMilli,
      listUnitPricePaisa: item.listUnitPricePaisa,
      unitPricePaisa: item.unitPricePaisa,
      priceSource: item.priceSource,
      mrpPaisa: item.mrpPaisa,
      grossPaisa: item.grossPaisa,
      discountPaisa: item.discountPaisa,
      discountKind: item.discountKind,
      promotionId: item.promotionId,
      isReward: item.isReward,
      lineTotalPaisa: item.lineTotalPaisa,
      billDiscountPaisa: item.billDiscountPaisa,
      netPaisa: item.netPaisa,
      vatRateBp: item.vatRateBp,
      vatExempt: item.vatExempt,
      vatPaisa: item.vatPaisa,
      returnedMilli: item.returnedMilli,
      ...(showCost ? { unitCostPaisa: item.unitCostPaisa } : {}),
      wentNegative: item.wentNegative,
    })),
    charges: charges.map((charge) => ({
      type: charge.type,
      name: charge.name,
      amountPaisa: charge.amountPaisa,
      vatRateBp: charge.vatRateBp,
      vatPaisa: charge.vatPaisa,
    })),
    payments: payments.map((payment) => ({
      method: payment.method,
      amountPaisa: payment.amountPaisa,
      reference: payment.reference,
      cardBin: payment.cardBin,
      cardLast4: payment.cardLast4,
    })),
    promotions: promotions.map(({ row: applied, name, funder }) => ({
      promotionId: applied.promotionId,
      name,
      discountPaisa: applied.discountPaisa,
      couponId: applied.couponId,
      fundedPaisa: applied.fundedPaisa,
      funder: funder?.id ? funder : null,
    })),
    totals: {
      subtotalPaisa: sale.subtotalPaisa,
      lineDiscountPaisa: sale.lineDiscountPaisa,
      billDiscountPaisa: sale.billDiscountPaisa,
      discountPaisa: sale.discountPaisa,
      chargesPaisa: sale.chargesPaisa,
      netPaisa: sale.netPaisa,
      vatPaisa: sale.vatPaisa,
      roundingPaisa: sale.roundingPaisa,
      totalPaisa: sale.totalPaisa,
      paidPaisa: sale.paidPaisa,
      changePaisa: sale.changePaisa,
      creditPaisa: sale.creditPaisa,
    },
    vatBreakdown: [...vat.entries()]
      .sort(([a], [b]) => b - a)
      .map(([vatRateBp, sums]) => ({ vatRateBp, ...sums })),
    points: {
      earned: sale.pointsEarned,
      redeemed: sale.pointsRedeemed,
      redeemedValuePaisa: sale.pointsRedeemedValuePaisa,
    },
    changeCredit: sale.changeCreditTo
      ? {
          to: sale.changeCreditTo,
          amountPaisa: sale.changeCreditPaisa,
          points: sale.changeCreditPoints,
        }
      : null,
    vatRegistered: sale.vatRegistered,
    bin: sale.bin,
    pricingHash: sale.pricingHash,
    needsReview: sale.needsReview,
    reviewNotes: (sale.reviewNotes as Record<string, unknown> | null) ?? null,
    voidedAt: sale.voidedAt?.toISOString() ?? null,
    voidReason: sale.voidReason,
    notes: sale.notes,
    buyer:
      sale.buyerName !== null && sale.buyerAddress !== null
        ? { name: sale.buyerName, address: sale.buyerAddress, bin: sale.buyerBin }
        : null,
    fiscal: parts.fiscal,
    voidFiscal: parts.voidFiscal,
    returns: returns.map((ret) => ({
      id: ret.id,
      number: ret.number,
      returnedAt: ret.returnedAt.toISOString(),
      amountPaisa: ret.amountPaisa,
      refundPaisa: ret.refundPaisa,
    })),
  };
}

/** The sale, when the reader may see it: their own, or `sale.view` in one of their branches. */
/**
 * PRC-16 (D-191): the bank behind each bank reward-point payment, by its index. The card's first
 * digits must belong to an active bank in the funder register that takes reward points.
 */
async function bankPointsFunders(
  tx: Tx,
  payments: readonly { readonly method: string; readonly cardBin: string | null }[],
): Promise<Map<number, string>> {
  const banks = new Map<number, string>();
  await payments.reduce(async (previous, payment, index) => {
    await previous;
    if (payment.method !== "bank_points") return;
    const bank = payment.cardBin ? await funders.rewardPointsBankFor(tx, payment.cardBin) : null;
    if (!bank) {
      throw ruleError(
        BUSINESS_RULES.BANK_POINTS_UNKNOWN_BANK,
        "Bank reward points need the card's first digits, from a bank that takes them",
        { field: `payments.${index}.cardBin` },
      );
    }
    banks.set(index, bank.id);
  }, Promise.resolve());
  return banks;
}

export async function get(context: AuthedContext, id: string): Promise<SaleDto> {
  const anchor = await salesRepository.findAnchor(db, id);
  if (!anchor) throw notFound("Sale");
  const row = await salesRepository.findSale(db, id, anchor.soldAt);
  if (!row) throw notFound("Sale");
  const own = row.sale.cashierId === context.actor.id;
  const scope = context.actor.branchIds;
  const inScope = scope === "all" || scope.has(row.sale.branchId);
  if (!own && !(context.actor.permissions.has("sale.view") && inScope)) throw notFound("Sale");
  return toDto(context, id, anchor.soldAt);
}

/** BIZ-08: what a bill sold of one SKU (the `variantId` list filter). */
function matchedOf(sale: SaleDto, variantId: string): { qtyMilli: number; netPaisa: number } {
  const lines = sale.lines.filter((line) => line.variant.id === variantId);
  return {
    qtyMilli: lines.reduce((total, line) => total + line.qtyMilli, 0),
    netPaisa: addPaisa(...lines.map((line) => paisa(line.netPaisa))),
  };
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: SaleDto[]; total: number }> {
  if (context.branchId) assertBranchInScope(context, context.branchId);
  const scope = context.actor.branchIds;
  const result = await salesRepository.listSales(
    db,
    {
      ...query,
      branchIds: scope === "all" ? "all" : [...scope],
      branchId: context.branchId ?? undefined,
    },
    query,
  );
  const sales = await toDtos(context, result.rows);
  const { variantId } = query;
  const rows = variantId
    ? sales.map((sale) => ({ ...sale, matched: matchedOf(sale, variantId) }))
    : sales;
  return { rows, total: result.total };
}

// ---------------------------------------------------------------------------------------------
// Creating

/** The approval an `approval` issue refers to, and the kind of approval it needs. */
function approvalOf(
  issue: PricingIssue,
  body: SaleBody,
): { id: string; type: OverrideType } | null {
  if (issue.code === "PRICE_OVERRIDE") {
    const line = body.lines.find((candidate) => candidate.id === issue.lineId);
    const id = line?.priceOverride?.approvalId;
    return id ? { id, type: "price" } : null;
  }
  if (issue.code === "DISCOUNT_LIMIT") {
    const id = issue.lineId
      ? body.lines.find((candidate) => candidate.id === issue.lineId)?.manualDiscount?.approvalId
      : body.billDiscount?.approvalId;
    return id ? { id, type: "discount" } : null;
  }
  if (issue.code === "CREDIT_LIMIT") {
    const credit = body.payments.find((payment) => payment.method === "credit");
    const id = credit && "approvalId" in credit ? credit.approvalId : null;
    return id ? { id, type: "credit_limit" } : null;
  }
  return null;
}

function assertCompletable(result: PricingResult, body: SaleBody): void {
  const errors = result.issues.filter((issue) => issue.severity === "error");
  const [first] = errors;
  if (first) {
    throw ruleError(first.rule ?? BUSINESS_RULES.PRICING_MISMATCH, first.message, {
      issues: errors,
    });
  }
  if (result.status.needsApproval) {
    throw ruleError(BUSINESS_RULES.APPROVAL_REQUIRED, "A manager must approve this bill first", {
      issues: result.issues.filter((issue) => issue.severity === "approval" && !issue.approved),
    });
  }
  if (!result.status.fullyPaid) {
    throw ruleError(BUSINESS_RULES.PAYMENT_MISMATCH, "The payments do not cover the bill", {
      totalPaisa: result.totals.totalPaisa,
      paidPaisa: result.totals.paidPaisa,
      balanceDuePaisa: result.totals.balanceDuePaisa,
    });
  }
  if (result.totals.totalPaisa !== body.expectedTotalPaisa) {
    throw ruleError(
      BUSINESS_RULES.PRICING_MISMATCH,
      "The bill total changed (a price or promotion was updated). Review the bill and try again.",
      {
        expectedTotalPaisa: body.expectedTotalPaisa,
        totalPaisa: result.totals.totalPaisa,
        pricingHash: result.pricingHash,
      },
    );
  }
}

/**
 * POS-28: an offline bill has already happened. Only what cannot be stored is refused (payments
 * that do not cover the server's total); every other problem is kept for a manager's review.
 */
function offlineFlags(result: PricingResult, body: SaleBody): Record<string, unknown> {
  if (!result.status.fullyPaid) {
    throw ruleError(BUSINESS_RULES.PAYMENT_MISMATCH, "The payments do not cover the bill", {
      totalPaisa: result.totals.totalPaisa,
      paidPaisa: result.totals.paidPaisa,
      balanceDuePaisa: result.totals.balanceDuePaisa,
    });
  }
  const flags: Record<string, unknown> = {};
  const errors = result.issues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) flags.issues = errors;
  const unapproved = result.issues.filter(
    (issue) => issue.severity === "approval" && !issue.approved,
  );
  if (unapproved.length > 0) flags.unapproved = unapproved;
  if (result.totals.totalPaisa !== body.expectedTotalPaisa) {
    flags.totalMismatch = {
      expectedTotalPaisa: body.expectedTotalPaisa,
      totalPaisa: result.totals.totalPaisa,
    };
  }
  return flags;
}

/**
 * POS-28: lines whose counter price differs from the server's price at `soldAt` keep the counter's
 * price as an override (reviewed later); returns the changed body and the differences.
 */
function withCounterPrices(
  body: SaleBody,
  first: PricingResult,
): {
  body: SaleBody;
  differences: { lineId: string; serverPaisa: number; counterPaisa: number }[];
} {
  const differences: { lineId: string; serverPaisa: number; counterPaisa: number }[] = [];
  const lines = body.lines.map((line) => {
    if (line.counterUnitPricePaisa === null || line.priceOverride) return line;
    const priced = first.lines.find(
      (candidate) => candidate.lineId === line.id && !candidate.isReward,
    );
    if (!priced || priced.unitPricePaisa === line.counterUnitPricePaisa) return line;
    differences.push({
      lineId: line.id,
      serverPaisa: priced.unitPricePaisa,
      counterPaisa: line.counterUnitPricePaisa,
    });
    return {
      ...line,
      priceOverride: {
        pricePaisa: paisa(line.counterUnitPricePaisa),
        reason: "Price charged at the offline counter",
        approvalId: null,
      },
    };
  });
  return { body: { ...body, lines }, differences };
}

function cartOf(body: SaleBody, branchId: string, at: Date): PricingCart {
  return {
    branchId,
    channel: "pos",
    at: at.toISOString(),
    customerId: body.customerId,
    lines: body.lines,
    charges: body.charges,
    couponCodes: body.couponCodes,
    billDiscount: body.billDiscount,
    // An optional id the counter did not send is left out, not passed as undefined.
    payments: body.payments.map(({ id, ...payment }) =>
      id === undefined ? payment : { id, ...payment },
    ),
    declinedRewardPromotionIds: body.declinedRewardPromotionIds,
  };
}

/** SKUs the engine may add on its own: buy-X-get-Y gifts and free items of bill promotions. */
export function rewardVariantIds(
  promotions: Awaited<ReturnType<typeof snapshot.pricingPromotions>>,
): string[] {
  const ids: string[] = [];
  for (const promotion of promotions) {
    const { config } = promotion;
    if (config.type === "buy_x_get_y" && config.autoAddRewardVariantId) {
      ids.push(config.autoAddRewardVariantId);
    }
    if (config.type === "bill_discount") {
      for (const tier of config.tiers) {
        if (tier.reward.kind === "free_item") ids.push(tier.reward.variantId);
      }
    }
  }
  return ids;
}

/**
 * `clock` is for the development history seed only (`pnpm db:seed:history`, D-185): no route
 * passes it, so every sale a client posts is dated by the server.
 */
export async function create(
  context: AuthedContext,
  body: SaleBody,
  clock: { readonly now?: Date } = {},
): Promise<{ sale: SaleDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await salesRepository.findAnchor(db, body.id);
  if (existing) return { sale: await sameSale(context, body.id, existing.soldAt), created: false };
  try {
    const soldAt = await db.transaction((tx) =>
      createInTransaction(tx, context, branchId, body, clock.now ?? new Date()),
    );
    return { sale: await toDto(context, body.id, soldAt), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "sale_invoices_sale_id_uq")) {
      const anchor = await salesRepository.findAnchor(db, body.id);
      if (anchor) return { sale: await sameSale(context, body.id, anchor.soldAt), created: false };
    }
    throw error;
  }
}

async function sameSale(context: AuthedContext, id: string, soldAt: Date): Promise<SaleDto> {
  const row = await salesRepository.findSale(db, id, soldAt);
  if (!row || row.sale.cashierId !== context.actor.id) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different sale has this id");
  }
  return toDto(context, id, soldAt);
}

async function createInTransaction(
  tx: Tx,
  context: AuthedContext,
  branchId: string,
  input: SaleBody,
  now: Date,
): Promise<Date> {
  let body = input;
  const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
  if (shift.branchId !== branchId) {
    throw ruleError(BUSINESS_RULES.SHIFT_NOT_OPEN, "Your open shift is at another branch");
  }
  await assertMethodsEnabled(
    branchId,
    body.payments.map((payment) => payment.method),
    tx,
  );
  const offline = body.origin === "offline";
  const soldAt = offline && body.soldAt ? new Date(body.soldAt) : now;
  const offlineNotes: Record<string, unknown> = {};
  if (offline) {
    // POS-28: uploaded by the cashier whose shift is open on the counter (locked above), within
    // that shift and the age limit.
    const maxAgeHours = await getSetting("sales.offlineMaxAgeHours", branchId, tx);
    // docs/08 §5 (D-252): a desktop counter's bill is accepted however late, and flagged.
    const replay = currentReplay();
    const late = now.getTime() - soldAt.getTime() > maxAgeHours * 3_600_000;
    const beforeShift = soldAt.getTime() < shift.openedAt.getTime();
    if (replay) {
      if (late) offlineNotes.lateUpload = { soldAt: soldAt.toISOString(), maxAgeHours };
      if (beforeShift) {
        offlineNotes.beforeShift = {
          soldAt: soldAt.toISOString(),
          shiftOpenedAt: shift.openedAt.toISOString(),
        };
      }
    } else if (late) {
      throw ruleError(
        BUSINESS_RULES.OFFLINE_UPLOAD_TOO_OLD,
        `This bill is older than ${maxAgeHours} hours; a manager must enter it`,
        { soldAt: soldAt.toISOString(), maxAgeHours },
      );
    } else if (beforeShift) {
      throw ruleError(
        BUSINESS_RULES.OFFLINE_OUTSIDE_SHIFT,
        "This bill was made before your open shift started",
        { soldAt: soldAt.toISOString(), shiftOpenedAt: shift.openedAt.toISOString() },
      );
    }
    if (soldAt.getTime() > now.getTime() + 10 * 60_000) {
      offlineNotes.futureTime = { soldAt: soldAt.toISOString(), receivedAt: now.toISOString() };
    }
  }
  const businessDate = businessDateOf(soldAt);

  // The server's own snapshot (queries run one after another inside the transaction).
  const promotions = await snapshot.pricingPromotions(tx, {
    branchId,
    now: soldAt,
    until: soldAt,
    customerId: body.customerId,
  });
  const variantIds = [
    ...new Set([...body.lines.map((line) => line.variantId), ...rewardVariantIds(promotions)]),
  ];
  const { items, limitPeriods } = await snapshot.pricingItems(tx, {
    branchId,
    variantIds,
    today: businessDate,
    withStock: false,
  });
  let customer = null;
  if (body.customerId) {
    customer = await snapshot.pricingCustomer(tx, {
      customerId: body.customerId,
      branchId,
      today: businessDate,
      limitPeriods,
    });
    if (!customer) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "customerId", message: "This customer does not exist or is deactivated" },
      ]);
    }
  }
  const coupons = await snapshot.pricingCoupons(tx, body.couponCodes, body.customerId);
  const rules = await snapshot.pricingRules(tx, { branchId, userId: context.actor.id });

  const price = (priced: SaleBody): PricingResult => {
    try {
      return priceCart(
        cartOf(priced, branchId, soldAt),
        { items, promotions, coupons, customer },
        rules,
      );
    } catch (error) {
      if (error instanceof RangeError) {
        throw new AppError("VALIDATION_FAILED", error.message);
      }
      throw error;
    }
  };
  let result = price(body);
  if (offline) {
    const counter = withCounterPrices(body, result);
    if (counter.differences.length > 0) {
      body = counter.body;
      result = price(body);
      offlineNotes.priceMismatch = counter.differences;
    }
    Object.assign(offlineNotes, offlineFlags(result, body));
  } else {
    assertCompletable(result, body);
  }

  // Approvals the engine accepted are used now, once, by this sale.
  const used = new Set<string>();
  for (const issue of result.issues) {
    if (issue.severity !== "approval" || !issue.approved) continue;
    const approval = approvalOf(issue, body);
    if (!approval || used.has(approval.id)) continue;
    const consume = () =>
      overridesService.consume(tx, {
        id: approval.id,
        types: [approval.type],
        branchId,
        refType: "sale",
        refId: body.id,
        at: soldAt,
      });
    if (offline) {
      // A savepoint keeps the sale going when an approval given offline cannot be used.
      try {
        await tx.transaction(async () => {
          await consume();
        });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        offlineNotes.approvalsNotUsed = [
          ...((offlineNotes.approvalsNotUsed as string[] | undefined) ?? []),
          approval.id,
        ];
      }
    } else await consume();
    used.add(approval.id);
  }

  // Credit: the account is locked and checked again (limit, overdue, status), CRD-03/04.
  const { totals } = result;
  if (totals.creditPaisa > 0) {
    if (!body.customerId) throw new AppError("INTERNAL", "credit without a customer");
    const credit = body.payments.find((payment) => payment.method === "credit");
    const creditApproval = credit && "approvalId" in credit ? credit.approvalId : null;
    if (creditApproval && !used.has(creditApproval)) {
      await overridesService.consume(tx, {
        id: creditApproval,
        types: ["credit_limit"],
        branchId,
        refType: "sale",
        refId: body.id,
        at: soldAt,
      });
      used.add(creditApproval);
    }
    if (offline) {
      // docs/07 §8.8: offline credit never exceeds the offline cap; over the limit is reviewed.
      const cap = await getSetting("credit.offlineCapPaisa", undefined, tx);
      if (totals.creditPaisa > cap) {
        throw ruleError(
          BUSINESS_RULES.OFFLINE_CREDIT_CAP,
          "Offline credit is above the offline cap",
          { creditPaisa: totals.creditPaisa, capPaisa: cap },
        );
      }
      try {
        await tx.transaction(async (savepoint) => {
          await creditLedger.assertCanBuy(savepoint, {
            customerId: body.customerId ?? "",
            amountPaisa: totals.creditPaisa,
            businessDate,
            overrideApproved: creditApproval !== null,
            place: { branchId, channel: "pos" },
          });
        });
      } catch (error) {
        if (!(error instanceof AppError) || error.details === undefined) throw error;
        const problem = (error.details as { rule?: string }).rule;
        if (problem === BUSINESS_RULES.CREDIT_ACCOUNT_INACTIVE) throw error;
        offlineNotes.credit = error.details;
      }
    } else {
      await creditLedger.assertCanBuy(tx, {
        customerId: body.customerId,
        amountPaisa: totals.creditPaisa,
        businessDate,
        overrideApproved: creditApproval !== null,
        place: { branchId, channel: "pos" },
      });
    }
  }

  // POS-32: a tax invoice above the threshold names its buyer (Mushak-6.3).
  if (rules.vatRegistered && body.buyer === null) {
    const threshold = await getSetting("sales.buyerDetailsThresholdPaisa", undefined, tx);
    if (totals.totalPaisa > threshold) {
      throw ruleError(
        BUSINESS_RULES.BUYER_DETAILS_REQUIRED,
        "Enter the buyer's name and address for a tax invoice of this size",
        { field: "buyer", thresholdPaisa: threshold, totalPaisa: totals.totalPaisa },
      );
    }
  }

  // 7.X1: prescription-only medicines need a pharmacist and a prescription naming them.
  const drugClassOf = new Map(items.map((item) => [item.variantId, item.drugClass]));
  const dispense = () =>
    pharmacy.dispenseForSale(tx, context, {
      id: body.id,
      branchId,
      customerId: body.customerId,
      businessDate,
      prescriptionId: body.prescriptionId,
      lines: result.lines.map((line) => ({
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        drugClass: drugClassOf.get(line.variantId),
      })),
    });
  if (offline) {
    // The customer already left with the medicine: the bill is kept and flagged for review.
    try {
      await tx.transaction(async () => {
        await dispense();
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      offlineNotes.pharmacy = error.details ?? { message: error.message };
    }
  } else await dispense();

  await writeSale(tx, context, {
    branchId,
    terminalId: shift.terminalId,
    shift,
    channel: "pos",
    body,
    soldAt,
    businessDate,
    result,
    items,
    vatRegistered: rules.vatRegistered,
    offline,
    offlineNotes,
    approvals: [...used],
    serialsByLine: new Map(
      body.lines
        .filter((line) => line.serialNos.length > 0)
        .map((line) => [line.id, line.serialNos]),
    ),
    campaignCodes: body.payments.map((payment) =>
      "campaignCode" in payment ? (payment.campaignCode ?? null) : null,
    ),
    intentIds: body.payments.map((payment) =>
      "intentId" in payment ? (payment.intentId ?? null) : null,
    ),
  });
  return soldAt;
}

/**
 * POS-25 (D-170): each `bangla_qr` payment that names a QR consumes it; where the branch has a
 * dynamic QR merchant account, a counter sale made online must name one.
 */
async function qrReferences(tx: Tx, input: SaleWrite): Promise<Map<number, string>> {
  const refs = new Map<number, string>();
  const dynamic =
    input.channel === "pos" && !input.offline
      ? await getSetting("payments.banglaQrMerchant", input.branchId, tx)
      : null;
  for (const [index, payment] of input.result.payments.entries()) {
    if (payment.method !== "bangla_qr") continue;
    const intentId = input.intentIds?.[index] ?? null;
    if (intentId) {
      refs.set(
        index,
        await onlinePayments.consumeForSale(tx, {
          intentId,
          branchId: input.branchId,
          amountPaisa: payment.amountPaisa,
          saleId: input.body.id,
        }),
      );
    } else if (dynamic) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_INTENT_INVALID,
        "Show the bill's Bangla QR and take the payment it confirms",
        { paymentIndex: index },
      );
    }
  }
  return refs;
}

/** Everything `writeSale` needs: the priced sale and where it is made. */
export interface SaleWrite {
  readonly branchId: string;
  /** The counter whose invoice series and hash chain the sale joins. */
  readonly terminalId: string;
  /** The cashier's open shift; null for an online order packed as a sale (no cash, D-122). */
  readonly shift: Awaited<ReturnType<typeof lockOpenShiftOf>> | null;
  readonly channel: SaleChannel;
  readonly body: {
    readonly id: string;
    readonly customerId: string | null;
    readonly origin: SaleBody["origin"];
    readonly notes: string | null;
    readonly buyer: SaleBody["buyer"];
    /** POS-27 (D-195): counter sales only. */
    readonly changeCredit?: SaleBody["changeCredit"];
  };
  /** The wallet campaign code entered with each payment, in payment order (PRC-14). */
  readonly campaignCodes: readonly (string | null)[];
  /** POS-25 (D-170): the paid dynamic Bangla QR of each payment, in payment order. */
  readonly intentIds?: readonly (string | null)[];
  /** POS-24: serials named per client line id (counter sales must name them). */
  readonly serialsByLine?: ReadonlyMap<string, readonly string[]>;
  readonly soldAt: Date;
  readonly businessDate: string;
  readonly result: PricingResult;
  readonly items: readonly PosCatalogItemDto[];
  readonly vatRegistered: boolean;
  readonly offline: boolean;
  readonly offlineNotes: Record<string, unknown>;
  readonly approvals: readonly string[];
  /** B2B-08 (D-173): the invoice falls due after the company's payment terms (else the account's). */
  readonly creditDueDate?: string;
}

/**
 * Writes a priced sale inside the caller's transaction (POS-14, ONL-07): invoice number and hash
 * chain of its counter, stock out at average cost, lines, payments, charges, promotions and coupon
 * uses, the journal entry, the cash in the drawer, credit, store credit, points and the audit row.
 * The counter and the online-order packing share it, so there is one sales pipeline.
 */
export async function writeSale(tx: Tx, context: AuthedContext, input: SaleWrite): Promise<void> {
  const { branchId, body, soldAt, businessDate, result, items, offline, offlineNotes, shift } =
    input;
  const totals = result.totals;
  // docs/08 §3 (D-252): a desktop counter's bill keeps the number it printed offline.
  const replay = input.channel === "pos" ? currentReplay() : null;
  const invoiceNo = replay?.invoiceNo
    ? await acceptIssuedNumber(
        tx,
        { branchId, terminalId: input.terminalId, docType: "sale", businessDate },
        replay.invoiceNo,
      )
    : await issueNumber(tx, {
        branchId,
        terminalId: input.terminalId,
        docType: "sale",
        businessDate,
      });
  if (invoiceNo === null) {
    throw ruleError(
      BUSINESS_RULES.INVOICE_NUMBER_INVALID,
      "The invoice number is not from this counter's series",
      { invoiceNo: replay?.invoiceNo },
    );
  }
  const vatRegistered = input.vatRegistered;
  const bin = vatRegistered ? await salesRepository.branchBin(tx, branchId) : null;
  const kept = await changeCredit.resolve(tx, {
    branchId,
    customerId: body.customerId,
    request: body.changeCredit ?? null,
    changePaisa: totals.changePaisa,
    offline,
  });
  const credit = kept.credit;
  const saleRow = {
    id: body.id,
    soldAt,
    branchId,
    terminalId: input.terminalId,
    shiftId: input.shift?.id ?? null,
    cashierId: context.actor.id,
    customerId: body.customerId,
    invoiceNo,
    channel: input.channel,
    origin: body.origin,

    businessDate,
    subtotalPaisa: totals.subtotalPaisa,
    lineDiscountPaisa: totals.lineDiscountPaisa,
    billDiscountPaisa: totals.billDiscountPaisa,
    discountPaisa: totals.discountPaisa,
    chargesPaisa: totals.chargesPaisa,
    netPaisa: totals.netPaisa,
    vatPaisa: totals.vatPaisa,
    roundingPaisa: totals.roundingPaisa,
    totalPaisa: totals.totalPaisa,
    paidPaisa: totals.paidPaisa,
    changePaisa: totals.changePaisa,
    creditPaisa: totals.creditPaisa,
    pointsEarned: result.points.earned,
    pointsRedeemed: result.points.redeemed,
    pointsRedeemedValuePaisa: result.points.redeemedValuePaisa,
    changeCreditTo: credit?.to ?? null,
    changeCreditPaisa: credit?.amountPaisa ?? 0,
    changeCreditPoints: credit?.points ?? null,
    vatRegistered,
    bin,
    pricingHash: result.pricingHash,
    pricingEngineVersion: result.engineVersion,
    notes: body.notes,
    buyerName: body.buyer?.name ?? null,
    buyerAddress: body.buyer?.address ?? null,
    buyerBin: body.buyer?.bin ?? null,
  };

  // Stock leaves the branch's selling floor at the average cost (a bundle: its components).
  const location = await locationsRepository.defaultLocation(tx, branchId);
  if (!location) throw new AppError("INTERNAL", `branch ${branchId} has no default location`);
  // An offline bill already left the shop with the goods: stock may go below zero (flagged).
  const allowNegative = offline || (await getSetting("sales.allowNegativeStock", branchId, tx));
  const itemsById = new Map(items.map((item) => [item.variantId, item]));
  const ref = { refType: "sale", refId: body.id, businessDate };
  const lineRows = [];
  let anyNegative = false;
  let costPaisa = paisa(0);
  for (const [index, line] of result.lines.entries()) {
    const item = itemsById.get(line.variantId);
    if (!item)
      throw new AppError("INTERNAL", `priced a SKU outside the snapshot: ${line.variantId}`);
    let unitCostPaisa: number;
    let wentNegative = false;
    if (item.bundle) {
      if (line.qtyMilli % MILLI !== 0) throw new AppError("INTERNAL", "bundle sold in part");
      let value = paisa(0);
      for (const component of item.bundle.components) {
        const issued = await stockLedger.issue(tx, context, {
          branchId,
          locationId: location.id,
          variantId: component.variantId,
          type: "sale",
          qtyMilli: (line.qtyMilli / MILLI) * component.qtyMilli,
          allowNegative,
          acceptRecalled: offline,
          ref,
        });
        value = addPaisa(value, paisa(issued.valuePaisa));
        wentNegative ||= issued.wentNegative;
      }
      unitCostPaisa = unitCostOf(value, milliQty(line.qtyMilli));
      costPaisa = addPaisa(costPaisa, value);
    } else {
      const issued = await stockLedger.issue(tx, context, {
        branchId,
        locationId: location.id,
        variantId: line.variantId,
        type: "sale",
        qtyMilli: line.qtyMilli,
        batchId: line.batchId,
        allowNegative,
        acceptRecalled: offline,
        ref,
      });
      unitCostPaisa = issued.unitCostPaisa;
      wentNegative = issued.wentNegative;
      costPaisa = addPaisa(costPaisa, paisa(issued.valuePaisa));
    }
    anyNegative ||= wentNegative;
    lineRows.push({
      id: newId(),
      soldAt,
      saleId: body.id,
      lineNo: index + 1,
      lineRef: line.lineId,
      sourceLineRef: line.sourceLineId,
      variantId: line.variantId,
      batchId: line.batchId,
      locationId: location.id,
      skuSnapshot: line.sku,
      nameSnapshot: line.name,
      qtyMilli: line.qtyMilli,
      listUnitPricePaisa: line.listUnitPricePaisa,
      unitPricePaisa: line.unitPricePaisa,
      priceSource: line.priceSource,
      mrpPaisa: line.mrpPaisa,
      grossPaisa: line.grossPaisa,
      promotionId: line.promotionId,
      discountKind: line.lineDiscountKind,
      discountPaisa: line.lineDiscountPaisa,
      isReward: line.isReward,
      lineTotalPaisa: line.lineTotalPaisa,
      billDiscountPaisa: line.billDiscountPaisa,
      netPaisa: line.netPaisa,
      vatRateBp: line.vatRateBp,
      vatExempt: line.vatExempt,
      vatPaisa: line.vatPaisa,
      pointsEligiblePaisa: line.pointsEligiblePaisa,
      unitCostPaisa,
      wentNegative,
    });
  }

  const reviewNotes = {
    ...(anyNegative ? { negativeStock: true } : {}),
    ...(offline && Object.keys(offlineNotes).length > 0 ? { offline: offlineNotes } : {}),
    ...(kept.reviewNote ? { changeCredit: kept.reviewNote } : {}),
  };
  const flagged = Object.keys(reviewNotes).length > 0;
  await salesRepository.insertSale(tx, {
    ...saleRow,
    needsReview: flagged,
    reviewNotes: flagged ? reviewNotes : null,
  });
  // VAT-20: the invoice joins its counter's hash chain (the series lock already serialises it).
  const head = await salesRepository.lockChainHead(tx, input.terminalId, INVOICE_CHAIN_GENESIS);
  if (!head) throw new AppError("INTERNAL", "invoice chain head missing");
  const chainSeq = head.lastSeq + 1;
  const hash = invoiceChainHash(head.lastHash, {
    seq: chainSeq,
    invoiceNo,
    saleId: body.id,
    soldAt: soldAt.toISOString(),
    branchId,
    terminalId: input.terminalId,
    totalPaisa: totals.totalPaisa,
    vatPaisa: totals.vatPaisa,
    pricingHash: result.pricingHash,
  });
  await salesRepository.insertAnchor(tx, {
    invoiceNo,
    saleId: body.id,
    soldAt,
    branchId,
    terminalId: input.terminalId,
    chainSeq,
    prevHash: head.lastHash,
    hash,
  });
  await salesRepository.advanceChainHead(tx, input.terminalId, chainSeq, hash);
  await salesRepository.insertItems(tx, lineRows);
  // POS-24 / WMS-11: the units' serials leave stock and their warranty starts.
  const serialResult = await serials.sell(tx, context, {
    branchId,
    saleId: body.id,
    soldAt,
    businessDate,
    strict: !offline && input.channel === "pos",
    // A split free part carries its cart line's serials; a reward line the engine added has none.
    rows: lineRows.map((row) => ({
      id: row.id,
      lineRef: row.sourceLineRef ?? null,
      variantId: row.variantId,
      qtyMilli: row.qtyMilli,
    })),
    serialsByLine: input.serialsByLine ?? new Map(),
  });
  // D-254: a desktop counter cannot see the branch's serials offline; gaps go to review.
  if (serialResult.missing > 0 || serialResult.unknown.length > 0) {
    noteOnReplay("serials", {
      serialsMissing: serialResult.missing,
      serialsNotInStock: serialResult.unknown,
    });
  }
  // D-254: a desktop counter's gift card and wallet payments were held while it was online;
  // the holds are used first, so the postings below see the money the holds kept for them.
  const holdCards =
    replay?.holds && replay.holds.length > 0
      ? await holdsService.useForSale(tx, {
          saleId: body.id,
          terminalId: replay.terminalId,
          customerId: body.customerId ?? null,
          payments: result.payments,
          holds: replay.holds,
        })
      : new Map<number, string>();
  // POS-23 (D-169): gift card payments come off their cards here; only masked numbers are kept.
  const giftCardRefs = await giftCardsService.redeemForSale(tx, {
    saleId: body.id,
    branchId,
    businessDate,
    createdBy: context.actor.id,
    payments: result.payments.flatMap((payment, index) => {
      if (payment.method !== "gift_card") return [];
      const giftCardId = holdCards.get(index);
      return [giftCardId ? { ...payment, giftCardId } : payment];
    }),
  });
  // POS-25 (D-170): a Bangla QR payment is the paid QR made for it; it keeps the QR's
  // transaction id as its reference.
  const qrRefs = await qrReferences(tx, input);
  // PRC-16 (D-191): bank reward points are paid by the bank whose card was used; the payment
  // keeps that bank so its claim file includes the redemption.
  const pointBanks = await bankPointsFunders(tx, result.payments);
  let giftCardIndex = 0;
  await salesRepository.insertPayments(
    tx,
    result.payments.map((payment, index) => {
      const campaignCode = input.campaignCodes[index] ?? null;
      const reference =
        payment.method === "gift_card"
          ? (giftCardRefs[giftCardIndex++] ?? null)
          : (qrRefs.get(index) ?? payment.reference);
      return {
        id: newId(),
        soldAt,
        saleId: body.id,
        lineNo: index + 1,
        method: payment.method,
        amountPaisa: payment.amountPaisa,
        reference,
        cardBin: payment.cardBin,
        cardLast4: payment.method === "card" ? (payment.cardLast4 ?? null) : null,
        campaignCode,
        funderId: pointBanks.get(index) ?? null,
      };
    }),
  );
  await salesRepository.insertCharges(
    tx,
    result.charges.map((charge, index) => ({
      id: newId(),
      saleId: body.id,
      saleSoldAt: soldAt,
      lineNo: index + 1,
      type: charge.type,
      name: charge.name,
      amountPaisa: charge.amountPaisa,
      vatRateBp: charge.vatRateBp,
      vatPaisa: charge.vatPaisa,
    })),
  );
  const couponIds = await salesRepository.couponIdsByCode(
    tx,
    result.promotions.flatMap((applied) => (applied.couponCode ? [applied.couponCode] : [])),
  );
  await salesRepository.insertPromotions(
    tx,
    result.promotions.map((applied) => ({
      id: newId(),
      saleId: body.id,
      saleSoldAt: soldAt,
      promotionId: applied.promotionId,
      couponId: applied.couponCode ? (couponIds.get(applied.couponCode) ?? null) : null,
      customerId: body.customerId,
      discountPaisa: applied.discountPaisa,
      fundedPaisa: applied.fundedPaisa,
      buyQtyMilli: applied.rewardRule?.buyQtyMilli ?? null,
      getQtyMilli: applied.rewardRule?.getQtyMilli ?? null,
    })),
  );
  await salesRepository.countCouponUse(tx, [...couponIds.values()]);

  // The drawer keeps the cash handed over less the change given back.
  // ACC-02: the sale's journal entry (docs/07 §12), in the same transaction.
  await posting.post(tx, context, {
    sourceType: "sale",
    sourceId: body.id,
    businessDate,
    branchId,
    memo: `Sale ${invoiceNo}`,
    lines: saleLines({
      payments: result.payments,
      changePaisa: totals.changePaisa,
      netPaisa: totals.netPaisa,
      vatPaisa: totals.vatPaisa,
      roundingPaisa: totals.roundingPaisa,
      costPaisa,
      fundedPaisa: addPaisa(...result.promotions.map((applied) => paisa(applied.fundedPaisa))),
      changeCredit: credit
        ? {
            account: changeCredit.CHANGE_CREDIT_ACCOUNT[credit.to],
            amountPaisa: credit.amountPaisa,
          }
        : null,
    }),
  });

  const cashIn = addPaisa(
    ...result.payments.filter((p) => p.method === "cash").map((p) => paisa(p.amountPaisa)),
  );
  // POS-27: change kept for the customer stays in the drawer.
  const cashChange = subtractPaisa(paisa(totals.changePaisa), paisa(credit?.amountPaisa ?? 0));
  const cashKept = subtractPaisa(cashIn, cashChange);
  if (cashKept > 0) {
    if (!shift) throw new AppError("INTERNAL", "cash taken without a shift");
    await recordCash(tx, {
      shift,
      type: "sale",
      amountPaisa: cashKept,
      refType: "sale",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }

  if (totals.creditPaisa > 0 && body.customerId) {
    await creditLedger.postDebit(tx, {
      customerId: body.customerId,
      branchId,
      source: "sale",
      itemId: body.id,
      sale: { id: body.id, soldAt },
      reference: invoiceNo,
      businessDate,
      ...(input.creditDueDate ? { dueDate: input.creditDueDate } : {}),
      amountPaisa: totals.creditPaisa,
      ledgerType: "sale",
      refType: "sale",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }
  const storeCredit = addPaisa(
    ...result.payments.filter((p) => p.method === "store_credit").map((p) => paisa(p.amountPaisa)),
  );
  if (storeCredit > 0) {
    if (!body.customerId) {
      throw ruleError(
        BUSINESS_RULES.STORE_CREDIT_INSUFFICIENT,
        "Store credit belongs to a customer: attach the customer first",
      );
    }
    await storeCreditService.post(tx, {
      customerId: body.customerId,
      branchId,
      type: "spend",
      amountPaisa: -storeCredit,
      businessDate,
      refType: "sale",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }
  if (body.customerId && result.points.redeemed > 0) {
    await pointsService.post(tx, {
      customerId: body.customerId,
      branchId,
      type: "redeem",
      points: -result.points.redeemed,
      businessDate,
      refType: "sale",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }
  if (body.customerId && result.points.earned > 0) {
    await pointsService.post(tx, {
      customerId: body.customerId,
      branchId,
      type: "earn",
      points: result.points.earned,
      businessDate,
      refType: "sale",
      refId: body.id,
      createdBy: context.actor.id,
    });
  }

  if (credit && body.customerId) {
    await changeCredit.post(tx, {
      credit,
      customerId: body.customerId,
      branchId,
      businessDate,
      saleId: body.id,
      offline,
      createdBy: context.actor.id,
    });
  }
  // POS-27 (D-195): the rounding ledger.
  const saleRef = {
    branchId,
    businessDate,
    shiftId: shift?.id ?? null,
    saleId: body.id,
    saleSoldAt: soldAt,
    customerId: body.customerId,
    createdBy: context.actor.id,
  };
  await rounding.record(tx, [
    ...(totals.roundingPaisa === 0
      ? []
      : [
          {
            ...saleRef,
            id: newId(),
            kind: "sale_rounding" as const,
            amountPaisa: totals.roundingPaisa,
          },
        ]),
    ...(credit
      ? [
          {
            ...saleRef,
            id: newId(),
            kind:
              credit.to === "wallet"
                ? ("change_to_wallet" as const)
                : ("change_to_points" as const),
            amountPaisa: credit.amountPaisa,
            points: credit.points,
          },
        ]
      : []),
  ]);

  // VAT-18/19 (D-187): the fiscal receipt is written with the sale (online orders at packing).
  await fiscal.enqueue(tx, context, {
    docType: "sale",
    docId: body.id,
    docNo: invoiceNo,
    docAt: soldAt,
    businessDate,
    branchId,
    terminalId: input.terminalId,
    buyer: { name: body.buyer?.name ?? null, bin: body.buyer?.bin ?? null },
    refersTo: null,
    lines: result.lines.map((line) => ({
      sku: line.sku,
      name: line.name,
      qtyMilli: line.qtyMilli,
      netPaisa: line.netPaisa,
      vatRateBp: line.vatRateBp,
      vatPaisa: line.vatPaisa,
    })),
    netPaisa: totals.netPaisa,
    vatPaisa: totals.vatPaisa,
    totalPaisa: totals.totalPaisa,
  });

  await audit.record(tx, context, {
    action: "sale.completed",
    entityType: "sale",
    entityId: body.id,
    branchId,
    after: {
      invoiceNo,
      totalPaisa: totals.totalPaisa,
      creditPaisa: totals.creditPaisa,
      methods: result.payments.map((payment) => payment.method),
      approvals: input.approvals,
      ...(credit ? { changeCredit: credit } : {}),
      negativeStock: anyNegative,
      ...(serialResult.missing > 0 || serialResult.unknown.length > 0
        ? { serialsMissing: serialResult.missing, serialsNotInStock: serialResult.unknown }
        : {}),
    },
  });
}

/** POS-28: a manager clears a flagged sale (offline differences, negative stock) with a note. */
export async function review(context: AuthedContext, id: string, note: string): Promise<SaleDto> {
  const anchor = await salesRepository.findAnchor(db, id);
  if (!anchor) throw notFound("Sale");
  const current = await salesRepository.findSale(db, id, anchor.soldAt);
  if (!current) throw notFound("Sale");
  assertBranchInScope(context, current.sale.branchId);
  await db.transaction(async (tx) => {
    const sale = await salesRepository.lockSaleRow(tx, id, anchor.soldAt);
    if (!sale) throw notFound("Sale");
    if (!sale.needsReview) {
      throw conflictError(CONFLICT_REASONS.STALE, "This sale is not waiting for a review");
    }
    const notes = {
      ...((sale.reviewNotes as Record<string, unknown> | null) ?? {}),
      review: { by: context.actor.id, at: new Date().toISOString(), note },
    };
    await salesRepository.markReviewed(tx, id, anchor.soldAt, notes);
    await audit.record(tx, context, {
      action: "sale.reviewed",
      entityType: "sale",
      entityId: id,
      branchId: sale.branchId,
      before: { needsReview: true, reviewNotes: sale.reviewNotes },
      after: { needsReview: false },
      reason: note,
    });
  });
  return toDto(context, id, anchor.soldAt);
}

/**
 * VAT-20: checks a counter's invoice chain from its first chained invoice to its head. A break
 * means an invoice was changed, removed or inserted outside the API.
 */
export async function verifyInvoiceChain(
  context: AuthedContext,
  terminalId: string,
): Promise<InvoiceChainCheckDto> {
  const [first] = await salesRepository.chainOf(db, terminalId);
  if (first) assertBranchInScope(context, first.branchId);
  return checkInvoiceChain(terminalId);
}

/** The chain check itself, for every counter at once by the nightly integrity job. */
export async function checkInvoiceChain(terminalId: string): Promise<InvoiceChainCheckDto> {
  const rows = await salesRepository.chainOf(db, terminalId);
  const records = rows.map((row) => ({
    seq: row.seq ?? 0,
    invoiceNo: row.invoiceNo,
    saleId: row.saleId,
    soldAt: row.soldAt.toISOString(),
    branchId: row.branchId,
    terminalId: row.terminalId,
    totalPaisa: row.totalPaisa,
    vatPaisa: row.vatPaisa,
    pricingHash: row.pricingHash,
    prevHash: row.prevHash ?? "",
    hash: row.hash ?? "",
  }));
  let broken = firstBrokenLink(records);
  // The head must point at the last record, so a removed newest invoice shows too.
  const head = await salesRepository.findChainHead(db, terminalId);
  const last = records.at(-1);
  if (
    broken < 0 &&
    head &&
    (head.lastSeq !== records.length || (last && head.lastHash !== last.hash))
  ) {
    broken = records.length;
  }
  const at = broken < 0 ? null : (records[broken] ?? null);
  return {
    terminalId,
    checked: records.length,
    intact: broken < 0,
    brokenAt:
      broken < 0 ? null : { seq: at?.seq ?? head?.lastSeq ?? null, invoiceNo: at?.invoiceNo ?? "" },
  };
}
