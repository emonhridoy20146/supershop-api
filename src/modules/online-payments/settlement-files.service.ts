/**
 * PAY-11 (D-203): the Bangla QR acquirer's side of settlements.
 *
 * - The acquirer's daily settlement file (CSV or XLSX) is read into a draft settlement: one line
 *   per row, columns found by their header, a refund or chargeback row taken as a debit. The
 *   draft is then matched and posted like any settlement (PAY-07).
 * - The outlet set-up lists each branch's merchant account and sub-merchant id, with what the
 *   acquirer would refuse: a shared account without a sub-merchant id, or two outlets with one.
 */
import {
  addPaisa,
  MAX_BANK_STATEMENT_ROWS,
  paisa,
  parseStatementAmount,
  subtractPaisa,
  type BanglaQrSetupDto,
  type GatewaySettlementDto,
  type importGatewaySettlementBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { activeBranchesOf } from "../auth/auth.repository";
import { detectFormat, readTable, type Table } from "../imports/tabular";
import { getSetting } from "../org/settings.service";
import * as settingsRepository from "../org/settings.repository";
import * as cashAccountsRepository from "../payments/cash-accounts.repository";
import { isEnabled } from "../platform/feature-flags.service";
import * as settlements from "./settlements.service";

/** Header names acquirers use, compared in lower case without punctuation. */
const COLUMNS = {
  transactionId: [
    "transaction id",
    "transaction",
    "trx id",
    "trxid",
    "txn id",
    "txn ref",
    "transaction reference",
    "rrn",
    "reference",
    "case reference",
  ],
  amount: ["amount", "transaction amount", "txn amount", "gross amount", "gross"],
  fee: ["fee", "fees", "mdr", "mdr amount", "charge", "charges", "commission"],
  outlet: [
    "sub merchant id",
    "submerchant id",
    "sub merchant",
    "outlet id",
    "outlet",
    "store id",
    "store label",
  ],
  type: ["type", "transaction type", "txn type", "dr cr", "drcr"],
} as const;

/**
 * Row types that are money taken back. Matches "Refund", "CHARGEBACK", "reversal", "Dr"; rejects
 * "Purchase", "Credit".
 * https://regex101.com/?regex=%5E(refund%7Cchargeback%7Creversal%7Cdebit%7Cdr)%5Cb&flags=i&testString=Refund%0APurchase
 */
const DEBIT_TYPE = /^(refund|chargeback|reversal|debit|dr)\b/i;

/**
 * Punctuation dropped from a header. Matches "-" in "Sub-Merchant ID" and "/" in "Dr/Cr".
 * https://regex101.com/?regex=%5B.%3A()%2F_-%5D&flags=g&testString=Sub-Merchant%20ID%0ADr%2FCr
 */
const HEADER_PUNCTUATION = /[.:()/_-]/g;
/**
 * Runs of white space. Matches "  " in "Txn  Id".
 * https://regex101.com/?regex=%5Cs%2B&flags=g&testString=Txn%20%20Id
 */
const SPACES = /\s+/g;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the settlement file", [{ path, message }]);
}

function columnsOf(table: Table) {
  const normal = table.header.map((cell) =>
    cell.toLowerCase().replace(HEADER_PUNCTUATION, " ").replace(SPACES, " ").trim(),
  );
  const find = (names: readonly string[]) => {
    const index = normal.findIndex((cell) => names.includes(cell));
    return index < 0 ? null : index;
  };
  const columns = {
    transactionId: find(COLUMNS.transactionId),
    amount: find(COLUMNS.amount),
    fee: find(COLUMNS.fee),
    outlet: find(COLUMNS.outlet),
    type: find(COLUMNS.type),
  };
  if (columns.transactionId === null) {
    throw invalid("file", "The file needs a Transaction ID column");
  }
  if (columns.amount === null) throw invalid("file", "The file needs an Amount column");
  return { ...columns, transactionId: columns.transactionId, amount: columns.amount };
}

const cell = (cells: readonly string[], index: number | null) =>
  index === null ? "" : (cells[index] ?? "").trim();

function amountOf(text: string, rowNo: number, column: string): number {
  try {
    return parseStatementAmount(text) ?? 0;
  } catch {
    throw invalid(`file.row${String(rowNo)}`, `Row ${String(rowNo)}: ${column} is not an amount`);
  }
}

