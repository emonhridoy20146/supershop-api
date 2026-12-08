/**
 * The journal lines of each kind of document (docs/07 §12). Pure: callers pass the document's
 * amounts and post the result with `posting.service`.
 */
import {
  addPaisa,
  paisa,
  subtractPaisa,
  type PaymentMethod,
  type SystemAccountKey,
} from "@supershop/shared";
import type { PostingLine } from "./posting.service";

/** The account money taken by each payment method lands in. */
export const PAYMENT_ACCOUNT: Readonly<Record<PaymentMethod, SystemAccountKey>> = {
  cash: "cash_tills",
  bkash: "mfs_clearing",
  nagad: "mfs_clearing",
  rocket: "mfs_clearing",
  bangla_qr: "mfs_clearing",
  card: "card_clearing",
  /** PRC-16 (D-191): owed by the bank in its claim file, not paid by the card network. */
  bank_points: "funder_receivable",
  bank: "bank",
  credit: "accounts_receivable",
  points: "loyalty_expense",
  store_credit: "store_credit",
  gift_card: "gift_card_liability",
  cod: "cod_receivable",
  /** D-170: the order's gateway prepayment, held until the order is billed. */
  online: "order_prepayments",
};

function byAccount(
  amounts: readonly { readonly account: SystemAccountKey; readonly amountPaisa: number }[],
): Map<SystemAccountKey, number> {
  const totals = new Map<SystemAccountKey, number>();
  for (const { account, amountPaisa } of amounts) {
    totals.set(account, addPaisa(paisa(totals.get(account) ?? 0), paisa(amountPaisa)));
  }
  return totals;
}

/**
 * A sale: each payment method's account is debited with what it took (cash less the change),
 * sales and output VAT are credited with the net, rounding goes to its own account, and the
 * cost of the goods moves from inventory to COGS.
 */
export function saleLines(sale: {
  readonly payments: readonly { readonly method: PaymentMethod; readonly amountPaisa: number }[];
  readonly changePaisa: number;
  readonly netPaisa: number;
  readonly vatPaisa: number;
  readonly roundingPaisa: number;
  readonly costPaisa: number;
  /** PRC-19 (D-191): the promotion funders' share of the discounts, accrued with the sale. */
  readonly fundedPaisa?: number;
  /** POS-27 (D-195): part of the change kept for the customer instead of handed back. */
  readonly changeCredit?: {
    readonly account: SystemAccountKey;
    readonly amountPaisa: number;
  } | null;
}): PostingLine[] {
  const taken = byAccount(
    sale.payments.map((payment) => ({
      account: PAYMENT_ACCOUNT[payment.method],
      amountPaisa: payment.amountPaisa,
    })),
  );
  const cash = taken.get("cash_tills") ?? 0;
  const kept = sale.changeCredit?.amountPaisa ?? 0;
  const cashChange = subtractPaisa(paisa(sale.changePaisa), paisa(kept));
  if (cash > 0 || cashChange > 0) {
    taken.set("cash_tills", subtractPaisa(paisa(cash), cashChange));
  }
  const lines: PostingLine[] = [...taken].map(([account, amount]) =>
    amount >= 0 ? { account, debitPaisa: amount } : { account, creditPaisa: -amount },
  );
  lines.push({
    account: "sales",
    creditPaisa: subtractPaisa(paisa(sale.netPaisa), paisa(sale.vatPaisa)),
  });
  lines.push({ account: "output_vat", creditPaisa: sale.vatPaisa });
  if (sale.roundingPaisa > 0)
    lines.push({ account: "cash_rounding", creditPaisa: sale.roundingPaisa });
  if (sale.roundingPaisa < 0)
    lines.push({ account: "cash_rounding", debitPaisa: -sale.roundingPaisa });
  if (sale.costPaisa > 0) {
    lines.push({ account: "cogs", debitPaisa: sale.costPaisa, memo: "Cost of goods sold" });
    lines.push({ account: "inventory", creditPaisa: sale.costPaisa, memo: "Cost of goods sold" });
  }
  lines.push(...fundingLines(sale.fundedPaisa ?? 0, "Promotion funding accrued"));
  if (sale.changeCredit && kept > 0) {
    lines.push({ account: sale.changeCredit.account, creditPaisa: kept, memo: "Change kept" });
  }
  return lines;
}

