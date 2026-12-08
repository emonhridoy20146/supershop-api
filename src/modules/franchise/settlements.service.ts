/**
 * Investor store settlements (task 7.E19, FRN-03; D-221). A settlement covers the days after the
 * agreement's last settlement up to a closed day: the store's gross margin of those days, plus
 * margin posted late into periods already settled, plus any loss brought forward, gives the
 * profit to share; the investor's share less the charges not yet settled is the net. One person
 * drafts, another approves (the share is posted to the investor's account and the charges are
 * locked into it), and the net is then paid to the investor, or received from them, by bank,
 * mobile wallet or the safe. Only the latest settlement may be cancelled; an approved one is
 * reversed, a paid one is final.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  INVESTOR_PAYMENT_ACCOUNT_TYPES,
  INVESTOR_PAYMENT_METHOD_LABELS,
  INVESTOR_SETTLEMENT_STATUS_LABELS,
  addBusinessDays,
  addPaisa,
  formatBDT,
  investorShareOf,
  paisa,
  subtractPaisa,
  type approveInvestorSettlementBodySchema,
  type cancelInvestorSettlementBodySchema,
  type CreateInvestorSettlementBody,
  type InvestorPaymentMethod,
  type InvestorSettlementDetailDto,
  type InvestorSettlementDto,
  type investorSettlementListQuerySchema,
  type InvestorSettlementPaymentDto,
  type InvestorSettlementStatus,
  type PayInvestorSettlementBody,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { isBranchVisible } from "../inventory/scope";
import { sellerIdentity } from "../org/seller-identity";
import { issueNumber } from "../org/number-series.service";
import { payOut, usableAccount } from "../payments/cash-out";
import { listBranchScope } from "../purchasing/common";
import { num, shareBp, type SqlRow } from "../reports/report-kit";
import {
  chargeDto,
  figures,
  iso,
  ledgerRow,
  lockVisibleStore,
  periodTotals,
  text,
  today,
} from "./investors.service";
import type { InvestorStoreRow } from "./investors.repository";
import * as repository from "./settlements.repository";

const DATE_LENGTH = 10;

const named = (id: unknown, name: unknown) =>
  id === null || id === undefined ? null : { id: String(id), name: String(name) };

function paymentDto(row: SqlRow): InvestorSettlementPaymentDto | null {
  if (row.payment_id === null) return null;
  return {
    id: String(row.payment_id),
    direction: row.payment_direction === "from_investor" ? "from_investor" : "to_investor",
    paidOn: String(row.paid_on),
    method: String(row.payment_method) as InvestorPaymentMethod,
    cashAccount: { id: String(row.cash_account_id), name: String(row.cash_account_name) },
    amountPaisa: num(row.paid_amount_paisa),
    reference: String(row.payment_reference),
    note: text(row.payment_note),
    paidBy: { id: String(row.paid_by), name: String(row.paid_name) },
  };
}

export function settlementDto(row: SqlRow): InvestorSettlementDto {
  const netSalesPaisa = num(row.net_sales_paisa);
  const grossProfitPaisa = num(row.gross_profit_paisa);
  return {
    id: String(row.id),
    number: String(row.number),
    investorStore: {
      id: String(row.investor_store_id),
      investor: {
        id: String(row.investor_id),
        code: String(row.investor_code),
        name: String(row.investor_name),
      },
      branch: { id: String(row.branch_id), name: String(row.branch_name) },
    },
    periodFrom: String(row.period_from),
    periodTo: String(row.period_to),
    status: String(row.status) as InvestorSettlementStatus,
    figures: {
      salesPaisa: num(row.sales_paisa),
      returnsPaisa: num(row.returns_paisa),
      netSalesPaisa,
      costOfSalesPaisa: num(row.cost_of_sales_paisa),
      rebatesPaisa: num(row.rebates_paisa),
      grossProfitPaisa,
      grossMarginBp: shareBp(grossProfitPaisa, netSalesPaisa),
    },
    priorAdjustmentPaisa: num(row.prior_adjustment_paisa),
    lossBroughtForwardPaisa: num(row.loss_brought_forward_paisa),
    profitForSharePaisa: num(row.profit_for_share_paisa),
    profitShareBp: num(row.profit_share_bp),
    sharePaisa: num(row.share_paisa),
    lossCarriedPaisa: num(row.loss_carried_paisa),
    chargesPaisa: num(row.charges_paisa),
    netPaisa: num(row.net_paisa),
    note: text(row.note),
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: iso(row.created_at),
    approvedBy: named(row.approved_by, row.approved_name),
    approvedAt: row.approved_at === null ? null : iso(row.approved_at),
    cancelledAt: row.cancelled_at === null ? null : iso(row.cancelled_at),
    cancelReason: text(row.cancel_reason),
    payment: paymentDto(row),
  };
}

export async function getSettlement(
  context: AuthedContext,
  id: string,
): Promise<InvestorSettlementDetailDto> {
  const row = await repository.findSettlement(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Settlement");
  return detailOf(db, row);
}

/** A settlement with its charges, read through `database` (staff, or the portal's RLS). */
export async function detailOf(
  database: DbOrTx,
  row: SqlRow,
): Promise<InvestorSettlementDetailDto> {
  const dto = settlementDto(row);
  const charges = await repository.settlementCharges(database, {
    id: dto.id,
    investorStoreId: dto.investorStore.id,
    periodTo: dto.periodTo,
    status: dto.status,
  });
  return { ...dto, charges: charges.map(chargeDto) };
}

