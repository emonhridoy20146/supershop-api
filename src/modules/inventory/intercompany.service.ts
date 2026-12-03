/**
 * D-159 (Q-ORG13): inter-company sales. A transfer between branches of different legal entities
 * is a sale from the sending entity to the receiving one. At dispatch the seller issues its
 * Mushak-6.3 (`intercompany_invoice`) and books the sale (inter-company receivable, sales, output
 * VAT, cost of sales); the buyer books the purchase in transit (inventory at the price, input VAT
 * when it can claim it, inter-company payable). Risk passes at dispatch: what arrives short is the
 * buyer's transit loss, as for any transfer. The buyer pays through settlements.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  formatBDT,
  lineAmount,
  milliQty,
  paisa,
  percentOf,
  proratePaisa,
  subtractPaisa,
  type IntercompanyPartyDto,
  type IntercompanySaleDto,
  type Paisa,
  type settleIntercompanyBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { entityRefs } from "../org/legal-entities.repository";
import { issueNumber } from "../org/number-series.service";
import { sellerIdentities, type SellerIdentity } from "../org/seller-identity";
import { getSetting } from "../org/settings.service";
import { payOut, usableAccount } from "../payments/cash-out";
import { declaredPriceProblems } from "../vat/vat-coefficients.service";
import { today, userRefs } from "./doc-support";
import * as repository from "./intercompany.repository";
import { isBranchVisible } from "./scope";
import * as transfersRepository from "./transfers.repository";
import type { TransferItemBatchRow, TransferItemRow, TransferRow } from "./transfers.repository";

const SETTLEMENT_REF = "intercompany_settlement";

export function isIntercompany(transfer: Pick<TransferRow, "sellerEntityId">): boolean {
  return transfer.sellerEntityId !== null;
}

function party(identity: SellerIdentity | undefined, code: string): IntercompanyPartyDto {
  if (!identity) throw notFound("Legal entity");
  return {
    id: identity.legalEntityId,
    code,
    name: identity.name,
    bin: identity.bin,
    vatRegistered: identity.vatRegistered,
  };
}

/**
 * Prices the dispatched lines, issues the seller's invoice and posts both sides. `prices` holds
 * the prices given at dispatch (by line id); a line without one keeps its requested price, else
 * the sender's average cost plus `inventory.interCompanyMarkupBp`.
 */
