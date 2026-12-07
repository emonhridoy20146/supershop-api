/**
 * PAY-05: MFS reconciliation. Wallet and Bangla QR takings (sales and customer collections) post
 * to "MFS and QR receipts" (clearing). Matching them to the merchant statement marks them
 * verified and moves their total from clearing into the wallet account the money reached, in one
 * journal entry; what stays unverified is the open list.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  MFS_VERIFY_METHODS,
  paisa,
  type MfsPaymentDto,
  type SortSpec,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import * as cashRepository from "./cash-accounts.repository";
import * as mfsRepository from "./mfs.repository";
import type { MfsRow } from "./mfs.repository";

function keyOf(row: MfsRow): string {
  if (row.source === "sale" && row.soldAt) return `sale:${row.id}:${row.soldAt.toISOString()}`;
  return `${row.source}:${row.id}`;
}

function toDto(row: MfsRow): MfsPaymentDto {
  return {
    key: keyOf(row),
    source: row.source,
    documentId: row.documentId,
    documentNumber: row.documentNumber,
    branch: row.branch,
    method: row.method,
    amountPaisa: row.amountPaisa,
    reference: row.reference,
    at: row.at.toISOString(),
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    verifiedBy: row.verifiedBy,
  };
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"at" | "amountPaisa">;
    branchId?: string | undefined;
    method?: (typeof MFS_VERIFY_METHODS)[number] | undefined;
    status: "unverified" | "verified" | "all";
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: MfsPaymentDto[]; total: number; totalPaisa: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const result = await mfsRepository.listMfs(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { ...result, rows: result.rows.map(toDto) };
}

interface ParsedKeys {
  readonly sales: { id: string; soldAt: Date }[];
  readonly collections: string[];
  /** D-169: gift card sales and wallet top-ups. */
  readonly storedValue: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseKeys(keys: readonly string[]): ParsedKeys {
  const parsed: ParsedKeys = { sales: [], collections: [], storedValue: [] };
  keys.forEach((key, index) => {
    const [source, id, ...rest] = key.split(":");
    const soldAt = rest.join(":");
    if (source === "sale" && id && UUID.test(id) && !Number.isNaN(Date.parse(soldAt))) {
      parsed.sales.push({ id, soldAt: new Date(soldAt) });
    } else if (source === "customer_payment" && id && UUID.test(id) && rest.length === 0) {
      parsed.collections.push(id);
    } else if (source === "stored_value" && id && UUID.test(id) && rest.length === 0) {
      parsed.storedValue.push(id);
    } else {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: `keys.${index}`, message: "Not a payment key" },
      ]);
    }
  });
  return parsed;
}

export async function verify(
  context: AuthedContext,
  body: { readonly cashAccountId: string; readonly keys: readonly string[] },
): Promise<{ verified: number; amountPaisa: number }> {
  const parsed = parseKeys(body.keys);
  const verifyMethods: ReadonlySet<string> = new Set(MFS_VERIFY_METHODS);
  return db.transaction(async (tx) => {
    const salePayments = await mfsRepository.lockSalePayments(tx, parsed.sales);
    const collections = await mfsRepository.lockCustomerPayments(tx, parsed.collections);
    const storedValue = await mfsRepository.lockStoredValue(tx, parsed.storedValue);
    if (
      salePayments.length !== parsed.sales.length ||
      collections.length !== parsed.collections.length ||
      storedValue.length !== parsed.storedValue.length
    ) {
      throw notFound("Payment");
    }
    const items = [
      ...salePayments.map(({ payment, branchId }) => ({ ...payment, branchId })),
      ...collections,
      ...storedValue.map((doc) => ({ ...doc, method: doc.method ?? "none" })),
    ];
    const branchIds = new Set(items.map((item) => item.branchId));
    for (const item of items) {
      if (!isBranchVisible(context, item.branchId)) throw notFound("Payment");
      if (!verifyMethods.has(item.method)) {
        throw ruleError(
          BUSINESS_RULES.MFS_VERIFY_INVALID,
          "Only wallet and QR payments are verified",
          {
            id: item.id,
          },
        );
      }
      if (item.verifiedAt) {
        throw ruleError(BUSINESS_RULES.MFS_VERIFY_INVALID, "A payment here is verified already", {
          id: item.id,
        });
      }
    }
    const [branchId] = [...branchIds];
    if (!branchId || branchIds.size !== 1) {
      throw ruleError(BUSINESS_RULES.MFS_VERIFY_INVALID, "Verify one branch's payments at a time");
    }
    const account = await cashRepository.findAccount(tx, body.cashAccountId);
    if (!account) throw notFound("Cash account");
    if (
      account.type !== "mfs" ||
      !account.isActive ||
      (account.branchId !== null && account.branchId !== branchId)
    ) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "Choose the wallet account the money reached",
        { field: "cashAccountId" },
      );
    }
    const now = new Date();
    const values = { verifiedAt: now, verifiedBy: context.actor.id };
    await mfsRepository.markSalePaymentsVerified(tx, parsed.sales, values);
    await mfsRepository.markCustomerPaymentsVerified(tx, parsed.collections, values);
    await mfsRepository.markStoredValueVerified(tx, parsed.storedValue, values);
    const amountPaisa = addPaisa(...items.map((item) => paisa(item.amountPaisa)));
    const batchId = newId();
    await posting.post(tx, context, {
      sourceType: "mfs_verification",
      sourceId: batchId,
      businessDate: businessDateOf(now),
      branchId,
      memo: `${items.length} MFS payments verified into ${account.name}`,
      lines: [
        { account: { id: account.ledgerAccountId }, debitPaisa: amountPaisa },
        { account: "mfs_clearing", creditPaisa: amountPaisa },
      ],
    });
    await audit.record(tx, context, {
      action: "mfs.verified",
      entityType: "cash_account",
      entityId: account.id,
      branchId,
      after: { batchId, count: items.length, amountPaisa, keys: body.keys },
    });
    return { verified: items.length, amountPaisa };
  });
}