export async function listSettlements(
  context: AuthedContext,
  query: z.output<typeof investorSettlementListQuerySchema>,
): Promise<{ rows: InvestorSettlementDto[]; total: number }> {
  const { rows, total } = await repository.listSettlements(
    db,
    {
      branchIds: listBranchScope(context, undefined),
      investorId: query.investorId,
      investorStoreId: query.investorStoreId,
      status: query.status,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(settlementDto), total };
}

// Figures -------------------------------------------------------------------------------------

/** The settlement's figures as the journal and the open charges stand now. */
async function computeFigures(
  tx: Tx,
  store: InvestorStoreRow,
  period: { from: string; to: string },
) {
  const [current, settled, charges] = await Promise.all([
    periodTotals(tx, { branchId: store.branchId, from: period.from, to: period.to }),
    repository.settledBefore(tx, store.id, period.from),
    repository.openCharges(tx, store.id, period.to),
  ]);
  const margin = figures(current, 0, store.profitShareBp);
  const priorAdjustmentPaisa =
    settled.count === 0
      ? 0
      : subtractPaisa(
          paisa(
            figures(
              await periodTotals(tx, {
                branchId: store.branchId,
                from: store.startsOn,
                to: addBusinessDays(period.from, -1),
              }),
              0,
              store.profitShareBp,
            ).grossProfitPaisa,
          ),
          paisa(settled.grossPaisa),
        );
  const lossBroughtForwardPaisa = paisa(settled.lossCarriedPaisa);
  const profitForSharePaisa = addPaisa(
    addPaisa(paisa(margin.grossProfitPaisa), paisa(priorAdjustmentPaisa)),
    lossBroughtForwardPaisa,
  );
  const sharePaisa = investorShareOf(profitForSharePaisa, store.profitShareBp);
  const chargesPaisa = charges.reduce(
    (sum, charge) => addPaisa(sum, paisa(charge.amountPaisa)),
    paisa(0),
  );
  return {
    chargeIds: charges.map((charge) => charge.id),
    row: {
      salesPaisa: margin.salesPaisa,
      returnsPaisa: margin.returnsPaisa,
      netSalesPaisa: margin.netSalesPaisa,
      costOfSalesPaisa: margin.costOfSalesPaisa,
      rebatesPaisa: margin.rebatesPaisa,
      grossProfitPaisa: margin.grossProfitPaisa,
      priorAdjustmentPaisa,
      lossBroughtForwardPaisa,
      profitForSharePaisa,
      profitShareBp: store.profitShareBp,
      sharePaisa,
      lossCarriedPaisa: Math.min(0, profitForSharePaisa),
      chargesPaisa,
      netPaisa: subtractPaisa(paisa(sharePaisa), chargesPaisa),
    },
  };
}

// Draft ---------------------------------------------------------------------------------------

export async function createSettlement(
  context: AuthedContext,
  body: CreateInvestorSettlementBody,
): Promise<{ settlement: InvestorSettlementDetailDto; created: boolean }> {
  const existing = await repository.findSettlementRow(db, body.id);
  if (existing) {
    if (existing.investorStoreId !== body.investorStoreId || existing.periodTo !== body.periodTo) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id belongs to another settlement");
    }
    return { settlement: await getSettlement(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const store = await lockVisibleStore(tx, context, body.investorStoreId);
    const last = await repository.lastLive(tx, store.id);
    if (last?.status === "draft") {
      throw ruleError(
        BUSINESS_RULES.INVESTOR_SETTLEMENT_ORDER,
        `Settlement ${last.number} is still a draft: approve or cancel it first`,
        { settlementId: last.id },
      );
    }
    const periodFrom = last ? addBusinessDays(last.periodTo, 1) : store.startsOn;
    const order = (message: string) =>
      ruleError(BUSINESS_RULES.INVESTOR_SETTLEMENT_ORDER, message, {
        field: "periodTo",
        periodFrom,
      });
    if (body.periodTo < periodFrom) {
      throw order(`The next settlement starts on ${periodFrom}`);
    }
    if (body.periodTo >= today()) {
      throw order("A settlement covers closed days: end it yesterday or earlier");
    }
    if (store.endsOn !== null && body.periodTo > store.endsOn) {
      throw order(`The agreement ended on ${store.endsOn}`);
    }
    const computed = await computeFigures(tx, store, { from: periodFrom, to: body.periodTo });
    const number = await issueNumber(tx, {
      branchId: store.branchId,
      docType: "investor_settlement",
      businessDate: today(),
    });
    await repository.insertSettlement(tx, {
      id: body.id,
      number,
      investorStoreId: store.id,
      investorId: store.investorId,
      branchId: store.branchId,
      periodFrom,
      periodTo: body.periodTo,
      ...computed.row,
      note: body.note,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "investor_settlement.created",
      entityType: "investor_settlement",
      entityId: body.id,
      branchId: store.branchId,
      after: { number, periodFrom, periodTo: body.periodTo, ...computed.row },
    });
  });
  return { settlement: await getSettlement(context, body.id), created: true };
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockSettlement(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Settlement");
  return row;
}

const stateError = (message: string, status: string) =>
  ruleError(BUSINESS_RULES.INVESTOR_SETTLEMENT_STATE, message, { status });

// Approve -------------------------------------------------------------------------------------

/**
 * Maker-checker: someone other than the drafter approves. The figures are recomputed, the
 * share is posted (Dr investor profit share / Cr investor accounts) and the charges are locked
 * into the settlement; with nothing to pay either way it is settled at once.
 */
export async function approveSettlement(
  context: AuthedContext,
  id: string,
  body: z.output<typeof approveInvestorSettlementBodySchema>,
): Promise<InvestorSettlementDetailDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "draft") throw stateError("Only a draft can be approved", row.status);
    if (row.createdBy === context.actor.id) {
      throw ruleError(
        BUSINESS_RULES.MAKER_CHECKER,
        "Someone other than the person who drafted the settlement approves it",
        { createdBy: row.createdBy },
      );
    }
    const store = await lockVisibleStore(tx, context, row.investorStoreId);
    const computed = await computeFigures(tx, store, { from: row.periodFrom, to: row.periodTo });
    const day = today();
    const memo = `Investor settlement ${row.number} (${row.periodFrom} to ${row.periodTo})`;
    const shareJournalEntryId =
      computed.row.sharePaisa > 0
        ? await posting.post(tx, context, {
            sourceType: "investor_settlement",
            sourceId: id,
            businessDate: day,
            branchId: row.branchId,
            memo,
            lines: [
              { account: "investor_profit_share", debitPaisa: computed.row.sharePaisa },
              { account: "investor_payable", creditPaisa: computed.row.sharePaisa },
            ],
          })
        : null;
    if (computed.row.sharePaisa > 0) {
      await ledgerRow(tx, context, {
        investorId: row.investorId,
        branchId: row.branchId,
        businessDate: day,
        kind: "profit_share",
        amountPaisa: computed.row.sharePaisa,
        description: memo,
        refType: "investor_settlement",
        refId: id,
      });
    }
    await repository.linkCharges(tx, computed.chargeIds, id);
    const status = computed.row.netPaisa === 0 ? "paid" : "approved";
    await repository.updateSettlement(tx, id, {
      ...computed.row,
      status,
      shareJournalEntryId,
      approvedBy: context.actor.id,
      approvedAt: new Date(),
      note: body.note ?? row.note,
    });
    await audit.record(tx, context, {
      action: "investor_settlement.approved",
      entityType: "investor_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status, sharePaisa: row.sharePaisa, netPaisa: row.netPaisa },
      after: { status, ...computed.row, charges: computed.chargeIds.length },
    });
  });
  return getSettlement(context, id);
}