/** PRC-19: funder income (positive = accrued, negative = given back with a return). */
function fundingLines(fundedPaisa: number, memo: string): PostingLine[] {
  if (fundedPaisa === 0) return [];
  const amount = Math.abs(fundedPaisa);
  return fundedPaisa > 0
    ? [
        { account: "funder_receivable", debitPaisa: amount, memo },
        { account: "promotion_funding_income", creditPaisa: amount, memo },
      ]
    : [
        { account: "promotion_funding_income", debitPaisa: amount, memo },
        { account: "funder_receivable", creditPaisa: amount, memo },
      ];
}

/**
 * A sale return: sales returns and output VAT are debited with the value of what came back; the
 * refund is credited where it went (cash in the till, store credit, the customer's balance,
 * points given back), with the cash rounding on its own account; the goods go back into
 * inventory at the cost they left with.
 */
export function returnLines(ret: {
  readonly amountPaisa: number;
  readonly vatPaisa: number;
  readonly cashPaisa: number;
  readonly cashRoundingPaisa: number;
  readonly storeCreditPaisa: number;
  /** D-169: put back on the gift cards that paid. */
  readonly giftCardPaisa?: number;
  /** D-159: MFS, card and bank money sent back by the original method (out of its clearing). */
  readonly originalMethod?: readonly {
    readonly method: PaymentMethod;
    readonly amountPaisa: number;
  }[];
  readonly creditReductionPaisa: number;
  /** Cash on delivery still due that the customer is no longer asked for (D-122). */
  readonly codReductionPaisa?: number;
  readonly pointsRestoredValuePaisa: number;
  readonly stockValuePaisa: number;
  /** PRC-19 (D-191): the funders' share of the discounts on what came back. */
  readonly fundedPaisa?: number;
}): PostingLine[] {
  const lines: PostingLine[] = [
    {
      account: "sales_returns",
      debitPaisa: subtractPaisa(paisa(ret.amountPaisa), paisa(ret.vatPaisa)),
    },
    { account: "output_vat", debitPaisa: ret.vatPaisa },
    { account: "cash_tills", creditPaisa: ret.cashPaisa },
    { account: "store_credit", creditPaisa: ret.storeCreditPaisa },
    { account: "gift_card_liability", creditPaisa: ret.giftCardPaisa ?? 0 },
    { account: "accounts_receivable", creditPaisa: ret.creditReductionPaisa },
    { account: "cod_receivable", creditPaisa: ret.codReductionPaisa ?? 0 },
    { account: "loyalty_expense", creditPaisa: ret.pointsRestoredValuePaisa },
    ...(ret.originalMethod ?? []).map((refund): PostingLine => ({
      account: PAYMENT_ACCOUNT[refund.method],
      creditPaisa: refund.amountPaisa,
      memo: `Refunded by ${refund.method}`,
    })),
  ];
  if (ret.cashRoundingPaisa < 0)
    lines.push({ account: "cash_rounding", creditPaisa: -ret.cashRoundingPaisa });
  if (ret.cashRoundingPaisa > 0)
    lines.push({ account: "cash_rounding", debitPaisa: ret.cashRoundingPaisa });
  if (ret.stockValuePaisa > 0) {
    lines.push({ account: "inventory", debitPaisa: ret.stockValuePaisa, memo: "Goods returned" });
    lines.push({ account: "cogs", creditPaisa: ret.stockValuePaisa, memo: "Goods returned" });
  }
  lines.push(...fundingLines(-(ret.fundedPaisa ?? 0), "Promotion funding given back"));
  return lines;
}

