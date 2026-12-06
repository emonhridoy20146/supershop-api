/**
 * In-house production module (task 6.E11, D-157).
 *
 * - PRD-01 recipes: versioned bills of materials for one output SKU (business-wide), edited only as
 *   drafts; one active recipe per item; a new version starts as a copy and replaces the old one
 *   when activated. Standard costing at a branch's current costs against the selling price, and a
 *   Mushak-4.3 declaration drafted from the recipe (D-151).
 * - PRD-01 production orders: planned for a branch and date with the ingredients scaled from the
 *   recipe (expected loss included); completing one issues what was used (`production_out`, at
 *   the average cost) and brings the good units in (`production_in`) carrying the whole value, so
 *   rejected units and process loss are part of the finished-goods cost (as repacking, D-043). The
 *   order keeps planned, standard and actual quantities per ingredient, the yield and the cost.
 * - PRD-02 planning: per active recipe, the same-weekday sales forecast plus a safety margin less
 *   stock and what is already planned, in whole batches; a plan creates the day's orders at once.
 *   The daily production sheet lists the day's orders and the ingredients they still need against
 *   stock; labels carry pack (production) and expiry dates and the ingredients.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  MILLI,
  addBusinessDays,
  createVatCoefficientBodySchema,
  divRoundHalfUp,
  ingredientRequirement,
  productionSuggestion,
  recipeCosting,
  weekdayForecast,
  yieldBp,
  type LineVariantDto,
  type ProductionLabelDto,
  type ProductionOrderDto,
  type ProductionSheetDto,
  type ProductionSuggestionDto,
  type ProductionVarianceDto,
  type RecipeCostingDto,
  type RecipeDto,
  type VatCoefficientDto,
  type completeProductionOrderBodySchema,
  type createProductionOrderBodySchema,
  type createProductionPlanBodySchema,
  type createRecipeBodySchema,
  type productionOrderListQuerySchema,
  type productionVarianceQuerySchema,
  type recipeListQuerySchema,
  type recipeVatCoefficientBodySchema,
  type updateRecipeBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { productionOrders, recipes } from "../../db/schema";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { batchInfos, canSeeCost, locationRefs, today, userRefs } from "../inventory/doc-support";
import { resolveLocation } from "../inventory/locations.service";
import * as repacksRepository from "../inventory/repacks.repository";
import { assertBranchInScope, branchRefs, isBranchVisible, lineVariants } from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import { findBranch } from "../org/branches.repository";
import { get as getBusiness } from "../org/business.service";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { branchPrices } from "../purchasing/goods-receipts.repository";
import * as vatCoefficients from "../vat/vat-coefficients.service";
import * as repository from "./production.repository";
import type {
  OrderItemRow,
  OrderRow,
  RecipeItemRow,
  RecipeRow,
  VariantFact,
} from "./production.repository";

const REF_TYPE = "production_order";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function recipeState(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.RECIPE_STATE, message, details);
}

function orderState(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.PRODUCTION_STATE, message, details);
}

function scopeOf(context: AuthedContext): "all" | string[] {
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

function requireVariant(map: ReadonlyMap<string, LineVariantDto>, id: string): LineVariantDto {
  const variant = map.get(id);
  if (!variant) throw notFound("Product");
  return variant;
}

function isPiece(fact: { saleType?: string }): boolean {
  return fact.saleType === "piece";
}

// Recipes (PRD-01) -------------------------------------------------------------------------------

async function recipeDtos(database: DbOrTx, rows: readonly RecipeRow[]): Promise<RecipeDto[]> {
  const items = await repository.recipeItemsOf(
    database,
    rows.map((row) => row.id),
  );
  const [variants, users] = await Promise.all([
    lineVariants(database, [
      ...rows.map((row) => row.outputVariantId),
      ...items.map((item) => item.variantId),
    ]),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    version: row.version,
    status: row.status,
    outputVariant: requireVariant(variants, row.outputVariantId),
    batchOutputQtyMilli: row.batchOutputQtyMilli,
    shelfLifeDays: row.shelfLifeDays,
    instructions: row.instructions,
    items: items
      .filter((item) => item.recipeId === row.id)
      .map((item) => ({
        lineNo: item.lineNo,
        variant: requireVariant(variants, item.variantId),
        qtyMilli: item.qtyMilli,
        wastageBp: item.wastageBp,
        note: item.note,
      })),
    revisesRecipeId: row.revisesRecipeId,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    retiredAt: row.retiredAt?.toISOString() ?? null,
    retireReason: row.retireReason,
    createdBy: users(row.createdBy),
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function getRecipe(_context: AuthedContext, id: string): Promise<RecipeDto> {
  const row = await repository.findRecipe(db, id);
  if (!row) throw notFound("Recipe");
  const [dto] = await recipeDtos(db, [row]);
  if (!dto) throw notFound("Recipe");
  return dto;
}

export async function listRecipes(
  _context: AuthedContext,
  query: z.output<typeof recipeListQuerySchema>,
): Promise<{ rows: RecipeDto[]; total: number }> {
  const where = and(
    query.status ? eq(recipes.status, query.status) : undefined,
    query.outputVariantId ? eq(recipes.outputVariantId, query.outputVariantId) : undefined,
    query.q
      ? sql`(${recipes.code} ilike ${`%${query.q}%`} or ${recipes.name} ilike ${`%${query.q}%`})`
      : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "name"
      ? recipes.name
      : query.sort.field === "createdAt"
        ? recipes.createdAt
        : recipes.code;
  const { rows, total } = await repository.listRecipes(
    db,
    where,
    [by(column), desc(recipes.version), asc(recipes.id)],
    pageWindow(query),
  );
  return { rows: await recipeDtos(db, rows), total };
}

type RecipeContent = z.output<typeof updateRecipeBodySchema>;

/** Checks the output and every ingredient is a stocked, active SKU; returns the rows to store. */
async function checkContent(
  database: DbOrTx,
  outputVariantId: string,
  body: RecipeContent,
  recipeId: string,
) {
  const facts = await repository.variantFacts(database, [
    outputVariantId,
    ...body.items.map((item) => item.variantId),
  ]);
  const usable = (fact: VariantFact | undefined) =>
    fact !== undefined && fact.isActive && fact.productStatus === "active" && !fact.isBundle;
  if (!usable(facts.get(outputVariantId))) {
    throw invalid("outputVariantId", "Choose an active item that is stocked (not a bundle)");
  }
  for (const [index, item] of body.items.entries()) {
    if (item.variantId === outputVariantId) {
      throw invalid(`items.${index}.variantId`, "A recipe cannot use its own product");
    }
    if (!usable(facts.get(item.variantId))) {
      throw invalid(`items.${index}.variantId`, "Choose an active item that is stocked");
    }
  }
  return body.items.map((item, index) => ({
    id: newId(),
    recipeId,
    lineNo: index + 1,
    variantId: item.variantId,
    qtyMilli: item.qtyMilli,
    wastageBp: item.wastageBp,
    note: item.note,
  }));
}