// Cancel --------------------------------------------------------------------------------------

/** A draft, or an approved one not yet paid, and only the agreement's latest settlement. */
export async function cancelSettlement(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelInvestorSettlementBodySchema>,
): Promise<InvestorSettlementDetailDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status === "cancelled") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This settlement is already cancelled");
    }
    if (row.status === "paid") {
      throw stateError("A settled settlement is final; correct it with a charge", row.status);
    }
    await lockVisibleStore(tx, context, row.investorStoreId);
    if (await repository.liveAfter(tx, row.investorStoreId, row.periodTo)) {
      throw ruleError(
        BUSINESS_RULES.INVESTOR_SETTLEMENT_ORDER,
        "A later settlement exists: cancel that one first",
      );
    }
    if (row.status === "approved" && row.shareJournalEntryId !== null) {
      const day = today();
      await posting.reverse(tx, context, {
        sourceType: "investor_settlement",
        sourceId: id,
        businessDate: day,
        memo: `Cancelled: ${body.reason}`,
      });
      await ledgerRow(tx, context, {
        investorId: row.investorId,
        branchId: row.branchId,
        businessDate: day,
        kind: "adjustment",
        amountPaisa: -row.sharePaisa,
        description: `Settlement ${row.number} cancelled: ${body.reason}`,
        refType: "investor_settlement",
        refId: id,
      });
    }
    await repository.unlinkCharges(tx, id);
    await repository.updateSettlement(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: new Date(),
      cancelReason: body.reason,
    });
    await audit.record(tx, context, {
      action: "investor_settlement.cancelled",
      entityType: "investor_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled", reason: body.reason },
    });
  });
  return getSettlement(context, id);
}

