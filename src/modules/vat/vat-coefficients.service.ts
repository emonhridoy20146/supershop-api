/**
 * Mushak-4.3 input–output coefficient declarations (VAT-13, D-151).
 *
 * Drafted per production branch and item for a batch: inputs (net quantity, wastage, cost
 * excluding VAT — the branch's average cost unless given) and the value added. The API computes
 * every figure (shared `coefficientTotals`). A draft is edited freely; once recorded as submitted
 * to the VAT office it is frozen, and it supersedes the declaration then in force for the item at
 * that branch. The price check lists items sold below their declared price, excluding VAT.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  VALUE_ADDITION_KIND_LABELS,
  addPaisa,
  businessDateOf,
  coefficientTotals,
  formatBDT,
  formatPercentBp,
  formatQty,
  milliQty,
  paisa,
  percentOf,
  subtractPaisa,
  vatFromInclusive,
  type VatCoefficientDto,
  type VatCoefficientPriceCheckRowDto,
  type VatCoefficientVariantRefDto,
  type cancelVatCoefficientBodySchema,
  type createVatCoefficientBodySchema,
  type submitVatCoefficientBodySchema,
  type updateVatCoefficientBodySchema,
  type vatCoefficientListQuerySchema,
  type vatCoefficientPriceCheckQuerySchema,
} from "@supershop/shared";
import { and, eq, inArray, lte } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { vatCoefficients } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { sellerIdentities } from "../org/seller-identity";
import { userRefs } from "../purchasing/common";
import * as repository from "./vat-coefficients.repository";
import type { CoefficientRow, VariantFacts } from "./vat-coefficients.repository";

type Content = z.output<typeof updateVatCoefficientBodySchema>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function variantRef(facts: VariantFacts | undefined): VatCoefficientVariantRefDto {
  if (!facts) throw notFound("Item");
  return { id: facts.id, sku: facts.sku, name: facts.name, unit: facts.unit };
}

async function dtos(
  database: DbOrTx,
  rows: readonly CoefficientRow[],
): Promise<VatCoefficientDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const { inputs, valueAdditions } = await repository.linesOf(database, ids);
  const [facts, branches, identities, users] = await Promise.all([
    repository.variantFacts(database, [
      ...rows.map((row) => row.outputVariantId),
      ...inputs.map((line) => line.variantId),
    ]),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    sellerIdentities(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(database, [
      ...rows.map((row) => row.createdBy),
      ...rows.map((row) => row.submittedBy),
    ]),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const identity = identities.get(row.branchId);
    if (!branch || !identity) throw notFound("Mushak-4.3 declaration");
    return {
      id: row.id,
      branch,
      legalEntity: { id: identity.legalEntityId, name: identity.name, bin: identity.bin },
      output: variantRef(facts.get(row.outputVariantId)),
      outputQtyMilli: row.outputQtyMilli,
      vatRateBp: row.vatRateBp,
      effectiveFrom: row.effectiveFrom,
      status: row.status,
      inputs: inputs
        .filter((line) => line.coefficientId === row.id)
        .map((line) => ({
          lineNo: line.lineNo,
          variant: variantRef(facts.get(line.variantId)),
          qtyMilli: line.qtyMilli,
          wastageBp: line.wastageBp,
          grossQtyMilli: line.grossQtyMilli,
          unitCostPaisa: line.unitCostPaisa,
          amountPaisa: line.amountPaisa,
        })),
      valueAdditions: valueAdditions
        .filter((line) => line.coefficientId === row.id)
        .map((line) => ({
          lineNo: line.lineNo,
          kind: line.kind,
          description: line.description,
          amountPaisa: line.amountPaisa,
        })),
      inputTotalPaisa: row.inputTotalPaisa,
      valueAdditionTotalPaisa: row.valueAdditionTotalPaisa,
      batchTotalPaisa: row.batchTotalPaisa,
      unitPricePaisa: row.unitPricePaisa,
      valueAdditionBp: row.valueAdditionBp,
      note: row.note,
      submittedOn: row.submittedOn,
      submissionRef: row.submissionRef,
      supersededById: row.supersededById,
      cancelReason: row.cancelReason,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
      submittedBy: users(row.submittedBy),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function loadVisible(context: AuthedContext, id: string): Promise<CoefficientRow> {
  const row = await repository.findCoefficient(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Mushak-4.3 declaration");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<VatCoefficientDto> {
  const [dto] = await dtos(db, [await loadVisible(context, id)]);
  if (!dto) throw notFound("Mushak-4.3 declaration");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof vatCoefficientListQuerySchema>,
): Promise<{ rows: VatCoefficientDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  if (scope !== "all" && scope.size === 0) return { rows: [], total: 0 };
  const where = and(
    scope === "all" ? undefined : inArray(vatCoefficients.branchId, [...scope]),
    query.branchId ? eq(vatCoefficients.branchId, query.branchId) : undefined,
    query.outputVariantId ? eq(vatCoefficients.outputVariantId, query.outputVariantId) : undefined,
    query.status ? eq(vatCoefficients.status, query.status) : undefined,
  );
  const result = await repository.listCoefficients(db, where, query.sort, pageWindow(query));
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** Checks the content and computes every figure; the rows to store. */
async function prepare(context: AuthedContext, body: Content) {
  assertBranchInScope(context, body.branchId);
  const inputIds = body.inputs.map((line) => line.variantId);
  const [facts, costs] = await Promise.all([
    repository.variantFacts(db, [body.outputVariantId, ...inputIds]),
    repository.branchCosts(db, body.branchId, inputIds),
  ]);
  const output = facts.get(body.outputVariantId);
  if (!output || !output.isActive) throw invalid("outputVariantId", "Choose an active item");
  const inputs = body.inputs.map((line, index) => {
    if (!facts.has(line.variantId)) throw invalid(`inputs.${index}.variantId`, "Choose an item");
    const unitCostPaisa = line.unitCostPaisa ?? costs.get(line.variantId);
    if (unitCostPaisa === undefined) {
      throw invalid(
        `inputs.${index}.unitCostPaisa`,
        "This input has no cost at the branch yet; enter its cost",
      );
    }
    return { ...line, unitCostPaisa };
  });
  const totals = coefficientTotals({
    outputQtyMilli: body.outputQtyMilli,
    inputs,
    valueAdditions: body.valueAdditions,
  });
  return {
    header: {
      branchId: body.branchId,
      outputVariantId: body.outputVariantId,
      outputQtyMilli: body.outputQtyMilli,
      vatRateBp: output.vatRateBp,
      effectiveFrom: body.effectiveFrom,
      inputTotalPaisa: totals.inputTotalPaisa,
      valueAdditionTotalPaisa: totals.valueAdditionTotalPaisa,
      batchTotalPaisa: totals.batchTotalPaisa,
      unitPricePaisa: totals.unitPricePaisa,
      valueAdditionBp: totals.valueAdditionBp,
      note: body.note,
    },
    lines: (coefficientId: string) => ({
      inputs: inputs.map((line, index) => {
        const computed = totals.inputs[index];
        if (!computed) throw new Error("coefficient line missing");
        return {
          id: newId(),
          coefficientId,
          lineNo: index + 1,
          variantId: line.variantId,
          qtyMilli: line.qtyMilli,
          wastageBp: line.wastageBp,
          grossQtyMilli: computed.grossQtyMilli,
          unitCostPaisa: line.unitCostPaisa,
          amountPaisa: computed.amountPaisa,
        };
      }),
      valueAdditions: body.valueAdditions.map((line, index) => ({
        id: newId(),
        coefficientId,
        lineNo: index + 1,
        kind: line.kind,
        description: line.description,
        amountPaisa: line.amountPaisa,
      })),
    }),
  };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createVatCoefficientBodySchema>,
): Promise<{ coefficient: VatCoefficientDto; created: boolean }> {
  const existing = await repository.findCoefficient(db, body.id);
  if (existing) {
    if (
      existing.branchId !== body.branchId ||
      existing.outputVariantId !== body.outputVariantId ||
      !isBranchVisible(context, existing.branchId)
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different declaration has this id");
    }
    return { coefficient: await get(context, existing.id), created: false };
  }
  const { id, ...content } = body;
  const prepared = await prepare(context, content);
  await db.transaction(async (tx) => {
    await tx
      .insert(vatCoefficients)
      .values({ id, ...prepared.header, createdBy: context.actor.id });
    const lines = prepared.lines(id);
    await repository.replaceLines(tx, id, lines.inputs, lines.valueAdditions);
    await audit.record(tx, context, {
      action: "vat_coefficient.created",
      entityType: "vat_coefficient",
      entityId: id,
      branchId: body.branchId,
      after: { ...prepared.header },
    });
  });
  return { coefficient: await get(context, id), created: true };
}