export async function dispatch(
  tx: Tx,
  context: AuthedContext,
  input: {
    readonly transfer: TransferRow;
    readonly prices: ReadonlyMap<string, number | null | undefined>;
    readonly businessDate: string;
    /** What the goods cost the seller (average cost at dispatch). */
    readonly costPaisa: Paisa;
  },
): Promise<{ invoiceNo: string }> {
  const { transfer, businessDate } = input;
  const items = (await transfersRepository.itemsOf(tx, [transfer.id])).filter(
    (item) => (item.dispatchedMilli ?? 0) > 0,
  );
  const identities = await sellerIdentities(tx, [transfer.fromBranchId, transfer.toBranchId]);
  const seller = identities.get(transfer.fromBranchId);
  const buyer = identities.get(transfer.toBranchId);
  if (!seller || !buyer) throw notFound("Legal entity");
  const [markupBp, belowDeclared, facts] = await Promise.all([
    getSetting("inventory.interCompanyMarkupBp", transfer.fromBranchId, tx),
    getSetting("sales.belowDeclaredPrice", undefined, tx),
    repository.vatFactsOf(
      tx,
      items.map((item) => item.variantId),
    ),
  ]);
  // The buyer claims the VAT when both are registered and the invoice carries the seller's BIN.
  const claimable = seller.vatRegistered && buyer.vatRegistered && seller.bin !== null;
  let taxable = paisa(0);
  let vat = paisa(0);
  let buyerTotal = paisa(0);
  for (const item of items) {
    const dispatched = milliQty(item.dispatchedMilli ?? 0);
    const cost = paisa(item.unitCostPaisa ?? 0);
    const unitPrice = paisa(
      input.prices.get(item.id) ?? item.unitPricePaisa ?? addPaisa(cost, percentOf(cost, markupBp)),
    );
    const fact = facts.get(item.variantId);
    const rate = seller.vatRegistered && fact && !fact.vatExempt ? fact.vatRateBp : 0;
    // D-159 (Q-VAT13): never below the seller's Mushak-4.3 declared price.
    if (belowDeclared === "refuse") {
      const [problem] = await declaredPriceProblems(tx, {
        variantId: item.variantId,
        branchId: transfer.fromBranchId,
        priceGroupId: null,
        pricePaisa: addPaisa(unitPrice, percentOf(unitPrice, fact?.vatRateBp ?? 0)),
        date: businessDate,
      });
      if (problem) {
        throw ruleError(
          BUSINESS_RULES.PRICE_BELOW_DECLARED,
          `Line ${item.lineNo}: ${formatBDT(unitPrice)} is below the Mushak-4.3 declared price ${formatBDT(paisa(problem.declaredUnitPricePaisa))} (excluding VAT)`,
          { field: `lines.${item.lineNo - 1}.unitPricePaisa`, declarations: [problem] },
        );
      }
    }
    const net = lineAmount(unitPrice, dispatched);
    const lineVat = percentOf(net, rate);
    const buyerValue = claimable ? net : addPaisa(net, lineVat);
    await repository.setItemSale(tx, item.id, {
      unitPricePaisa: unitPrice,
      vatRateBp: rate,
      netPaisa: net,
      vatPaisa: lineVat,
      buyerValuePaisa: buyerValue,
    });
    taxable = addPaisa(taxable, net);
    vat = addPaisa(vat, lineVat);
    buyerTotal = addPaisa(buyerTotal, buyerValue);
  }
  const total = addPaisa(taxable, vat);
  const invoiceNo = await issueNumber(tx, {
    branchId: transfer.fromBranchId,
    docType: "intercompany_invoice",
    businessDate,
  });
  if (total > 0 || input.costPaisa > 0) {
    await posting.post(tx, context, {
      sourceType: "intercompany_sale",
      sourceId: transfer.id,
      businessDate,
      branchId: transfer.fromBranchId,
      memo: `Inter-company sale ${invoiceNo} to ${buyer.name}`,
      lines: [
        { account: "intercompany_receivable", debitPaisa: total },
        { account: "intercompany_sales", creditPaisa: taxable },
        { account: "output_vat", creditPaisa: vat },
        { account: "cogs", debitPaisa: input.costPaisa },
        { account: "inventory", creditPaisa: input.costPaisa },
      ],
    });
  }
  if (total > 0) {
    // The buyer's goods in transit (no branch) until received, as for any transfer.
    await posting.post(tx, context, {
      sourceType: "transfer_dispatch",
      sourceId: transfer.id,
      businessDate,
      branchId: transfer.toBranchId,
      memo: `Inter-company purchase ${invoiceNo} from ${seller.name}`,
      lines: [
        { account: "inventory", debitPaisa: buyerTotal, branchId: null, memo: "In transit" },
        { account: "input_vat", debitPaisa: claimable ? vat : 0 },
        { account: "intercompany_payable", creditPaisa: total },
      ],
    });
  }
  await transfersRepository.updateTransfer(tx, transfer.id, {
    invoiceNo,
    taxablePaisa: taxable,
    vatPaisa: vat,
    totalPaisa: total,
    vatClaimable: claimable,
  });
  return { invoiceNo };
}

/** What each received part of an inter-company line is worth to the buyer (shares of the line). */
export function partValues(
  item: TransferItemRow,
  parts: readonly TransferItemBatchRow[],
): Map<string, Paisa> {
  const values = new Map<string, Paisa>();
  const whole = item.dispatchedMilli ?? 0;
  const lineValue = paisa(item.buyerValuePaisa ?? 0);
  let given = paisa(0);
  parts.forEach((part, index) => {
    const value =
      index === parts.length - 1
        ? subtractPaisa(lineValue, given)
        : proratePaisa(lineValue, part.qtyMilli, whole);
    values.set(part.id, value);
    given = addPaisa(given, value);
  });
  return values;
}

/** The value the buyer holds in transit: the lines' buyer values. */
export function inTransitValue(items: readonly TransferItemRow[]): Paisa {
  return addPaisa(paisa(0), ...items.map((item) => paisa(item.buyerValuePaisa ?? 0)));
}

/** The sale side of inter-company transfers, for their DTOs. */
export async function salesOf(
  database: DbOrTx,
  rows: readonly TransferRow[],
): Promise<Map<string, IntercompanySaleDto>> {
  const sales = rows.filter(isIntercompany);
  if (sales.length === 0) return new Map();
  const [identities, codes, settlements] = await Promise.all([
    sellerIdentities(
      database,
      sales.flatMap((row) => [row.fromBranchId, row.toBranchId]),
    ),
    entityCodes(
      database,
      sales.flatMap((row) => [row.sellerEntityId ?? "", row.buyerEntityId ?? ""]),
    ),
    repository.settlementsOf(
      database,
      sales.map((row) => row.id),
    ),
  ]);
  const users = await userRefs(
    database,
    settlements.map((row) => row.createdBy),
  );
  return new Map(
    sales.map((row) => {
      const own = settlements.filter((settlement) => settlement.transferId === row.id);
      const settled = addPaisa(paisa(0), ...own.map((settlement) => paisa(settlement.amountPaisa)));
      const total = paisa(row.totalPaisa ?? 0);
      return [
        row.id,
        {
          seller: party(
            identities.get(row.fromBranchId),
            codes.get(row.sellerEntityId ?? "") ?? "",
          ),
          buyer: party(identities.get(row.toBranchId), codes.get(row.buyerEntityId ?? "") ?? ""),
          invoiceNo: row.invoiceNo,
          invoiceDate: row.invoiceNo ? row.dispatchDate : null,
          taxablePaisa: row.taxablePaisa ?? 0,
          vatPaisa: row.vatPaisa ?? 0,
          totalPaisa: total,
          vatClaimable: row.vatClaimable ?? false,
          settledPaisa: settled,
          outstandingPaisa: subtractPaisa(total, settled),
          settlements: own.map((settlement) => ({
            id: settlement.id,
            amountPaisa: settlement.amountPaisa,
            businessDate: settlement.businessDate,
            reference: settlement.reference,
            createdBy: users(settlement.createdBy),
            createdAt: settlement.createdAt.toISOString(),
          })),
        },
      ];
    }),
  );
}