// Payment -------------------------------------------------------------------------------------

/**
 * Pays the net to the investor (from a bank, wallet or the safe, which must hold it) or records
 * the investor's payment when the charges exceed the share. Idempotent by payment id.
 */
export async function paySettlement(
  context: AuthedContext,
  id: string,
  body: PayInvestorSettlementBody,
): Promise<InvestorSettlementDetailDto> {
  const done = await repository.bySettlementPayment(db, body.id);
  if (done !== null) {
    if (done !== id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This payment id belongs elsewhere");
    }
    return getSettlement(context, id);
  }
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "approved") {
      throw stateError("Only an approved settlement is paid", row.status);
    }
    const approvedOn = (row.approvedAt ?? new Date()).toISOString().slice(0, DATE_LENGTH);
    if (body.paidOn > today() || body.paidOn < approvedOn) {
      throw ruleError(
        BUSINESS_RULES.INVESTOR_SETTLEMENT_ORDER,
        "The payment date is between the approval and today",
        { field: "paidOn", approvedOn },
      );
    }
    const account = await usableAccount(tx, body.cashAccountId, row.branchId, {
      allowTill: false,
    });
    const expected = INVESTOR_PAYMENT_ACCOUNT_TYPES[body.method];
    if (account.type !== expected) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        `${INVESTOR_PAYMENT_METHOD_LABELS[body.method]} is paid through a ${expected} account`,
        { field: "cashAccountId" },
      );
    }
    const toInvestor = row.netPaisa > 0;
    const amountPaisa = Math.abs(row.netPaisa);
    const memo = `Settlement ${row.number} ${toInvestor ? "paid" : "received"} (${body.reference})`;
    if (toInvestor) {
      await payOut(tx, {
        account,
        branchId: row.branchId,
        amountPaisa,
        actorId: context.actor.id,
        refType: "investor_settlement",
        refId: id,
        reason: memo,
      });
    }
    const cash = { account: { id: account.ledgerAccountId } };
    const payable = { account: "investor_payable" as const };
    const paymentJournalEntryId = await posting.post(tx, context, {
      sourceType: "investor_settlement_payment",
      sourceId: body.id,
      businessDate: body.paidOn,
      branchId: row.branchId,
      memo,
      lines: toInvestor
        ? [
            { ...payable, debitPaisa: amountPaisa },
            { ...cash, creditPaisa: amountPaisa },
          ]
        : [
            { ...cash, debitPaisa: amountPaisa },
            { ...payable, creditPaisa: amountPaisa },
          ],
    });
    await ledgerRow(tx, context, {
      investorId: row.investorId,
      branchId: row.branchId,
      businessDate: body.paidOn,
      kind: toInvestor ? "payment" : "receipt",
      amountPaisa: toInvestor ? -amountPaisa : amountPaisa,
      description: memo,
      refType: "investor_settlement",
      refId: id,
    });
    await repository.updateSettlement(tx, id, {
      status: "paid",
      paymentId: body.id,
      paymentDirection: toInvestor ? "to_investor" : "from_investor",
      paidOn: body.paidOn,
      paymentMethod: body.method,
      cashAccountId: account.id,
      paidAmountPaisa: amountPaisa,
      paymentReference: body.reference,
      paymentNote: body.note,
      paidBy: context.actor.id,
      paymentJournalEntryId,
    });
    await audit.record(tx, context, {
      action: "investor_settlement.paid",
      entityType: "investor_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: "paid",
        direction: toInvestor ? "to_investor" : "from_investor",
        amountPaisa,
        method: body.method,
        cashAccountId: account.id,
        paidOn: body.paidOn,
      },
    });
  });
  return getSettlement(context, id);
}

