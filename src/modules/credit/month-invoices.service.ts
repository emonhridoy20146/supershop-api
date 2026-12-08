/**
 * CRD-23 (D-199): the monthly consolidated invoice. For a month that has ended, one document per
 * credit customer lists the month's credit sales with their own tax invoice (Mushak-6.3) numbers,
 * the VAT by rate, the customer ledger over the month, and is due `termsDays` after it is issued.
 * Issued once (a second issue for the month is refused), never changed. The monthly job issues it
 * on the 1st for the account types in `credit.monthInvoiceAccountTypes`.
 */
import {
  addBusinessDays,
  addMonths,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  paisa,
  subtractPaisa,
  type CreditMonthInvoiceDto,
  type CreditMonthInvoiceRunDto,
  type createCreditMonthInvoiceBodySchema,
  type creditMonthInvoiceListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { creditMonthInvoices } from "../../db/schema";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import * as repository from "./month-invoices.repository";
import type { MonthInvoiceRow } from "./month-invoices.repository";

/** `YYYY-MM` is the first seven characters of a `YYYY-MM-DD` date. */
const YEAR_MONTH_LENGTH = 7;

function monthRange(period: string): { from: string; to: string } {
  const from = `${period}-01`;
  return { from, to: addBusinessDays(addMonths(from, 1), -1) };
}

async function dto(row: MonthInvoiceRow): Promise<CreditMonthInvoiceDto> {
  const [sales, [customer]] = await Promise.all([
    repository.salesOf(db, row.id),
    repository.customerRefs(db, [row.customerId]),
  ]);
  const branches = await branchRefs(
    db,
    sales.map((sale) => sale.branchId),
  );
  return {
    id: row.id,
    number: row.number,
    period: row.period,
    from: row.fromDate,
    to: row.toDate,
    issuedOn: row.issuedOn,
    dueDate: row.dueDate,
    customer: {
      id: row.customerId,
      code: customer?.code ?? "",
      name: customer?.name ?? "",
      bin: customer?.bin ?? null,
      accountType: row.accountType,
    },
    sales: sales.map((sale) => ({
      saleId: sale.saleId,
      invoiceNo: sale.invoiceNo,
      businessDate: sale.businessDate,
      branch: branches.get(sale.branchId) ?? { id: sale.branchId, name: "" },
      netPaisa: sale.netPaisa,
      vatPaisa: sale.vatPaisa,
      totalPaisa: sale.totalPaisa,
      creditPaisa: sale.creditPaisa,
    })),
    vatByRate: row.vatByRate,
    totals: {
      netPaisa: row.netPaisa,
      vatPaisa: row.vatPaisa,
      totalPaisa: row.totalPaisa,
      creditPaisa: row.creditPaisa,
    },
    account: {
      openingBalancePaisa: row.openingBalancePaisa,
      salesPaisa: row.salesPaisa,
      returnsPaisa: row.returnsPaisa,
      paymentsPaisa: row.paymentsPaisa,
      otherPaisa: row.otherPaisa,
      closingBalancePaisa: row.closingBalancePaisa,
    },
    createdAt: row.createdAt.toISOString(),
  };
}

export async function get(_context: AuthedContext, id: string): Promise<CreditMonthInvoiceDto> {
  const row = await repository.findInvoice(db, id);
  if (!row) throw notFound("Monthly invoice");
  return dto(row);
}

export async function list(
  _context: AuthedContext,
  query: z.output<typeof creditMonthInvoiceListQuerySchema>,
): Promise<{ rows: CreditMonthInvoiceDto[]; total: number }> {
  const where: SQL | undefined = and(
    query.customerId ? eq(creditMonthInvoices.customerId, query.customerId) : undefined,
    query.period ? eq(creditMonthInvoices.period, query.period) : undefined,
    query.accountType ? eq(creditMonthInvoices.accountType, query.accountType) : undefined,
  );
  const column =
    query.sort.field === "number" ? creditMonthInvoices.number : creditMonthInvoices.period;
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listInvoices(db, where, direction(column), pageWindow(query));
  return { rows: await Promise.all(result.rows.map(dto)), total: result.total };
}

function sum(values: readonly number[]): number {
  return addPaisa(...values.map((value) => paisa(value)));
}

/**
 * Issues the month's invoice for one customer inside one transaction (number, document, sales,
 * audit). `branchId` numbers it: the caller's branch, or the customer's home branch for the job.
 */
async function issueFor(
  context: RequestContext,
  input: {
    readonly id: string;
    readonly customerId: string;
    readonly period: string;
    readonly branchId: string | null;
    readonly createdBy: string | null;
  },
  now: Date,
): Promise<MonthInvoiceRow> {
  const today = businessDateOf(now);
  if (input.period >= today.slice(0, YEAR_MONTH_LENGTH)) {
    throw ruleError(
      BUSINESS_RULES.CREDIT_MONTH_INVOICE_INVALID,
      "A monthly invoice is issued after the month has ended",
      { period: input.period },
    );
  }
  const { from, to } = monthRange(input.period);
  return db.transaction(async (tx) => {
    const account = await repository.lockAccount(tx, input.customerId);
    if (!account) throw notFound("Credit account");
    if (await repository.findByPeriod(tx, input.customerId, input.period)) {
      throw duplicateError("period", "This month's invoice was already issued for the customer");
    }
    const sales = await repository.monthSales(tx, input.customerId, from, to);
    const firstSale = sales[0];
    if (!firstSale) {
      throw ruleError(
        BUSINESS_RULES.CREDIT_MONTH_INVOICE_INVALID,
        "The customer bought nothing on credit that month",
        { period: input.period },
      );
    }
    const branchId = input.branchId ?? account.homeBranchId ?? firstSale.branchId;
    const [vatByRate, ledger] = await Promise.all([
      repository.vatByRate(
        tx,
        sales.map((sale) => sale.saleId),
      ),
      repository.ledgerOfMonth(tx, input.customerId, from, to),
    ]);
    const closing = subtractPaisa(
      addPaisa(
        paisa(ledger.openingBalancePaisa),
        paisa(ledger.salesPaisa),
        paisa(ledger.otherPaisa),
      ),
      addPaisa(paisa(ledger.returnsPaisa), paisa(ledger.paymentsPaisa)),
    );
    const number = await issueNumber(tx, {
      branchId,
      docType: "credit_month_invoice",
      businessDate: today,
    });
    const row = {
      id: input.id,
      customerId: input.customerId,
      branchId,
      period: input.period,
      number,
      fromDate: from,
      toDate: to,
      issuedOn: today,
      dueDate: addBusinessDays(today, account.termsDays),
      accountType: account.accountType,
      netPaisa: sum(sales.map((sale) => sale.netPaisa)),
      vatPaisa: sum(sales.map((sale) => sale.vatPaisa)),
      totalPaisa: sum(sales.map((sale) => sale.totalPaisa)),
      creditPaisa: sum(sales.map((sale) => sale.creditPaisa)),
      ...ledger,
      closingBalancePaisa: closing,
      vatByRate,
      createdBy: input.createdBy,
    };
    await repository.insertInvoice(
      tx,
      row,
      sales.map((sale) => ({ id: newId(), invoiceId: input.id, ...sale })),
    );
    await audit.record(tx, context, {
      action: "credit_month_invoice.issued",
      entityType: "credit_month_invoice",
      entityId: input.id,
      branchId,
      after: {
        number,
        customerId: input.customerId,
        period: input.period,
        sales: sales.length,
        totalPaisa: row.totalPaisa,
        creditPaisa: row.creditPaisa,
      },
    });
    const stored = await repository.findInvoice(tx, input.id);
    if (!stored) throw notFound("Monthly invoice");
    return stored;
  });
}

export async function issue(
  context: AuthedContext,
  body: z.output<typeof createCreditMonthInvoiceBodySchema>,
  now = new Date(),
): Promise<{ invoice: CreditMonthInvoiceDto; created: boolean }> {
  const existing = await repository.findInvoice(db, body.id);
  if (existing) {
    if (existing.customerId !== body.customerId || existing.period !== body.period) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different invoice already has this id");
    }
    return { invoice: await dto(existing), created: false };
  }
  if (context.branchId) assertBranchInScope(context, context.branchId);
  const row = await issueFor(
    context,
    { ...body, branchId: context.branchId, createdBy: context.actor.id },
    now,
  );
  return { invoice: await dto(row), created: true };
}

/** The job: last month's invoice for every account of the chosen types that bought on credit. */
export async function issueLastMonth(
  context: RequestContext,
  now = new Date(),
): Promise<CreditMonthInvoiceRunDto> {
  const thisMonth = `${businessDateOf(now).slice(0, YEAR_MONTH_LENGTH)}-01`;
  const period = addMonths(thisMonth, -1).slice(0, YEAR_MONTH_LENGTH);
  const { from, to } = monthRange(period);
  const types = await getSetting("credit.monthInvoiceAccountTypes");
  const customerIds = await repository.dueAccounts(db, types, period, from, to);
  const issued = await customerIds.reduce(async (previous, customerId) => {
    const count = await previous;
    await issueFor(
      context,
      { id: newId(), customerId, period, branchId: null, createdBy: null },
      now,
    );
    return count + 1;
  }, Promise.resolve(0));
  return { period, issued };
}