export async function createRecipe(
  context: AuthedContext,
  body: z.output<typeof createRecipeBodySchema>,
): Promise<{ recipe: RecipeDto; created: boolean }> {
  const existing = await repository.findRecipe(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.outputVariantId !== body.outputVariantId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different recipe has this id");
    }
    return { recipe: await getRecipe(context, body.id), created: false };
  }
  if (await repository.findRecipeByCode(db, body.code)) {
    throw invalid("code", "A recipe with this code exists; revise it instead");
  }
  const items = await checkContent(db, body.outputVariantId, body, body.id);
  await db.transaction(async (tx) => {
    await repository.insertRecipe(
      tx,
      {
        id: body.id,
        code: body.code,
        version: 1,
        name: body.name,
        outputVariantId: body.outputVariantId,
        batchOutputQtyMilli: body.batchOutputQtyMilli,
        shelfLifeDays: body.shelfLifeDays,
        instructions: body.instructions,
        createdBy: context.actor.id,
      },
      items,
    );
    await audit.record(tx, context, {
      action: "recipe.created",
      entityType: "recipe",
      entityId: body.id,
      branchId: null,
      after: { code: body.code, name: body.name, items: items.length },
    });
  });
  return { recipe: await getRecipe(context, body.id), created: true };
}

async function lockDraftRecipe(tx: Tx, id: string): Promise<RecipeRow> {
  const row = await repository.lockRecipe(tx, id);
  if (!row) throw notFound("Recipe");
  if (row.status !== "draft") {
    throw recipeState("Only a draft recipe changes; revise it to start a new version", {
      status: row.status,
    });
  }
  return row;
}

export async function updateRecipe(
  context: AuthedContext,
  id: string,
  body: RecipeContent,
): Promise<RecipeDto> {
  await db.transaction(async (tx) => {
    const row = await lockDraftRecipe(tx, id);
    const items = await checkContent(tx, row.outputVariantId, body, id);
    await repository.updateRecipe(tx, id, {
      name: body.name,
      batchOutputQtyMilli: body.batchOutputQtyMilli,
      shelfLifeDays: body.shelfLifeDays,
      instructions: body.instructions,
    });
    await repository.replaceRecipeItems(tx, id, items);
    await audit.record(tx, context, {
      action: "recipe.updated",
      entityType: "recipe",
      entityId: id,
      branchId: null,
      before: { name: row.name, batchOutputQtyMilli: row.batchOutputQtyMilli },
      after: {
        name: body.name,
        batchOutputQtyMilli: body.batchOutputQtyMilli,
        items: items.length,
      },
    });
  });
  return getRecipe(context, id);
}

export async function activateRecipe(context: AuthedContext, id: string): Promise<RecipeDto> {
  await db.transaction(async (tx) => {
    const row = await lockDraftRecipe(tx, id);
    const current = await repository.activeRecipeOf(tx, row.outputVariantId);
    if (current && current.code !== row.code) {
      throw recipeState(`Recipe ${current.code} is in use for this item; retire it first`, {
        activeRecipeId: current.id,
      });
    }
    const now = new Date();
    if (current) {
      await repository.lockRecipe(tx, current.id);
      await repository.updateRecipe(tx, current.id, {
        status: "retired",
        retiredAt: now,
        retireReason: `Replaced by version ${row.version}`,
      });
    }
    await repository.updateRecipe(tx, id, { status: "active", activatedAt: now });
    await audit.record(tx, context, {
      action: "recipe.activated",
      entityType: "recipe",
      entityId: id,
      branchId: null,
      after: { code: row.code, version: row.version, replaces: current?.id ?? null },
    });
  });
  return getRecipe(context, id);
}