async function lockDraft(tx: Tx, context: AuthedContext, id: string): Promise<CoefficientRow> {
  const row = await repository.lockCoefficient(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Mushak-4.3 declaration");
  if (row.status !== "draft") {
    throw ruleError(
      BUSINESS_RULES.VAT_COEFFICIENT_STATE,
      "Only a draft declaration changes; record a new one instead",
      { status: row.status },
    );
  }
  return row;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: Content,
): Promise<VatCoefficientDto> {
  await loadVisible(context, id);
  const prepared = await prepare(context, body);
  await db.transaction(async (tx) => {
    const before = await lockDraft(tx, context, id);
    await tx
      .update(vatCoefficients)
      .set({ ...prepared.header, updatedAt: new Date() })
      .where(eq(vatCoefficients.id, id));
    const lines = prepared.lines(id);
    await repository.replaceLines(tx, id, lines.inputs, lines.valueAdditions);
    await audit.record(tx, context, {
      action: "vat_coefficient.updated",
      entityType: "vat_coefficient",
      entityId: id,
      branchId: body.branchId,
      before: { branchId: before.branchId, unitPricePaisa: before.unitPricePaisa },
      after: { ...prepared.header },
    });
  });
  return get(context, id);
}

/** Records the draft as lodged with the VAT office; it supersedes the one in force. */
export async function submit(
  context: AuthedContext,
  id: string,
  body: z.output<typeof submitVatCoefficientBodySchema>,
): Promise<VatCoefficientDto> {
  await db.transaction(async (tx) => {
    const row = await lockDraft(tx, context, id);
    const identity = (await sellerIdentities(tx, [row.branchId])).get(row.branchId);
    if (!identity?.vatRegistered) {
      throw ruleError(
        BUSINESS_RULES.VAT_COEFFICIENT_STATE,
        "The branch's legal entity is not VAT-registered; it does not declare Mushak-4.3",
      );
    }
    const inForce = await repository.lockInForce(tx, row.branchId, row.outputVariantId);
    if (inForce && inForce.effectiveFrom > row.effectiveFrom) {
      throw ruleError(
        BUSINESS_RULES.VAT_COEFFICIENT_STATE,
        "A declaration in force for this item starts later; a new one must start on or after it",
        { inForceId: inForce.id, effectiveFrom: inForce.effectiveFrom },
      );
    }
    const now = new Date();
    if (inForce) {
      await tx
        .update(vatCoefficients)
        .set({ status: "superseded", supersededById: row.id, updatedAt: now })
        .where(eq(vatCoefficients.id, inForce.id));
    }
    await tx
      .update(vatCoefficients)
      .set({
        status: "submitted",
        submittedOn: body.submittedOn,
        submissionRef: body.reference,
        submittedAt: now,
        submittedBy: context.actor.id,
        updatedAt: now,
      })
      .where(eq(vatCoefficients.id, row.id));
    await audit.record(tx, context, {
      action: "vat_coefficient.submitted",
      entityType: "vat_coefficient",
      entityId: row.id,
      branchId: row.branchId,
      after: { ...body, unitPricePaisa: row.unitPricePaisa, supersedes: inForce?.id ?? null },
    });
  });
  return get(context, id);
}

/** Withdraws a draft, or a declaration in force (the item then has none at the branch). */
export async function cancel(
  context: AuthedContext,
  id: string,
  body: z.output<typeof cancelVatCoefficientBodySchema>,
): Promise<VatCoefficientDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockCoefficient(tx, id);
    if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Mushak-4.3 declaration");
    if (row.status !== "draft" && row.status !== "submitted") {
      throw ruleError(
        BUSINESS_RULES.VAT_COEFFICIENT_STATE,
        "Only a draft or the declaration in force can be cancelled",
        { status: row.status },
      );
    }
    await tx
      .update(vatCoefficients)
      .set({ status: "cancelled", cancelReason: body.reason, updatedAt: new Date() })
      .where(eq(vatCoefficients.id, id));
    await audit.record(tx, context, {
      action: "vat_coefficient.cancelled",
      entityType: "vat_coefficient",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled", reason: body.reason },
    });
  });
  return get(context, id);
}

