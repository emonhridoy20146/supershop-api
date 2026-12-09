/**
 * Receipts (task 3.12; POS-08, VAT-02). The receipt of a sale in the Mushak-6.3 layout when the
 * business is VAT-registered: seller name, BIN and registered address (a unit-registered branch
 * prints its own), invoice serial, date and time, every line with quantity, unit price, VAT rate
 * and VAT, and the VAT breakdown. A reprint carries the DUPLICATE mark and is audited. A receipt
 * link (for SMS) opens the receipt without signing in; it leaves out the cashier's name.
 */
import { createHash, randomBytes } from "node:crypto";
import { addPaisa, paisa, type ReceiptDto, type ReceiptLinkDto } from "@supershop/shared";
import { env } from "../../config/env";
import { db, type DbOrTx } from "../../db/client";
import { AppError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as fiscal from "../fiscal/fiscal.service";
import { sendServiceUpdate } from "../messaging/messaging.service";
import { smsMoney } from "../sms/sms.service";
import * as snapshotRepository from "../pos/snapshot.repository";
import * as receiptsRepository from "./receipts.repository";
import * as salesRepository from "./sales.repository";
import { get as getSale } from "./sales.service";
import { receiptSettings } from "../org/settings.service";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function lastFour(reference: string | null): string | null {
  if (reference === null) return null;
  return reference.length <= 4 ? reference : `…${reference.slice(-4)}`;
}

async function build(
  database: DbOrTx,
  saleId: string,
  soldAt: Date,
  options: { readonly duplicate: boolean; readonly publicView: boolean },
): Promise<ReceiptDto> {
  const row = await salesRepository.findSale(database, saleId, soldAt);
  if (!row) throw notFound("Sale");
  const { sale } = row;
  const items = await salesRepository.itemsOf(database, saleId, soldAt);
  const payments = await salesRepository.paymentsOf(database, saleId, soldAt);
  const charges = await salesRepository.chargesOf(database, saleId);
  const branch = await receiptsRepository.branchProfile(database, sale.branchId);
  if (!branch) throw new AppError("INTERNAL", `branch ${sale.branchId} missing`);
  // Before the business profile is filled in (ORG-01), the branch's name heads the receipt.
  const company = (await receiptsRepository.businessProfile(database, sale.branchId)) ?? {
    name: branch.name,
    address: branch.address,
    phone: branch.phone,
    bin: null,
    tradeLicenceNo: null,
  };
  const printCount = await receiptsRepository.reprintCount(database, saleId);
  const unit = branch.vatRegistrationType === "unit";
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
  const layout = await receiptSettings(sale.branchId, database);
  return {
    kind: sale.vatRegistered ? "tax_invoice" : "receipt",
    layout,
    buyer:
      sale.buyerName !== null && sale.buyerAddress !== null
        ? { name: sale.buyerName, address: sale.buyerAddress, bin: sale.buyerBin }
        : null,
    mushak: sale.vatRegistered
      ? {
          form: "Mushak-6.3",
          bin: sale.bin,
          registeredName: company.name,
          registeredAddress: unit
            ? (branch.vatRegisteredAddress ?? branch.address)
            : (company.address ?? branch.address),
        }
      : null,
    business: {
      name: company.name,
      address: company.address,
      phone: company.phone,
      tradeLicenceNo: company.tradeLicenceNo,
    },
    branch: { code: branch.code, name: branch.name, address: branch.address, phone: branch.phone },
    invoiceNo: sale.invoiceNo,
    soldAt: sale.soldAt.toISOString(),
    businessDate: sale.businessDate,
    terminalCode: row.terminalCode,
    cashierName: options.publicView || !layout.showCashier ? null : row.cashierName,
    customer:
      sale.customerId && row.customerCode
        ? { code: row.customerCode, name: row.customerName ?? "", phone: null }
        : null,
    lines: items.map((item) => ({
      lineNo: item.lineNo,
      sku: item.skuSnapshot,
      name: item.nameSnapshot,
      qtyMilli: item.qtyMilli,
      unitPricePaisa: item.unitPricePaisa,
      mrpPaisa: item.mrpPaisa,
      discountPaisa: addPaisa(paisa(item.discountPaisa), paisa(item.billDiscountPaisa)),
      netPaisa: item.netPaisa,
      vatRateBp: item.vatRateBp,
      vatExempt: item.vatExempt,
      vatPaisa: item.vatPaisa,
      isReward: item.isReward,
    })),
    charges: charges.map((charge) => ({
      name: charge.name,
      amountPaisa: charge.amountPaisa,
      type: charge.type,
      vatRateBp: charge.vatRateBp,
      vatPaisa: charge.vatPaisa,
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
    payments: payments.map((payment) => ({
      method: payment.method,
      amountPaisa: payment.amountPaisa,
      reference: lastFour(payment.reference),
      cardLast4: payment.cardLast4 ?? null,
    })),
    savingsPaisa: sale.discountPaisa,
    points:
      layout.showPoints && (sale.pointsEarned > 0 || sale.pointsRedeemed > 0)
        ? { earned: sale.pointsEarned, redeemed: sale.pointsRedeemed }
        : null,
    status: sale.status,
    duplicate: options.duplicate,
    printCount,
    barcode: sale.invoiceNo,
    fiscal: (await fiscal.stampsOf(database, "sale", [saleId])).get(saleId) ?? null,
  };
}

/** The receipt of a sale the reader may see (their own, or `sale.view` in the branch). */
/**
 * docs/08 (D-252): the heading an offline desktop counter prints on its receipts — the same
 * fields `build()` prints, for the branch as it is now (pulled with the counter's meta).
 */
export async function receiptHeader(
  database: DbOrTx,
  branchId: string,
): Promise<Pick<ReceiptDto, "business" | "branch" | "mushak">> {
  const branch = await receiptsRepository.branchProfile(database, branchId);
  if (!branch) throw new AppError("INTERNAL", `branch ${branchId} missing`);
  const company = (await receiptsRepository.businessProfile(database, branchId)) ?? {
    name: branch.name,
    address: branch.address,
    phone: branch.phone,
    bin: null,
    tradeLicenceNo: null,
  };
  const vatRegistered = await snapshotRepository.vatRegistered(database, branchId);
  const unit = branch.vatRegistrationType === "unit";
  return {
    mushak: vatRegistered
      ? {
          form: "Mushak-6.3",
          bin: await salesRepository.branchBin(database, branchId),
          registeredName: company.name,
          registeredAddress: unit
            ? (branch.vatRegisteredAddress ?? branch.address)
            : (company.address ?? branch.address),
        }
      : null,
    business: {
      name: company.name,
      address: company.address,
      phone: company.phone,
      tradeLicenceNo: company.tradeLicenceNo,
    },
    branch: { code: branch.code, name: branch.name, address: branch.address, phone: branch.phone },
  };
}

export async function receipt(context: AuthedContext, saleId: string): Promise<ReceiptDto> {
  const sale = await getSale(context, saleId);
  return build(db, saleId, new Date(sale.soldAt), { duplicate: false, publicView: false });
}

/** POS-08: a reprint, marked DUPLICATE and audited. */
export async function reprint(context: AuthedContext, saleId: string): Promise<ReceiptDto> {
  const sale = await getSale(context, saleId);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "sale.reprinted",
      entityType: "sale",
      entityId: saleId,
      branchId: sale.branch.id,
      after: { invoiceNo: sale.invoiceNo },
    }),
  );
  return build(db, saleId, new Date(sale.soldAt), { duplicate: true, publicView: false });
}

/** A link for the customer's phone (POS-08), sent by SMS when a number is given (NTF-02). */
export async function createLink(
  context: AuthedContext,
  saleId: string,
  validDays: number,
  smsTo?: string,
): Promise<ReceiptLinkDto> {
  const sale = await getSale(context, saleId);
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + validDays * 86_400_000);
  await db.transaction(async (tx) => {
    await receiptsRepository.insertLink(tx, {
      id: newId(),
      saleId,
      saleSoldAt: new Date(sale.soldAt),
      tokenHash: hashToken(token),
      expiresAt,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "sale.receipt_shared",
      entityType: "sale",
      entityId: saleId,
      branchId: sale.branch.id,
      after: { invoiceNo: sale.invoiceNo, expiresAt: expiresAt.toISOString() },
    });
  });
  const path = `/r/${token}`;
  // NTF-07 (D-212): WhatsApp first, SMS when the customer has no WhatsApp.
  const delivery = smsTo
    ? await sendServiceUpdate({
        phone: smsTo,
        customerId: sale.customer?.id ?? null,
        template: "receipt_link",
        values: {
          invoice: sale.invoiceNo,
          total: smsMoney(sale.totals.totalPaisa),
          link: `${env.PUBLIC_WEB_URL.replace(/\/$/, "")}${path}`,
        },
        branchId: sale.branch.id,
        related: { type: "sale", id: saleId },
      })
    : null;
  const attempt =
    delivery?.attempts.find((tried) => tried.id === delivery.id) ?? delivery?.attempts.at(-1);
  const sms = attempt
    ? {
        id: attempt.id,
        status: attempt.status,
        channel: attempt.channel === "whatsapp" ? ("whatsapp" as const) : ("sms" as const),
      }
    : null;
  return { token, path, expiresAt: expiresAt.toISOString(), ...(smsTo ? { sms } : {}) };
}

/** PUBLIC: the receipt behind a link; unknown, lapsed and revoked links are all "not found". */
export async function publicReceipt(token: string): Promise<ReceiptDto> {
  const link = await receiptsRepository.findLink(db, hashToken(token));
  if (!link || link.revokedAt !== null || link.expiresAt <= new Date()) throw notFound("Receipt");
  return build(db, link.saleId, link.saleSoldAt, { duplicate: false, publicView: true });
}