export async function reviseRecipe(
  context: AuthedContext,
  id: string,
  body: { id: string },
): Promise<{ recipe: RecipeDto; created: boolean }> {
  const existing = await repository.findRecipe(db, body.id);
  if (existing) {
    if (existing.revisesRecipeId !== id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different recipe has this id");
    }
    return { recipe: await getRecipe(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const source = await repository.lockRecipe(tx, id);
    if (!source) throw notFound("Recipe");
    if (source.status === "draft") throw recipeState("Edit the draft itself instead");
    const [openDraft] = await tx
      .select({ id: recipes.id })
      .from(recipes)
      .where(and(eq(recipes.code, source.code), eq(recipes.status, "draft")));
    if (openDraft) {
      throw recipeState("A draft version of this recipe exists; finish or retire it first", {
        draftId: openDraft.id,
      });
    }
    const version = (await repository.maxVersion(tx, source.code)) + 1;
    const items = (await repository.recipeItemsOf(tx, [id])).map((item) => ({
      id: newId(),
      recipeId: body.id,
      lineNo: item.lineNo,
      variantId: item.variantId,
      qtyMilli: item.qtyMilli,
      wastageBp: item.wastageBp,
      note: item.note,
    }));
    await repository.insertRecipe(
      tx,
      {
        id: body.id,
        code: source.code,
        version,
        name: source.name,
        outputVariantId: source.outputVariantId,
        batchOutputQtyMilli: source.batchOutputQtyMilli,
        shelfLifeDays: source.shelfLifeDays,
        instructions: source.instructions,
        revisesRecipeId: source.id,
        createdBy: context.actor.id,
      },
      items,
    );
    await audit.record(tx, context, {
      action: "recipe.revised",
      entityType: "recipe",
      entityId: body.id,
      branchId: null,
      after: { code: source.code, version, revises: source.id },
    });
  });
  return { recipe: await getRecipe(context, body.id), created: true };
}

export async function retireRecipe(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<RecipeDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockRecipe(tx, id);
    if (!row) throw notFound("Recipe");
    if (row.status === "retired") throw recipeState("This recipe is retired already");
    await repository.updateRecipe(tx, id, {
      status: "retired",
      retiredAt: new Date(),
      retireReason: reason,
    });
    await audit.record(tx, context, {
      action: "recipe.retired",
      entityType: "recipe",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "retired", reason },
    });
  });
  return getRecipe(context, id);
}

export async function recipeCostingAt(
  context: AuthedContext,
  id: string,
  branchId: string,
): Promise<RecipeCostingDto> {
  if (!canSeeCost(context)) throw forbidden("Costs are not visible to you");
  assertBranchInScope(context, branchId);
  const row = await repository.findRecipe(db, id);
  if (!row) throw notFound("Recipe");
  const items = await repository.recipeItemsOf(db, [id]);
  const [stock, variants, branches, prices, facts] = await Promise.all([
    repository.branchStock(
      db,
      branchId,
      items.map((item) => item.variantId),
    ),
    lineVariants(db, [row.outputVariantId, ...items.map((item) => item.variantId)]),
    branchRefs(db, [branchId]),
    branchPrices(db, branchId, [row.outputVariantId]),
    repository.variantFacts(db, [row.outputVariantId]),
  ]);
  const costing = recipeCosting({
    batchOutputMilli: row.batchOutputQtyMilli,
    lines: items.map((item) => ({
      qtyPerBatchMilli: item.qtyMilli,
      wastageBp: item.wastageBp,
      unitCostPaisa: stock.get(item.variantId)?.costPaisa ?? null,
    })),
  });
  const branch = branches.get(branchId);
  if (!branch) throw notFound("Branch");
  const price = prices.get(row.outputVariantId) ?? facts.get(row.outputVariantId)?.pricePaisa ?? 0;
  return {
    recipeId: id,
    branch,
    batchOutputQtyMilli: row.batchOutputQtyMilli,
    lines: items.map((item, index) => ({
      variant: requireVariant(variants, item.variantId),
      qtyMilli: item.qtyMilli,
      wastageBp: item.wastageBp,
      grossQtyMilli: costing.lines[index]?.grossQtyMilli ?? 0,
      unitCostPaisa: stock.get(item.variantId)?.costPaisa ?? null,
      amountPaisa: costing.lines[index]?.amountPaisa ?? 0,
    })),
    batchCostPaisa: costing.batchCostPaisa,
    unitCostPaisa: costing.unitCostPaisa,
    missingCosts: costing.missingCosts,
    sellingPricePaisa: price,
    marginBp:
      price > 0
        ? Number(divRoundHalfUp(BigInt(price - costing.unitCostPaisa) * 10_000n, BigInt(price)))
        : null,
  };
}

/** Drafts a Mushak-4.3 declaration from the recipe's batch (D-151). */
export async function draftVatCoefficient(
  context: AuthedContext,
  id: string,
  body: z.output<typeof recipeVatCoefficientBodySchema>,
): Promise<{ coefficient: VatCoefficientDto; created: boolean }> {
  const row = await repository.findRecipe(db, id);
  if (!row) throw notFound("Recipe");
  const items = await repository.recipeItemsOf(db, [id]);
  const parsed = createVatCoefficientBodySchema.parse({
    id: body.id,
    branchId: body.branchId,
    outputVariantId: row.outputVariantId,
    outputQtyMilli: row.batchOutputQtyMilli,
    effectiveFrom: body.effectiveFrom,
    inputs: items.map((item) => ({
      variantId: item.variantId,
      qtyMilli: item.qtyMilli,
      wastageBp: item.wastageBp,
    })),
    note: `Drafted from recipe ${row.code} v${row.version}`,
  });
  return vatCoefficients.create(context, parsed);
}

// Production orders (PRD-01) ---------------------------------------------------------------------