/** Items in force whose selling price, excluding VAT, is below the declared price. */
export async function priceCheck(
  context: AuthedContext,
  query: z.output<typeof vatCoefficientPriceCheckQuerySchema>,
): Promise<VatCoefficientPriceCheckRowDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  if (scope !== "all" && scope.size === 0) return [];
  const rows = await db
    .select()
    .from(vatCoefficients)
    .where(
      and(
        eq(vatCoefficients.status, "submitted"),
        scope === "all" ? undefined : inArray(vatCoefficients.branchId, [...scope]),
        query.branchId ? eq(vatCoefficients.branchId, query.branchId) : undefined,
        lte(vatCoefficients.effectiveFrom, businessDateOf(new Date())),
      ),
    );
  const [facts, branches, prices] = await Promise.all([
    repository.variantFacts(
      db,
      rows.map((row) => row.outputVariantId),
    ),
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    repository.sellingPrices(
      db,
      rows.map((row) => ({ branchId: row.branchId, variantId: row.outputVariantId })),
    ),
  ]);
  return rows
    .flatMap((row) => {
      const output = facts.get(row.outputVariantId);
      const branch = branches.get(row.branchId);
      const selling = prices.get(`${row.branchId}:${row.outputVariantId}`);
      if (!output || !branch || selling === undefined) return [];
      const exVat = subtractPaisa(
        paisa(selling),
        vatFromInclusive(paisa(selling), output.vatRateBp),
      );
      const difference = subtractPaisa(exVat, paisa(row.unitPricePaisa));
      return [
        {
          coefficientId: row.id,
          branch,
          output: variantRef(output),
          declaredUnitPricePaisa: row.unitPricePaisa,
          sellingPricePaisa: selling,
          sellingPriceExVatPaisa: exVat,
          differencePaisa: difference,
          belowDeclared: difference < 0,
        },
      ];
    })
    .sort((a, b) => a.differencePaisa - b.differencePaisa);
}

