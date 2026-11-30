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
  bank_points: "card_clearing",
  bank: "bank",
  credit: "accounts_receivable",
  points: "loyalty_expense",
  store_credit: "store_credit",
  gift_card: "store_credit",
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
}): PostingLine[] {
  const taken = byAccount(
    sale.payments.map((payment) => ({
      account: PAYMENT_ACCOUNT[payment.method],
      amountPaisa: payment.amountPaisa,
    })),
  );
  const cash = taken.get("cash_tills") ?? 0;
  if (cash > 0 || sale.changePaisa > 0) {
    taken.set("cash_tills", subtractPaisa(paisa(cash), paisa(sale.changePaisa)));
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
  return lines;
}
