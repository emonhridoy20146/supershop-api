/**
 * APP-05 (D-261): the signed-in customer's own points history and credit statement, for the
 * app. Only the caller's own records; staff notes and who made an entry are not shown.
 */
import type { CustomerStatementDto, StorePointsEntryDto } from "@supershop/shared";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import * as reports from "../credit/credit-reports.service";
import * as pointsRepository from "../customers/points.repository";
import * as accountRepository from "./account.repository";
import { customerOf } from "./checkout.service";

export async function pointsHistory(
  context: AuthedContext,
  query: { page: number; pageSize: number },
): Promise<{ rows: StorePointsEntryDto[]; total: number }> {
  const customerId = await customerOf(context);
  const { rows: found, total } = await pointsRepository.listEntries(
    db,
    customerId,
    {},
    { page: query.page, pageSize: query.pageSize, sort: { direction: "desc" } },
  );
  const rows = found.map((row) => row.entry);
  const saleIds = rows.flatMap((row) =>
    (row.refType === "sale" || row.refType === "sale_void") && row.refId ? [row.refId] : [],
  );
  const returnIds = rows.flatMap((row) =>
    row.refType === "sale_return" && row.refId ? [row.refId] : [],
  );
  const [bills, returns] = await Promise.all([
    accountRepository.saleNumbers(db, saleIds),
    accountRepository.returnNumbers(db, returnIds),
  ]);
  return {
    total,
    rows: rows.map((row): StorePointsEntryDto => {
      let source: StorePointsEntryDto["source"] = null;
      if ((row.refType === "sale" || row.refType === "sale_void") && row.refId) {
        const bill = bills.get(row.refId);
        // A bill packed from an online order is known to the customer by the order's number.
        if (bill)
          source = bill.orderNo
            ? { type: "order", number: bill.orderNo }
            : { type: "sale", number: bill.invoiceNo };
      } else if (row.refType === "sale_return" && row.refId) {
        const number = returns.get(row.refId);
        if (number) source = { type: "return", number };
      }
      return {
        id: row.id,
        kind: row.type,
        points: row.points,
        balanceAfter: row.balanceAfter,
        date: row.businessDate,
        expiresOn: row.expiresOn,
        source,
      };
    }),
  };
}

/** The same statement staff print (CRD-09), for the caller's own credit account only. */
export async function creditStatement(
  context: AuthedContext,
  query: { from?: string | undefined; to?: string | undefined },
): Promise<CustomerStatementDto> {
  return reports.statement(null, await customerOf(context), query);
}