/** A new selling price that, excluding VAT, falls below a Mushak-4.3 declaration in force. */
export interface DeclaredPriceProblem {
  readonly coefficientId: string;
  readonly branchId: string;
  readonly declaredUnitPricePaisa: number;
  readonly sellingPriceExVatPaisa: number;
  /** The lowest VAT-inclusive price the declaration allows. */
  readonly minimumPricePaisa: number;
}

/**
 * D-159 (Q-VAT13): the branches where `pricePaisa` would sell the SKU below its declared price on
 * `date`. A branch price counts at that branch; a base price at every declaring branch without an
 * override of its own; a price group's price at every declaring branch.
 */
export async function declaredPriceProblems(
  database: DbOrTx,
  change: {
    readonly variantId: string;
    readonly branchId: string | null;
    readonly priceGroupId: string | null;
    readonly pricePaisa: number | null;
    readonly date: string;
  },
): Promise<DeclaredPriceProblem[]> {
  if (change.pricePaisa === null) return [];
  const declared = (await repository.inForceOn(database, [change.variantId], change.date)).filter(
    (row) => change.branchId === null || row.branchId === change.branchId,
  );
  if (declared.length === 0) return [];
  const overridden =
    change.branchId === null && change.priceGroupId === null
      ? await repository.overriddenBranches(database, change.variantId)
      : new Set<string>();
  const facts = (await repository.variantFacts(database, [change.variantId])).get(change.variantId);
  if (!facts) return [];
  const price = paisa(change.pricePaisa);
  const exVat = subtractPaisa(price, vatFromInclusive(price, facts.vatRateBp));
  return declared
    .filter((row) => !overridden.has(row.branchId) && exVat < row.unitPricePaisa)
    .map((row) => ({
      coefficientId: row.id,
      branchId: row.branchId,
      declaredUnitPricePaisa: row.unitPricePaisa,
      sellingPriceExVatPaisa: exVat,
      minimumPricePaisa: minimumInclusivePrice(row.unitPricePaisa, facts.vatRateBp),
    }));
}