/** The file's rows as settlement lines; every problem names its row. */
export function parseSettlementFile(table: Table) {
  const columns = columnsOf(table);
  return table.rows.map((row) => {
    const transactionId = cell(row.cells, columns.transactionId).toUpperCase();
    if (transactionId === "") {
      throw invalid(
        `file.row${String(row.rowNo)}`,
        `Row ${String(row.rowNo)} has no transaction id`,
      );
    }
    const signed = amountOf(cell(row.cells, columns.amount), row.rowNo, "Amount");
    const amount = Math.abs(signed);
    if (amount === 0) {
      throw invalid(`file.row${String(row.rowNo)}`, `Row ${String(row.rowNo)} has no amount`);
    }
    const debit = signed < 0 || DEBIT_TYPE.test(cell(row.cells, columns.type));
    const fee = Math.abs(amountOf(cell(row.cells, columns.fee), row.rowNo, "Fee"));
    const outlet = cell(row.cells, columns.outlet);
    return {
      transactionId,
      amountPaisa: debit ? -amount : amount,
      feePaisa: fee,
      subMerchantId: outlet === "" ? null : outlet.toUpperCase(),
    };
  });
}

export async function importFile(
  context: AuthedContext,
  body: z.output<typeof importGatewaySettlementBodySchema>,
  bytes: Buffer,
): Promise<{ settlement: GatewaySettlementDto; created: boolean }> {
  const table = await readTable(bytes, detectFormat(bytes), MAX_BANK_STATEMENT_ROWS);
  const lines = parseSettlementFile(table);
  if (lines.length === 0) throw invalid("file", "The file has no rows");
  const cashAccountId =
    body.cashAccountId ??
    (body.provider === "bangla_qr"
      ? await getSetting("payments.banglaQrSettlementAccountId")
      : null);
  if (cashAccountId === null) {
    throw invalid("cashAccountId", "Choose the bank account the money landed in");
  }
  const net = subtractPaisa(
    addPaisa(...lines.map((line) => paisa(line.amountPaisa))),
    addPaisa(...lines.map((line) => paisa(line.feePaisa))),
  );
  if (body.netPaisa !== undefined && body.netPaisa !== net) {
    throw invalid("netPaisa", "The file does not come to the amount the bank received");
  }
  return settlements.create(context, {
    id: body.id,
    provider: body.provider,
    settledOn: body.settledOn,
    reference: body.reference,
    cashAccountId,
    netPaisa: net,
    lines,
    note: body.note,
  });
}

/** Each outlet's Bangla QR merchant set-up, with what the acquirer would refuse. */
export async function setup(context: AuthedContext): Promise<BanglaQrSetupDto> {
  const branches = await activeBranchesOf(db, context.actor.branchIds);
  const accountId = await getSetting("payments.banglaQrSettlementAccountId");
  const account = accountId ? await cashAccountsRepository.findAccount(db, accountId) : undefined;
  const rows = await Promise.all(
    branches.map(async (branch) => ({
      branch,
      merchant: await getSetting("payments.banglaQrMerchant", branch.id),
      ownAccount:
        (await settingsRepository.findSetting(db, "payments.banglaQrMerchant", branch.id)) !==
        undefined,
      dynamicQr: await isEnabled("pos.dynamicBanglaQr", branch.id),
    })),
  );
  const outletKey = (row: (typeof rows)[number]) =>
    row.merchant?.subMerchantId
      ? `${row.merchant.merchantId}/${row.merchant.subMerchantId}`.toUpperCase()
      : null;
  const merchantIdOf = (row: (typeof rows)[number]) => row.merchant?.merchantId.toUpperCase();
  const outlets = rows.map((row) => {
    const problems: string[] = [];
    const sharing = rows.filter(
      (other) => other !== row && other.merchant && merchantIdOf(other) === merchantIdOf(row),
    );
    if (row.merchant && !row.merchant.subMerchantId && sharing.length > 0) {
      problems.push("Shares the merchant account with other outlets but has no sub-merchant id");
    }
    const key = outletKey(row);
    if (key && sharing.some((other) => outletKey(other) === key)) {
      problems.push("Another outlet has the same sub-merchant id");
    }
    if (row.dynamicQr && !row.merchant) {
      problems.push("Dynamic QR is on but no merchant account is set");
    }
    return {
      branch: { id: row.branch.id, code: row.branch.code, name: row.branch.name },
      merchant: row.merchant,
      ownAccount: row.ownAccount,
      dynamicQr: row.dynamicQr,
      problems,
    };
  });
  return {
    settlementAccount: account ? { id: account.id, name: account.name } : null,
    outlets,
  };
}
