/**
 * CRD-21 (D-198): credit-limit review suggestions. Each account's buying and paying over the last
 * `credit.limitReviewMonths` months goes through the shared `suggestCreditLimit`; nothing changes
 * by itself — a person applies a suggestion through the ordinary limit change.
 */
import {
  addMonths,
  businessDateOf,
  suggestCreditLimit,
  type CreditLimitReviewDto,
  type creditLimitReviewQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import * as repository from "./limit-review.repository";
import type { ReviewFactsRow } from "./limit-review.repository";

async function window(now: Date): Promise<{ from: string; to: string }> {
  const months = await getSetting("credit.limitReviewMonths");
  const to = businessDateOf(now);
  return { from: addMonths(to, -months), to };
}

function dto(row: ReviewFactsRow, range: { from: string; to: string }): CreditLimitReviewDto {
  const { customerId, code, name, ...facts } = row;
  return {
    ...suggestCreditLimit(facts),
    customer: { id: customerId, code, name },
    limitPaisa: row.limitPaisa,
    ...range,
    facts,
  };
}

/** The accounts whose limit should change (or only raises or lowers), in the caller's branches. */
export async function list(
  context: AuthedContext,
  query: z.output<typeof creditLimitReviewQuerySchema>,
  now = new Date(),
): Promise<{ rows: CreditLimitReviewDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const range = await window(now);
  const facts = await repository.reviewFacts(db, {
    ...range,
    branches: listBranchScope(context, query.branchId),
  });
  const wanted = facts
    .map((row) => dto(row, range))
    .filter((row) => (query.action ? row.action === query.action : row.action !== "keep"));
  const sign = query.sort.direction === "asc" ? 1 : -1;
  const sorted = [...wanted].sort((a, b) =>
    query.sort.field === "limitPaisa"
      ? sign * (a.limitPaisa - b.limitPaisa)
      : sign * a.customer.name.localeCompare(b.customer.name),
  );
  const start = (query.page - 1) * query.pageSize;
  return { rows: sorted.slice(start, start + query.pageSize), total: sorted.length };
}

/** One account's suggestion (whatever it is, keep included). */
export async function forAccount(
  context: AuthedContext,
  customerId: string,
  now = new Date(),
): Promise<CreditLimitReviewDto> {
  const range = await window(now);
  const [row] = await repository.reviewFacts(db, {
    ...range,
    branches: listBranchScope(context, undefined),
    customerId,
  });
  if (!row) throw notFound("Credit account");
  return dto(row, range);
}