/** The lowest VAT-inclusive price whose VAT-exclusive part is at least `exVatPaisa`. */
function minimumInclusivePrice(exVatPaisa: number, vatRateBp: number): number {
  let price = addPaisa(paisa(exVatPaisa), percentOf(paisa(exVatPaisa), vatRateBp));
  // Rounding of the inclusive split can leave the first guess a paisa short or long.
  while (subtractPaisa(price, vatFromInclusive(price, vatRateBp)) < exVatPaisa) {
    price = addPaisa(price, paisa(1));
  }
  for (;;) {
    const lower = subtractPaisa(price, paisa(1));
    if (lower < 0 || subtractPaisa(lower, vatFromInclusive(lower, vatRateBp)) < exVatPaisa) break;
    price = lower;
  }
  return price;
}

/** The declaration printed in the Mushak-4.3 layout. */
export async function pdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  const declaration = await get(context, id);
  const identity = (await sellerIdentities(db, [declaration.branch.id])).get(declaration.branch.id);
  const name = identity?.legalName ?? identity?.name ?? "";
  const layout = new PdfLayout(`Mushak-4.3 ${declaration.output.sku}`, name);
  const unit = (ref: VatCoefficientVariantRefDto) => (ref.unit ? ` ${ref.unit}` : "");
  layout.header({
    businessName: name,
    businessLines: [identity?.address ?? null, identity?.bin ? `BIN ${identity.bin}` : null],
    title: "INPUT-OUTPUT COEFFICIENT DECLARATION",
    subtitleLines: [
      "Mushak-4.3",
      `Effective from ${declaration.effectiveFrom}`,
      declaration.submittedOn
        ? `Submitted ${declaration.submittedOn} · ${declaration.submissionRef ?? ""}`
        : `Status: ${declaration.status}`,
    ],
  });
  layout.blocks([
    {
      label: "Item supplied",
      lines: [
        declaration.output.name,
        `SKU ${declaration.output.sku}`,
        `VAT rate ${formatPercentBp(declaration.vatRateBp)}`,
      ],
    },
    {
      label: "Production unit",
      lines: [
        `${declaration.branch.code} · ${declaration.branch.name}`,
        `Batch ${formatQty(milliQty(declaration.outputQtyMilli))}${unit(declaration.output)}`,
      ],
    },
  ]);
  layout.table(
    "Inputs",
    [
      { label: "No", share: 0.05, align: "left" },
      { label: "Input", share: 0.29, align: "left" },
      { label: "Net qty", share: 0.12, align: "right" },
      { label: "Wastage", share: 0.1, align: "right" },
      { label: "Qty with wastage", share: 0.14, align: "right" },
      { label: "Unit cost", share: 0.14, align: "right" },
      { label: "Amount", share: 0.16, align: "right" },
    ],
    declaration.inputs.map((line) => [
      String(line.lineNo),
      `${line.variant.name} (${line.variant.sku})`,
      `${formatQty(milliQty(line.qtyMilli))}${unit(line.variant)}`,
      formatPercentBp(line.wastageBp),
      `${formatQty(milliQty(line.grossQtyMilli))}${unit(line.variant)}`,
      formatBDT(paisa(line.unitCostPaisa)),
      formatBDT(paisa(line.amountPaisa)),
    ]),
    "No input.",
  );
  layout.table(
    "Value addition",
    [
      { label: "No", share: 0.05, align: "left" },
      { label: "Item", share: 0.35, align: "left" },
      { label: "Description", share: 0.4, align: "left" },
      { label: "Amount", share: 0.2, align: "right" },
    ],
    declaration.valueAdditions.map((line) => [
      String(line.lineNo),
      VALUE_ADDITION_KIND_LABELS[line.kind],
      line.description ?? "",
      formatBDT(paisa(line.amountPaisa)),
    ]),
    "No value addition.",
  );
  layout.pairs([
    ["Inputs", formatBDT(paisa(declaration.inputTotalPaisa))],
    ["Value addition", formatBDT(paisa(declaration.valueAdditionTotalPaisa))],
    ["Value addition share", formatPercentBp(declaration.valueAdditionBp)],
    ["Batch total", formatBDT(paisa(declaration.batchTotalPaisa))],
    ["Declared price per unit, excluding VAT", formatBDT(paisa(declaration.unitPricePaisa))],
  ]);
  layout.signatures(["Prepared by", "Authorised signature"]);
  const bytes = await layout.finish(`${name} · Mushak-4.3 · ${declaration.output.sku}`);
  return {
    bytes,
    fileName: `mushak-4.3-${declaration.output.sku}-${declaration.effectiveFrom}.pdf`,
  };
}