// Statement -----------------------------------------------------------------------------------

const money = (value: number) => formatBDT(paisa(value));
const PERCENT_BP = 100;
const PERCENT_DIGITS = 2;
const ITEM_SHARE = 0.7;
const AMOUNT_SHARE = 0.3;
const CHARGE_COLUMNS = [
  { label: "Date", share: 0.2, align: "left" },
  { label: "Charge", share: 0.55, align: "left" },
  { label: "Amount", share: 0.25, align: "right" },
] as const;

/** The settlement statement the investor signs (PDF). */
export async function settlementPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  return statementPdf(await getSettlement(context, id));
}

/** The statement of a settlement already read with the caller's rights. */
export async function statementPdf(
  dto: InvestorSettlementDetailDto,
): Promise<{ bytes: Buffer; fileName: string }> {
  const identity = await sellerIdentity(db, dto.investorStore.branch.id);
  const businessName = identity.legalName ?? identity.name;
  const title = `Investor settlement ${dto.number}`;
  const layout = new PdfLayout(title, businessName);
  layout.header({
    businessName,
    businessLines: [identity.address],
    title,
    subtitleLines: [
      `${dto.periodFrom} to ${dto.periodTo}`,
      INVESTOR_SETTLEMENT_STATUS_LABELS[dto.status],
    ],
  });
  layout.blocks([
    {
      label: "Investor",
      lines: [dto.investorStore.investor.name, `Code ${dto.investorStore.investor.code}`],
    },
    {
      label: "Store",
      lines: [
        dto.investorStore.branch.name,
        `Profit share ${(dto.profitShareBp / PERCENT_BP).toFixed(PERCENT_DIGITS)}% of gross profit`,
      ],
    },
  ]);
  const columns = [
    { label: "Item", share: ITEM_SHARE, align: "left" as const },
    { label: "Amount", share: AMOUNT_SHARE, align: "right" as const },
  ];
  layout.table(
    "Gross margin",
    columns,
    [
      ["Sales", money(dto.figures.salesPaisa)],
      ["Less returns", money(dto.figures.returnsPaisa)],
      ["Net sales", money(dto.figures.netSalesPaisa)],
      ["Less cost of sales", money(dto.figures.costOfSalesPaisa)],
      ["Add supplier rebates", money(dto.figures.rebatesPaisa)],
      ["Gross profit", money(dto.figures.grossProfitPaisa)],
      ["Late postings to earlier periods", money(dto.priorAdjustmentPaisa)],
      ["Loss brought forward", money(dto.lossBroughtForwardPaisa)],
      ["Profit to share", money(dto.profitForSharePaisa)],
    ],
    "No figures",
  );
  layout.table(
    "Charges",
    CHARGE_COLUMNS,
    dto.charges.map((charge) => [charge.chargedOn, charge.description, money(charge.amountPaisa)]),
    "No charges",
  );
  layout.pairs([
    ["Investor's share", money(dto.sharePaisa)],
    ["Less charges", money(dto.chargesPaisa)],
    [
      dto.netPaisa >= 0 ? "Payable to the investor" : "Payable by the investor",
      money(Math.abs(dto.netPaisa)),
    ],
  ]);
  if (dto.lossCarriedPaisa < 0) {
    layout.paragraph(`A loss of ${money(-dto.lossCarriedPaisa)} is carried to the next period.`);
  }
  if (dto.payment) {
    layout.paragraph(
      `${dto.payment.direction === "to_investor" ? "Paid" : "Received"} ${money(dto.payment.amountPaisa)} by ${INVESTOR_PAYMENT_METHOD_LABELS[dto.payment.method]} on ${dto.payment.paidOn} (ref ${dto.payment.reference}).`,
    );
  }
  layout.signatures(["Prepared by", "Approved by", "Investor"]);
  const bytes = await layout.finish(`${businessName} · ${title}`);
  return { bytes, fileName: `investor-settlement-${dto.number}.pdf` };
}