/** A goods receipt: inventory at its landed cost, input VAT for the rest, the bill owed. */
export function goodsReceiptLines(receipt: {
  readonly totalPaisa: number;
  readonly stockValuePaisa: number;
}): PostingLine[] {
  return [
    { account: "inventory", debitPaisa: receipt.stockValuePaisa },
    {
      account: "input_vat",
      debitPaisa: subtractPaisa(paisa(receipt.totalPaisa), paisa(receipt.stockValuePaisa)),
    },
    { account: "accounts_payable", creditPaisa: receipt.totalPaisa },
  ];
}

/**
 * SRM-09 (D-137): consignment goods come into inventory against what is owed for them once
 * used up or sent back; nothing is owed on the supplier ledger yet.
 */
export function consignmentReceiptLines(stockValuePaisa: number): PostingLine[] {
  return [
    { account: "inventory", debitPaisa: stockValuePaisa },
    { account: "consignment_payable", creditPaisa: stockValuePaisa },
  ];
}

/**
 * SRM-09: unsold consignment goods sent back. 2150 is cleared at the batches' costs; inventory
 * gives up what it carried them at; the difference is a cost variance in COGS.
 */
export function consignmentReturnLines(ret: {
  readonly batchValuePaisa: number;
  readonly stockValuePaisa: number;
}): PostingLine[] {
  const variance = subtractPaisa(paisa(ret.batchValuePaisa), paisa(ret.stockValuePaisa));
  return [
    { account: "consignment_payable", debitPaisa: ret.batchValuePaisa },
    { account: "inventory", creditPaisa: ret.stockValuePaisa },
    variance >= 0
      ? { account: "cogs", creditPaisa: variance, memo: "Consignment cost variance" }
      : { account: "cogs", debitPaisa: -variance, memo: "Consignment cost variance" },
  ];
}

/**
 * A purchase return: the supplier owes back the bill price; the goods leave inventory at the cost
 * they were carried at; the difference is a purchase price variance in COGS (D-098).
 */
export function purchaseReturnLines(ret: {
  readonly totalPaisa: number;
  readonly stockValuePaisa: number;
  /** The claimed input VAT given back (VAT-05, D-104); 0 when the receipt's VAT was not claimed. */
  readonly inputVatPaisa?: number;
}): PostingLine[] {
  const inputVat = paisa(ret.inputVatPaisa ?? 0);
  const variance = subtractPaisa(
    subtractPaisa(paisa(ret.totalPaisa), paisa(ret.stockValuePaisa)),
    inputVat,
  );
  return [
    { account: "accounts_payable", debitPaisa: ret.totalPaisa },
    { account: "inventory", creditPaisa: ret.stockValuePaisa },
    { account: "input_vat", creditPaisa: inputVat },
    variance >= 0
      ? { account: "cogs", creditPaisa: variance, memo: "Purchase price variance" }
      : { account: "cogs", debitPaisa: -variance, memo: "Purchase price variance" },
  ];
}

/**
 * Stock that leaves or enters the books without a sale or a bill (adjustments, destructions, stock
 * counts, opening stock): the net value moves between inventory and `counterAccount` — shrinkage
 * for losses and finds, drawings for the owner's own use, capital for opening stock.
 */
export function stockValueLines(input: {
  readonly valueOutPaisa: number;
  readonly valueInPaisa: number;
  readonly counterAccount: SystemAccountKey;
  readonly memo?: string;
}): PostingLine[] {
  const net = subtractPaisa(paisa(input.valueInPaisa), paisa(input.valueOutPaisa));
  if (net === 0) return [];
  const memo = input.memo ?? null;
  return net > 0
    ? [
        { account: "inventory", debitPaisa: net, memo },
        { account: input.counterAccount, creditPaisa: net, memo },
      ]
    : [
        { account: input.counterAccount, debitPaisa: -net, memo },
        { account: "inventory", creditPaisa: -net, memo },
      ];
}