async function entityCodes(database: DbOrTx, ids: readonly string[]) {
  const refs = await entityRefs(
    database,
    ids.filter((id) => id !== ""),
  );
  return new Map([...refs].map(([id, ref]) => [id, ref.code]));
}

/**
 * The buying entity pays the selling entity: out of a buyer branch account into a seller branch
 * account, clearing the payable and the receivable. Idempotent by `id`; never above what is owed.
 */
export async function settle(
  context: AuthedContext,
  transferId: string,
  body: z.output<typeof settleIntercompanyBodySchema>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const done = await repository.findSettlement(tx, body.id);
    if (done) {
      if (done.transferId !== transferId) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different settlement has this id");
      }
      return;
    }
    const transfer = await transfersRepository.lockTransfer(tx, transferId);
    if (
      !transfer ||
      !(
        isBranchVisible(context, transfer.fromBranchId) ||
        isBranchVisible(context, transfer.toBranchId)
      )
    ) {
      throw notFound("Transfer");
    }
    if (
      !isBranchVisible(context, transfer.fromBranchId) ||
      !isBranchVisible(context, transfer.toBranchId)
    ) {
      throw forbidden("Settling needs access to both the selling and the buying branch");
    }
    if (!isIntercompany(transfer) || transfer.invoiceNo === null) {
      throw ruleError(
        BUSINESS_RULES.INTERCOMPANY_SETTLEMENT,
        "Only a dispatched sale between legal entities is settled",
        { status: transfer.status },
      );
    }
    const settled = await repository.settledOf(tx, transferId);
    const outstanding = subtractPaisa(paisa(transfer.totalPaisa ?? 0), paisa(settled));
    if (body.amountPaisa > outstanding) {
      throw ruleError(
        BUSINESS_RULES.INTERCOMPANY_SETTLEMENT,
        `Only ${formatBDT(outstanding)} is still owed on ${transfer.invoiceNo}`,
        { field: "amountPaisa", outstandingPaisa: outstanding },
      );
    }
    const from = await usableAccount(tx, body.fromCashAccountId, transfer.toBranchId, {
      allowTill: false,
    });
    const to = await usableAccount(tx, body.toCashAccountId, transfer.fromBranchId, {
      allowTill: false,
    });
    const reason = `Inter-company settlement of ${transfer.invoiceNo}`;
    await payOut(tx, {
      account: from,
      branchId: transfer.toBranchId,
      amountPaisa: body.amountPaisa,
      actorId: context.actor.id,
      refType: SETTLEMENT_REF,
      refId: body.id,
      reason,
    });
    const businessDate = today();
    const journalEntryId = await posting.post(tx, context, {
      sourceType: SETTLEMENT_REF,
      sourceId: body.id,
      businessDate,
      branchId: transfer.toBranchId,
      memo: reason,
      lines: [
        { account: "intercompany_payable", debitPaisa: body.amountPaisa },
        { account: { id: from.ledgerAccountId }, creditPaisa: body.amountPaisa },
        {
          account: { id: to.ledgerAccountId },
          debitPaisa: body.amountPaisa,
          branchId: transfer.fromBranchId,
        },
        {
          account: "intercompany_receivable",
          creditPaisa: body.amountPaisa,
          branchId: transfer.fromBranchId,
        },
      ],
    });
    await repository.insertSettlement(tx, {
      id: body.id,
      transferId,
      branchId: transfer.toBranchId,
      sellerBranchId: transfer.fromBranchId,
      amountPaisa: body.amountPaisa,
      businessDate,
      fromCashAccountId: from.id,
      toCashAccountId: to.id,
      reference: body.reference,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "transfer.intercompany_settled",
      entityType: "transfer",
      entityId: transferId,
      branchId: transfer.toBranchId,
      after: {
        invoiceNo: transfer.invoiceNo,
        amountPaisa: body.amountPaisa,
        outstandingPaisa: subtractPaisa(outstanding, paisa(body.amountPaisa)),
        fromCashAccountId: from.id,
        toCashAccountId: to.id,
        reference: body.reference,
      },
    });
  });
}