async function orderDtos(
  context: AuthedContext,
  database: DbOrTx,
  rows: readonly OrderRow[],
): Promise<ProductionOrderDto[]> {
  const items = await repository.orderItemsOf(
    database,
    rows.map((row) => row.id),
  );
  const [recipeRows, variants, branches, locations, users, batches] = await Promise.all([
    repository.recipesByIds(
      database,
      rows.map((row) => row.recipeId),
    ),
    lineVariants(database, [
      ...rows.map((row) => row.outputVariantId),
      ...items.map((item) => item.variantId),
    ]),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    locationRefs(
      database,
      rows.map((row) => row.locationId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.completedBy]),
    ),
    batchInfos(
      database,
      rows.map((row) => row.outputBatchId),
    ),
  ]);
  const withCost = canSeeCost(context);
  return rows.map((row) => {
    const recipe = recipeRows.find((candidate) => candidate.id === row.recipeId);
    const branch = branches.get(row.branchId);
    if (!recipe || !branch) throw notFound("Production order");
    const batch = row.outputBatchId ? batches.get(row.outputBatchId) : undefined;
    const location = locations(row.locationId);
    return {
      id: row.id,
      number: row.number,
      branch,
      recipe: { id: recipe.id, code: recipe.code, name: recipe.name, version: recipe.version },
      outputVariant: requireVariant(variants, row.outputVariantId),
      status: row.status,
      plannedQtyMilli: row.plannedQtyMilli,
      plannedDate: row.plannedDate,
      location: location ? { id: location.id, code: location.code, name: location.name } : null,
      lines: items
        .filter((item) => item.orderId === row.id)
        .map((item) => ({
          lineNo: item.lineNo,
          variant: requireVariant(variants, item.variantId),
          plannedQtyMilli: item.plannedQtyMilli,
          actualQtyMilli: item.actualQtyMilli,
          standardQtyMilli: item.standardQtyMilli,
          varianceMilli:
            item.actualQtyMilli !== null && item.standardQtyMilli !== null
              ? item.actualQtyMilli - item.standardQtyMilli
              : null,
          inRecipe: item.inRecipe,
          ...(withCost ? { unitCostPaisa: item.unitCostPaisa, valuePaisa: item.valuePaisa } : {}),
        })),
      output:
        row.status === "completed" &&
        row.outputQtyMilli !== null &&
        row.businessDate !== null &&
        row.outputValuePaisa !== null
          ? {
              qtyMilli: row.outputQtyMilli,
              rejectedMilli: row.rejectedQtyMilli ?? 0,
              yieldBp: yieldBp(row.outputQtyMilli, row.plannedQtyMilli),
              batch: batch
                ? { id: batch.id, batchNo: batch.batchNo, expiryDate: batch.expiryDate }
                : null,
              businessDate: row.businessDate,
              ...(withCost
                ? {
                    unitCostPaisa: row.outputUnitCostPaisa ?? 0,
                    valuePaisa: row.outputValuePaisa,
                  }
                : {}),
            }
          : null,
      notes: row.notes,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      completedBy: users(row.completedBy),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      createdBy: users(row.createdBy),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function visibleOrder(context: AuthedContext, id: string): Promise<OrderRow> {
  const row = await repository.findOrder(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Production order");
  return row;
}

export async function getOrder(context: AuthedContext, id: string): Promise<ProductionOrderDto> {
  const [dto] = await orderDtos(context, db, [await visibleOrder(context, id)]);
  if (!dto) throw notFound("Production order");
  return dto;
}

export async function listOrders(
  context: AuthedContext,
  query: z.output<typeof productionOrderListQuerySchema>,
): Promise<{ rows: ProductionOrderDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = scopeOf(context);
  const where = and(
    scope === "all"
      ? undefined
      : scope.length
        ? inArray(productionOrders.branchId, scope)
        : sql`false`,
    query.branchId ? eq(productionOrders.branchId, query.branchId) : undefined,
    query.recipeId ? eq(productionOrders.recipeId, query.recipeId) : undefined,
    query.status === undefined
      ? undefined
      : query.status === "open"
        ? inArray(productionOrders.status, ["planned", "in_progress"])
        : eq(productionOrders.status, query.status),
    query.from ? sql`${productionOrders.plannedDate} >= ${query.from}::date` : undefined,
    query.to ? sql`${productionOrders.plannedDate} <= ${query.to}::date` : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "createdAt" ? productionOrders.createdAt : productionOrders.plannedDate;
  const { rows, total } = await repository.listOrders(
    db,
    where,
    [by(column), asc(productionOrders.number)],
    pageWindow(query),
  );
  return { rows: await orderDtos(context, db, rows), total };
}

type PlannedOrder = {
  id: string;
  branchId: string;
  recipeId: string;
  plannedQtyMilli: number;
  plannedDate: string;
  locationId: string | null;
  notes: string | null;
};

/** Inserts one planned order with the recipe's ingredients scaled (expected loss included). */
async function insertPlanned(
  tx: Tx,
  context: AuthedContext,
  input: PlannedOrder,
  path: string,
): Promise<void> {
  const recipe = await repository.findRecipe(tx, input.recipeId);
  if (!recipe) throw invalid(`${path}recipeId`, "Choose a recipe");
  if (recipe.status !== "active") {
    throw recipeState("Only a recipe in use is produced", {
      recipeId: recipe.id,
      status: recipe.status,
    });
  }
  const facts = await repacksRepository.labelFacts(tx, [recipe.outputVariantId]);
  const output = facts.get(recipe.outputVariantId);
  if (output && isPiece(output) && input.plannedQtyMilli % MILLI !== 0) {
    throw invalid(
      `${path}${path ? "qtyMilli" : "plannedQtyMilli"}`,
      `${output.sku} is made in whole pieces`,
    );
  }
  const location = await resolveLocation(tx, input.branchId, input.locationId);
  const number = await issueNumber(tx, {
    branchId: input.branchId,
    docType: "production_order",
    businessDate: today(),
  });
  const items = (await repository.recipeItemsOf(tx, [recipe.id])).map((item: RecipeItemRow) => ({
    id: newId(),
    orderId: input.id,
    lineNo: item.lineNo,
    variantId: item.variantId,
    inRecipe: true,
    plannedQtyMilli: ingredientRequirement({
      qtyPerBatchMilli: item.qtyMilli,
      wastageBp: item.wastageBp,
      batchOutputMilli: recipe.batchOutputQtyMilli,
      outputMilli: input.plannedQtyMilli,
    }),
  }));
  await repository.insertOrder(
    tx,
    {
      id: input.id,
      number,
      branchId: input.branchId,
      recipeId: recipe.id,
      outputVariantId: recipe.outputVariantId,
      plannedQtyMilli: input.plannedQtyMilli,
      plannedDate: input.plannedDate,
      locationId: location.id,
      notes: input.notes,
      createdBy: context.actor.id,
    },
    items,
  );
  await audit.record(tx, context, {
    action: "production_order.created",
    entityType: "production_order",
    entityId: input.id,
    branchId: input.branchId,
    after: {
      number,
      recipe: `${recipe.code} v${recipe.version}`,
      plannedQtyMilli: input.plannedQtyMilli,
      plannedDate: input.plannedDate,
    },
  });
}

export async function createOrder(
  context: AuthedContext,
  body: z.output<typeof createProductionOrderBodySchema>,
): Promise<{ order: ProductionOrderDto; created: boolean }> {
  const existing = await repository.findOrder(db, body.id);
  if (existing) {
    if (existing.recipeId !== body.recipeId || !isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different production order has this id");
    }
    return { order: await getOrder(context, body.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  await db.transaction(async (tx) => insertPlanned(tx, context, body, ""));
  return { order: await getOrder(context, body.id), created: true };
}

/** PRD-02: creates the day's planned orders in one transaction (existing ids are kept). */
export async function createPlan(
  context: AuthedContext,
  body: z.output<typeof createProductionPlanBodySchema>,
): Promise<ProductionOrderDto[]> {
  assertBranchInScope(context, body.branchId);
  await db.transaction(async (tx) => {
    for (const [index, line] of body.lines.entries()) {
      const existing = await repository.findOrder(tx, line.id);
      if (existing) {
        if (existing.recipeId !== line.recipeId || existing.branchId !== body.branchId) {
          throw conflictError(
            CONFLICT_REASONS.ID_MISMATCH,
            "A different production order has this id",
            {
              line: index,
            },
          );
        }
        continue;
      }
      await insertPlanned(
        tx,
        context,
        {
          id: line.id,
          branchId: body.branchId,
          recipeId: line.recipeId,
          plannedQtyMilli: line.qtyMilli,
          plannedDate: body.date,
          locationId: body.locationId,
          notes: null,
        },
        `lines.${index}.`,
      );
    }
  });
  const rows = await Promise.all(body.lines.map((line) => repository.findOrder(db, line.id)));
  return orderDtos(
    context,
    db,
    rows.filter((row): row is OrderRow => row !== undefined),
  );
}

async function lockOpenOrder(tx: Tx, context: AuthedContext, id: string): Promise<OrderRow> {
  const row = await repository.lockOrder(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Production order");
  if (row.status !== "planned" && row.status !== "in_progress") {
    throw orderState(`This production order is ${row.status.replace("_", " ")}`, {
      status: row.status,
    });
  }
  return row;
}

export async function startOrder(context: AuthedContext, id: string): Promise<ProductionOrderDto> {
  await db.transaction(async (tx) => {
    const row = await lockOpenOrder(tx, context, id);
    if (row.status !== "planned")
      throw orderState("It is in production already", { status: row.status });
    await repository.updateOrder(tx, id, {
      status: "in_progress",
      startedAt: new Date(),
      startedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "production_order.started",
      entityType: "production_order",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "in_progress" },
    });
  });
  return getOrder(context, id);
}

export async function cancelOrder(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<ProductionOrderDto> {
  await db.transaction(async (tx) => {
    const row = await lockOpenOrder(tx, context, id);
    await repository.updateOrder(tx, id, {
      status: "cancelled",
      cancelledAt: new Date(),
      cancelledBy: context.actor.id,
      cancelReason: reason,
    });
    await audit.record(tx, context, {
      action: "production_order.cancelled",
      entityType: "production_order",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled", reason },
    });
  });
  return getOrder(context, id);
}

/**
 * Completes a production order: issues the ingredients used and receives the good units carrying
 * their whole value, in one transaction with the order and its audit row.
 */
export async function completeOrder(
  context: AuthedContext,
  id: string,
  body: z.output<typeof completeProductionOrderBodySchema>,
): Promise<ProductionOrderDto> {
  await visibleOrder(context, id);
  await db.transaction(async (tx) => {
    const order = await lockOpenOrder(tx, context, id);
    const recipe = await repository.findRecipe(tx, order.recipeId);
    if (!recipe) throw notFound("Recipe");
    const lines = await repository.orderItemsOf(tx, [id]);
    const made = body.outputQtyMilli + body.rejectedQtyMilli;
    const standardOf = (line: OrderItemRow) =>
      line.inRecipe
        ? ingredientRequirement({
            qtyPerBatchMilli: line.plannedQtyMilli,
            wastageBp: 0,
            batchOutputMilli: order.plannedQtyMilli,
            outputMilli: made,
          })
        : 0;
    // What was used: given lines as stated; recipe lines not given at their standard quantity.
    const given = new Map((body.consumptions ?? []).map((line) => [line.variantId, line]));
    const extra = (body.consumptions ?? []).filter(
      (line) => !lines.some((item) => item.variantId === line.variantId),
    );
    const outputFacts = await repacksRepository.labelFacts(tx, [order.outputVariantId]);
    const outputFact = outputFacts.get(order.outputVariantId);
    if (!outputFact) throw notFound("Product");
    if (
      isPiece(outputFact) &&
      (body.outputQtyMilli % MILLI !== 0 || body.rejectedQtyMilli % MILLI !== 0)
    ) {
      throw invalid("outputQtyMilli", `${outputFact.sku} is made in whole pieces`);
    }
    for (const [index, line] of extra.entries()) {
      if (line.variantId === order.outputVariantId) {
        throw invalid(
          `consumptions.${index}.variantId`,
          "The product cannot be its own ingredient",
        );
      }
    }
    const extraFacts = await repository.variantFacts(
      tx,
      extra.map((line) => line.variantId),
    );
    for (const line of extra) {
      const fact = extraFacts.get(line.variantId);
      if (!fact || fact.isBundle) throw invalid("consumptions", "Choose stocked items only");
    }
    const variantIds = [
      order.outputVariantId,
      ...lines.map((l) => l.variantId),
      ...extra.map((l) => l.variantId),
    ];
    await ledger.lockVariants(tx, order.branchId, variantIds);
    const businessDate = today();
    const ref = { refType: REF_TYPE, refId: id, businessDate, note: body.notes };
    let totalValue = 0;
    const issueLine = async (variantId: string, qtyMilli: number, batchId: string | null) => {
      if (qtyMilli <= 0) return { batchId: null, unitCostPaisa: null, valuePaisa: 0 };
      const issued = await ledger.issue(tx, context, {
        branchId: order.branchId,
        locationId: order.locationId,
        variantId,
        type: "production_out",
        qtyMilli,
        batchId,
        ref,
      });
      totalValue += issued.valuePaisa;
      const [only] = issued.parts;
      return {
        batchId: batchId ?? (issued.parts.length === 1 ? (only?.batchId ?? null) : null),
        unitCostPaisa: issued.unitCostPaisa,
        valuePaisa: issued.valuePaisa,
      };
    };
    for (const line of lines) {
      const standard = standardOf(line);
      const stated = given.get(line.variantId);
      const actual = stated ? stated.qtyMilli : standard;
      const result = await issueLine(line.variantId, actual, stated?.batchId ?? null);
      await repository.updateOrderItem(tx, line.id, {
        standardQtyMilli: standard,
        actualQtyMilli: actual,
        batchId: result.batchId,
        unitCostPaisa: result.unitCostPaisa,
        valuePaisa: result.valuePaisa,
      });
    }
    let lineNo = lines.reduce((max, line) => Math.max(max, line.lineNo), 0);
    for (const line of extra) {
      const result = await issueLine(line.variantId, line.qtyMilli, line.batchId);
      lineNo += 1;
      await repository.insertOrderItems(tx, [
        {
          id: newId(),
          orderId: id,
          lineNo,
          variantId: line.variantId,
          inRecipe: false,
          plannedQtyMilli: 0,
          standardQtyMilli: 0,
          actualQtyMilli: line.qtyMilli,
          batchId: result.batchId,
          unitCostPaisa: result.unitCostPaisa,
          valuePaisa: result.valuePaisa,
        },
      ]);
    }
    // The finished goods' batch: production date, expiry from the shelf life, MRP.
    const shelfLife = recipe.shelfLifeDays ?? outputFact.shelfLifeDays;
    const expiryDate =
      body.expiryDate ?? (shelfLife !== null ? addBusinessDays(businessDate, shelfLife) : null);
    if (expiryDate !== null && expiryDate < businessDate) {
      throw invalid("expiryDate", "Expires before it was made");
    }
    const variant = (await repository.variantFacts(tx, [order.outputVariantId])).get(
      order.outputVariantId,
    );
    if (!variant) throw notFound("Product");
    if (variant.trackExpiry && expiryDate === null) {
      throw invalid("expiryDate", "This item tracks expiry: give the expiry date or a shelf life");
    }
    if (body.mrpPaisa !== null && variant.pricePaisa > body.mrpPaisa) {
      throw ruleError(
        BUSINESS_RULES.PRICE_ABOVE_MRP,
        `${variant.sku} sells for more than this MRP; lower the price first`,
        { field: "mrpPaisa", pricePaisa: variant.pricePaisa, mrpPaisa: body.mrpPaisa },
      );
    }
    const newBatch =
      body.batchNo !== null || expiryDate !== null || body.mrpPaisa !== null
        ? {
            batchNo: body.batchNo ?? order.number,
            expiryDate,
            manufactureDate: businessDate,
            mrpPaisa: body.mrpPaisa,
          }
        : null;
    const received = await ledger.receive(tx, context, {
      branchId: order.branchId,
      locationId: order.locationId,
      variantId: order.outputVariantId,
      type: "production_in",
      qtyMilli: body.outputQtyMilli,
      valuePaisa: totalValue,
      newBatch,
      ref,
    });
    await repository.updateOrder(tx, id, {
      status: "completed",
      businessDate,
      outputQtyMilli: body.outputQtyMilli,
      rejectedQtyMilli: body.rejectedQtyMilli,
      outputBatchId: received.batchId,
      outputUnitCostPaisa: received.unitCostPaisa,
      outputValuePaisa: totalValue,
      completedAt: new Date(),
      completedBy: context.actor.id,
      ...(order.startedAt ? {} : { startedAt: new Date(), startedBy: context.actor.id }),
      ...(body.notes !== null ? { notes: body.notes } : {}),
    });
    await audit.record(tx, context, {
      action: "production_order.completed",
      entityType: "production_order",
      entityId: id,
      branchId: order.branchId,
      before: { status: order.status },
      after: {
        number: order.number,
        outputQtyMilli: body.outputQtyMilli,
        rejectedQtyMilli: body.rejectedQtyMilli,
        valuePaisa: totalValue,
        expiryDate,
      },
    });
  });
  return getOrder(context, id);
}

// Planning, sheet, labels (PRD-02) -----------------------------------------------------------------

export async function suggestions(
  context: AuthedContext,
  branchId: string,
  date: string,
): Promise<ProductionSuggestionDto[]> {
  assertBranchInScope(context, branchId);
  const config = await getSetting("inventory.productionPlanning", branchId);
  const active = await repository.activeRecipes(db);
  const outputIds = active.map((row) => row.outputVariantId);
  const from = addBusinessDays(date, -7 * config.lookbackWeeks);
  const to = addBusinessDays(date, -1);
  const [sales, stock, planned, variants] = await Promise.all([
    repository.dailySales(db, branchId, outputIds, from, to),
    repository.branchStock(db, branchId, outputIds),
    repository.plannedOutput(db, branchId, date),
    lineVariants(db, outputIds),
  ]);
  return active.map((recipe) => {
    const forecast = weekdayForecast({
      targetDate: date,
      lookbackWeeks: config.lookbackWeeks,
      sales: sales.get(recipe.outputVariantId) ?? new Map(),
    });
    const onHandMilli = Math.max(stock.get(recipe.outputVariantId)?.onHandMilli ?? 0, 0);
    const plannedMilli = planned.get(recipe.outputVariantId) ?? 0;
    const suggestion = productionSuggestion({
      forecastMilli: forecast.forecastMilli,
      safetyBp: config.safetyBp,
      onHandMilli,
      plannedMilli,
      batchOutputMilli: recipe.batchOutputQtyMilli,
    });
    return {
      recipe: { id: recipe.id, code: recipe.code, name: recipe.name },
      outputVariant: requireVariant(variants, recipe.outputVariantId),
      batchOutputQtyMilli: recipe.batchOutputQtyMilli,
      forecastMilli: forecast.forecastMilli,
      samples: forecast.samples,
      safetyBp: config.safetyBp,
      onHandMilli,
      plannedMilli,
      needMilli: suggestion.needMilli,
      batches: suggestion.batches,
      suggestedMilli: suggestion.suggestedMilli,
    };
  });
}

export async function sheet(
  context: AuthedContext,
  branchId: string,
  date: string,
): Promise<ProductionSheetDto> {
  assertBranchInScope(context, branchId);
  const { rows } = await repository.listOrders(
    db,
    and(
      eq(productionOrders.branchId, branchId),
      eq(productionOrders.plannedDate, date),
      inArray(productionOrders.status, ["planned", "in_progress", "completed"]),
    ),
    [asc(productionOrders.number)],
    null,
  );
  const orders = await orderDtos(context, db, rows);
  const open = new Set(rows.filter((row) => row.status !== "completed").map((row) => row.id));
  const items = (await repository.orderItemsOf(db, [...open])).filter((item) => item.inRecipe);
  const required = new Map<string, number>();
  for (const item of items) {
    required.set(item.variantId, (required.get(item.variantId) ?? 0) + item.plannedQtyMilli);
  }
  const [stock, variants, branches] = await Promise.all([
    repository.branchStock(db, branchId, [...required.keys()]),
    lineVariants(db, [...required.keys()]),
    branchRefs(db, [branchId]),
  ]);
  const branch = branches.get(branchId);
  if (!branch) throw notFound("Branch");
  return {
    branch,
    date,
    orders,
    ingredients: [...required.entries()]
      .map(([variantId, requiredMilli]) => {
        const onHandMilli = Math.max(stock.get(variantId)?.onHandMilli ?? 0, 0);
        return {
          variant: requireVariant(variants, variantId),
          requiredMilli,
          onHandMilli,
          shortMilli: Math.max(requiredMilli - onHandMilli, 0),
        };
      })
      .sort((a, b) => a.variant.productName.localeCompare(b.variant.productName)),
  };
}

/**
 * The finished goods' labels: the pack label content (registration, net quantity, MRP, pack date =
 * production date, expiry, packer) plus the ingredients, largest quantity first.
 */
export async function labels(context: AuthedContext, id: string): Promise<ProductionLabelDto[]> {
  const order = await visibleOrder(context, id);
  if (
    order.status !== "completed" ||
    order.businessDate === null ||
    order.outputQtyMilli === null
  ) {
    throw orderState("Labels are printed for a completed production order", {
      status: order.status,
    });
  }
  const items = (await repository.orderItemsOf(db, [id]))
    .filter((item) => (item.actualQtyMilli ?? 0) > 0)
    .sort((a, b) => (b.actualQtyMilli ?? 0) - (a.actualQtyMilli ?? 0));
  const [facts, ingredientNames, batches, business, branch] = await Promise.all([
    repacksRepository.labelFacts(db, [order.outputVariantId]),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(db, [order.outputBatchId]),
    getBusiness(),
    findBranch(db, order.branchId),
  ]);
  const fact = facts.get(order.outputVariantId);
  if (!fact) throw notFound("Product");
  const batch = order.outputBatchId ? batches.get(order.outputBatchId) : undefined;
  const mrpPaisa = batch?.mrpPaisa ?? fact.mrpPaisa;
  const expiryDate =
    batch?.expiryDate ??
    (fact.shelfLifeDays !== null ? addBusinessDays(order.businessDate, fact.shelfLifeDays) : null);
  const packerAddress = branch?.address ?? business.address;
  const piece = isPiece(fact);
  const gaps = [
    ...(fact.bfsaNo === null ? ["registrationNo"] : []),
    ...(mrpPaisa === null ? ["mrpPaisa"] : []),
    ...(expiryDate === null ? ["expiryDate"] : []),
    ...(packerAddress === null ? ["packerAddress"] : []),
  ];
  if (fact.bfsaValidUntil !== null && fact.bfsaValidUntil < order.businessDate) {
    throw ruleError(
      BUSINESS_RULES.REGISTRATION_EXPIRED,
      "The product's registration has expired; renew it before printing labels",
      { lines: [{ lineNo: 1, sku: fact.sku, registrationValidUntil: fact.bfsaValidUntil }] },
    );
  }
  if (gaps.length > 0 || fact.bfsaNo === null || mrpPaisa === null || expiryDate === null) {
    throw ruleError(
      BUSINESS_RULES.LABEL_INCOMPLETE,
      "These labels would lack content the law requires; complete the product first",
      { lines: [{ lineNo: 1, sku: fact.sku, missing: gaps }] },
    );
  }
  return [
    {
      lineNo: 1,
      sku: fact.sku,
      productName: fact.productName,
      productNameBn: fact.productNameBn,
      variantName: fact.variantName,
      barcode: fact.barcode,
      netQuantity: piece
        ? { qtyMilli: MILLI, unitCode: fact.unitCode }
        : { qtyMilli: order.outputQtyMilli, unitCode: fact.unitCode },
      mrpPaisa,
      packDate: order.businessDate,
      expiryDate,
      batchNo: batch?.batchNo ?? null,
      registrationNo: fact.bfsaNo,
      registrationValidUntil: fact.bfsaValidUntil,
      packer: { name: business.legalName ?? business.name, address: packerAddress ?? "" },
      copies: piece ? Math.trunc(order.outputQtyMilli / MILLI) : 1,
      ingredients: items.map((item) => {
        const variant = ingredientNames.get(item.variantId);
        return variant ? variant.productName : "";
      }),
      productionOrderNumber: order.number,
    },
  ];
}

// Variance (PRD-01) -------------------------------------------------------------------------------

export async function variance(
  context: AuthedContext,
  query: z.output<typeof productionVarianceQuerySchema>,
): Promise<ProductionVarianceDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = scopeOf(context);
  const { rows } = await repository.listOrders(
    db,
    and(
      eq(productionOrders.status, "completed"),
      scope === "all"
        ? undefined
        : scope.length
          ? inArray(productionOrders.branchId, scope)
          : sql`false`,
      query.branchId ? eq(productionOrders.branchId, query.branchId) : undefined,
      query.recipeId ? eq(productionOrders.recipeId, query.recipeId) : undefined,
      sql`${productionOrders.businessDate} between ${query.from}::date and ${query.to}::date`,
    ),
    [asc(productionOrders.businessDate)],
    null,
  );
  const items = await repository.orderItemsOf(
    db,
    rows.map((row) => row.id),
  );
  const [recipeRows, variants] = await Promise.all([
    repository.recipesByIds(
      db,
      rows.map((row) => row.recipeId),
    ),
    lineVariants(db, [
      ...rows.map((row) => row.outputVariantId),
      ...items.map((item) => item.variantId),
    ]),
  ]);
  const withCost = canSeeCost(context);
  const groups = new Map<string, OrderRow[]>();
  for (const row of rows) groups.set(row.recipeId, [...(groups.get(row.recipeId) ?? []), row]);
  const result: ProductionVarianceDto["recipes"][number][] = [];
  for (const [recipeId, orders] of groups) {
    const recipe = recipeRows.find((candidate) => candidate.id === recipeId);
    const first = orders[0];
    if (!recipe || !first) continue;
    const ids = new Set(orders.map((order) => order.id));
    const own = items.filter((item) => ids.has(item.orderId));
    const sum = (pick: (order: OrderRow) => number) =>
      orders.reduce((total, order) => total + pick(order), 0);
    const plannedMilli = sum((order) => order.plannedQtyMilli);
    const outputMilli = sum((order) => order.outputQtyMilli ?? 0);
    const rejectedMilli = sum((order) => order.rejectedQtyMilli ?? 0);
    const valuePaisa = sum((order) => order.outputValuePaisa ?? 0);
    // The declaration in force is per branch: compared only when one branch is asked for.
    const declared = query.branchId
      ? await repository.declarationInForce(db, query.branchId, recipe.outputVariantId)
      : undefined;
    const byVariant = new Map<string, { standard: number; actual: number }>();
    for (const item of own) {
      const entry = byVariant.get(item.variantId) ?? { standard: 0, actual: 0 };
      entry.standard += item.standardQtyMilli ?? 0;
      entry.actual += item.actualQtyMilli ?? 0;
      byVariant.set(item.variantId, entry);
    }
    const made = outputMilli + rejectedMilli;
    result.push({
      recipe: { id: recipe.id, code: recipe.code, name: recipe.name },
      outputVariant: requireVariant(variants, recipe.outputVariantId),
      orders: orders.length,
      plannedMilli,
      outputMilli,
      rejectedMilli,
      yieldBp: yieldBp(outputMilli, plannedMilli),
      ...(withCost
        ? {
            valuePaisa,
            unitCostPaisa:
              outputMilli > 0
                ? Number(divRoundHalfUp(BigInt(valuePaisa) * BigInt(MILLI), BigInt(outputMilli)))
                : null,
          }
        : {}),
      ingredients: [...byVariant.entries()].map(([variantId, entry]) => {
        const input = declared?.inputs.find((line) => line.variantId === variantId);
        return {
          variant: requireVariant(variants, variantId),
          standardMilli: entry.standard,
          actualMilli: entry.actual,
          varianceMilli: entry.actual - entry.standard,
          varianceBp:
            entry.standard > 0
              ? Number(
                  divRoundHalfUp(
                    BigInt(entry.actual - entry.standard) * 10_000n,
                    BigInt(entry.standard),
                  ),
                )
              : null,
          declaredMilli:
            input && declared
              ? ingredientRequirement({
                  qtyPerBatchMilli: input.grossQtyMilli,
                  wastageBp: 0,
                  batchOutputMilli: declared.declaration.outputQtyMilli,
                  outputMilli: made,
                })
              : null,
        };
      }),
    });
  }
  return { from: query.from, to: query.to, recipes: result };
}
