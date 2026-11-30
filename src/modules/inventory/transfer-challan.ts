/**
 * VAT-10: the Mushak-6.5 transfer challan of a dispatched transfer — the central-registration
 * challan that travels with goods moved between branches of one business. Numbered at dispatch
 * (`vat_transfer_challan`, per sending branch); it shows each line's quantity and its value at
 * the sender's average cost, which the challan must state (D-113).
 */
import {
  formatBDT,
  formatQty,
  lineAmount,
  milliQty,
  paisa,
  addPaisa,
  type TransferChallanDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import { invalidState, userRefs } from "./doc-support";
import { isBranchVisible, lineVariants, requireLineVariant } from "./scope";
import * as transfersRepository from "./transfers.repository";

export async function challan(context: AuthedContext, id: string): Promise<TransferChallanDto> {
  const transfer = await transfersRepository.findTransfer(db, id);
  if (
    !transfer ||
    !(
      isBranchVisible(context, transfer.fromBranchId) ||
      isBranchVisible(context, transfer.toBranchId)
    )
  ) {
    throw notFound("Transfer");
  }
  if (!transfer.challanNo || !transfer.dispatchedAt) {
    throw invalidState("The challan is issued when the transfer is dispatched", transfer.status);
  }
  const items = (await transfersRepository.itemsOf(db, [id])).filter(
    (item) => (item.dispatchedMilli ?? 0) > 0,
  );
  const [parties, variants, users] = await Promise.all([
    transfersRepository.challanParties(db, [transfer.fromBranchId, transfer.toBranchId]),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    userRefs(db, [transfer.dispatchedBy]),
  ]);
  const party = (branchId: string) => {
    const branch = parties.branches.get(branchId);
    if (!branch) throw notFound("Branch");
    return { code: branch.code, name: branch.name, address: branch.address, bin: branch.bin };
  };
  const lines = items.map((item, index) => {
    const variant = requireLineVariant(variants, item.variantId);
    const unitValuePaisa = item.unitCostPaisa ?? 0;
    return {
      lineNo: index + 1,
      sku: variant.sku,
      description:
        variant.name === "Standard"
          ? variant.productName
          : `${variant.productName} — ${variant.name}`,
      unit: variant.unitCode,
      qtyMilli: item.dispatchedMilli ?? 0,
      unitValuePaisa,
      valuePaisa: lineAmount(paisa(unitValuePaisa), milliQty(item.dispatchedMilli ?? 0)),
    };
  });
  return {
    transferId: transfer.id,
    transferNumber: transfer.number,
    challanNo: transfer.challanNo,
    business: {
      name: parties.business?.name ?? parties.business?.tradeName ?? "",
      bin: parties.business?.bin ?? null,
    },
    from: party(transfer.fromBranchId),
    to: party(transfer.toBranchId),
    issuedAt: transfer.dispatchedAt.toISOString(),
    vehicleNo: transfer.vehicleNo,
    carrierName: transfer.carrierName,
    lines,
    totalValuePaisa: addPaisa(...lines.map((line) => paisa(line.valuePaisa))),
    issuedBy: users(transfer.dispatchedBy),
  };
}

export function challanFileName(challan: TransferChallanDto): string {
  return `mushak-6.5-${challan.challanNo}.pdf`;
}

const dhakaTime = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));

export function renderChallanPdf(challan: TransferChallanDto): Promise<Buffer> {
  const layout = new PdfLayout(`Mushak-6.5 ${challan.challanNo}`, challan.business.name);
  layout.header({
    businessName: challan.business.name,
    businessLines: [challan.business.bin ? `Central BIN ${challan.business.bin}` : null],
    title: "TRANSFER CHALLAN",
    subtitleLines: [
      "Mushak-6.5",
      `Challan no ${challan.challanNo}`,
      `Issued ${dhakaTime(challan.issuedAt)}`,
      `Transfer ${challan.transferNumber}`,
    ],
  });
  const partyLines = (party: TransferChallanDto["from"]) => [
    `${party.name} (${party.code})`,
    party.address,
    party.bin ? `BIN ${party.bin}` : null,
  ];
  layout.blocks([
    { label: "From branch", lines: partyLines(challan.from) },
    { label: "To branch", lines: partyLines(challan.to) },
    {
      label: "Carried by",
      lines: [
        challan.carrierName ?? "—",
        challan.vehicleNo ? `Vehicle ${challan.vehicleNo}` : null,
      ],
    },
  ]);
  layout.table(
    "Goods",
    [
      { label: "#", share: 0.05, align: "right" },
      { label: "SKU", share: 0.14, align: "left" },
      { label: "Description", share: 0.37, align: "left" },
      { label: "Unit", share: 0.08, align: "left" },
      { label: "Quantity", share: 0.11, align: "right" },
      { label: "Unit value", share: 0.12, align: "right" },
      { label: "Value", share: 0.13, align: "right" },
    ],
    challan.lines.map((line) => [
      String(line.lineNo),
      line.sku,
      line.description,
      line.unit,
      formatQty(milliQty(line.qtyMilli)),
      formatBDT(paisa(line.unitValuePaisa)),
      formatBDT(paisa(line.valuePaisa)),
    ]),
    "Nothing was dispatched.",
  );
  layout.pairs([["Total value (at cost)", formatBDT(paisa(challan.totalValuePaisa))]]);
  layout.paragraph(
    "Goods moved between branches of the same business under central registration. Values are at the sending branch's average cost.",
  );
  layout.signatures([
    `Issued by${challan.issuedBy ? ` ${challan.issuedBy.name}` : ""}`,
    "Carrier",
    "Received by",
  ]);
  return layout.finish(`${challan.business.name} · Mushak-6.5 ${challan.challanNo}`);
}
