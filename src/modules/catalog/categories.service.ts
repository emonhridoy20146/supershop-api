import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  MAX_CATEGORY_DEPTH,
  type CategoryDto,
  type CategoryRefDto,
  type FileRefDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import {
  attachToOwner,
  detachFromOwner,
  fileRef,
  requireFreeFileFor,
} from "../files/files.service";
import * as categoriesRepository from "./categories.repository";
import type { CategoryRow } from "./categories.repository";
import { assertFresh, fieldError, uniqueSlug } from "./common";

/**
 * Product categories (CAT-01): a tree of at most three levels. Names are unique among siblings;
 * a product list filtered by a category includes every category below it.
 */

type CategoryMap = ReadonlyMap<string, CategoryRow>;

const OWNER_TYPE = "category";

export async function categoryMap(database: DbOrTx = db): Promise<Map<string, CategoryRow>> {
  const rows = await categoriesRepository.allCategories(database);
  return new Map(rows.map((row) => [row.id, row]));
}

function pathOf(map: CategoryMap, row: CategoryRow): string[] {
  const names: string[] = [];
  let current: CategoryRow | undefined = row;
  for (let guard = 0; current && guard <= MAX_CATEGORY_DEPTH; guard += 1) {
    names.unshift(current.name);
    current = current.parentId ? map.get(current.parentId) : undefined;
  }
  return names;
}

function childrenOf(map: CategoryMap, id: string): CategoryRow[] {
  return [...map.values()].filter((row) => row.parentId === id);
}

/** The category and every category below it. */
function subtreeOf(map: CategoryMap, id: string): CategoryRow[] {
  const result: CategoryRow[] = [];
  const pending = [id];
  while (pending.length > 0) {
    const next = pending.pop();
    const row = next ? map.get(next) : undefined;
    if (!row) continue;
    result.push(row);
    pending.push(...childrenOf(map, row.id).map((child) => child.id));
  }
  return result;
}

/** Ids of a category and all categories below it (empty when it does not exist). */
export async function categorySubtreeIds(id: string, database: DbOrTx = db): Promise<string[]> {
  return subtreeOf(await categoryMap(database), id).map((row) => row.id);
}

/** `{ id, name, path }` of a category, for DTOs of products. */
export function categoryRef(map: CategoryMap, id: string): CategoryRefDto {
  const row = map.get(id);
  return row ? { id: row.id, name: row.name, path: pathOf(map, row) } : { id, name: "", path: [] };
}

/** An existing, active category a product or sub-category may be placed in. */
export async function requireActiveCategory(
  id: string,
  field: string,
  database: DbOrTx = db,
): Promise<CategoryRow> {
  const row = await categoriesRepository.findCategory(database, id);
  return assertUsableCategory(row, field);
}

/**
 * The same check inside a transaction that is about to reference the category: the row is
 * share-locked, so it cannot be deactivated before the transaction commits.
 */
export async function useActiveCategory(tx: Tx, id: string, field: string): Promise<CategoryRow> {
  return assertUsableCategory(await categoriesRepository.findCategoryShared(tx, id), field);
}

function assertUsableCategory(row: CategoryRow | undefined, field: string): CategoryRow {
  if (!row) throw fieldError(field, "This category does not exist");
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.CATEGORY_INACTIVE, `Category ${row.name} is deactivated`, {
      field,
    });
  }
  return row;
}

function toDto(
  map: CategoryMap,
  row: CategoryRow,
  productCounts: ReadonlyMap<string, number>,
  image: FileRefDto | null,
): CategoryDto {
  const parent = row.parentId ? map.get(row.parentId) : undefined;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    parent: parent ? { id: parent.id, name: parent.name } : null,
    path: pathOf(map, row),
    depth: row.depth,
    sortOrder: row.sortOrder,
    image,
    pointsExcluded: row.pointsExcluded,
    promotionExcluded: row.promotionExcluded,
    isActive: row.isActive,
    // Products of the category and of every category below it (blocked products left out).
    productCount: subtreeOf(map, row.id).reduce(
      (sum, member) => sum + (productCounts.get(member.id) ?? 0),
      0,
    ),
    childCount: childrenOf(map, row.id).filter((child) => child.isActive).length,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function toDtos(rows: readonly CategoryRow[]): Promise<CategoryDto[]> {
  const [map, counts] = await Promise.all([
    categoryMap(),
    categoriesRepository.productCountsByCategory(db),
  ]);
  return Promise.all(
    rows.map(async (row) => {
      const current = map.get(row.id) ?? row;
      return toDto(map, current, counts, await fileRef(current.imageFileId));
    }),
  );
}

function snapshot(row: CategoryRow) {
  return {
    name: row.name,
    slug: row.slug,
    parentId: row.parentId,
    depth: row.depth,
    sortOrder: row.sortOrder,
    imageFileId: row.imageFileId,
    pointsExcluded: row.pointsExcluded,
    promotionExcluded: row.promotionExcluded,
    isActive: row.isActive,
  };
}

export async function list(
  _context: AuthedContext,
  query: Parameters<typeof categoriesRepository.listCategories>[1] &
    Parameters<typeof categoriesRepository.listCategories>[2],
): Promise<{ rows: CategoryDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await categoriesRepository.listCategories(db, filters, { page, pageSize, sort });
  return { rows: await toDtos(result.rows), total: result.total };
}

async function load(id: string): Promise<CategoryRow> {
  const row = await categoriesRepository.findCategory(db, id);
  if (!row) throw notFound("Category");
  return row;
}

export async function get(_context: AuthedContext, id: string): Promise<CategoryDto> {
  const [dto] = await toDtos([await load(id)]);
  if (!dto) throw notFound("Category");
  return dto;
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "categories_slug_uq")) {
    throw duplicateError("slug", "Another category already uses this slug");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "categories_parent_name_uq")) {
    throw duplicateError("name", "Another category at this level already has this name");
  }
  throw error;
}

function depthError() {
  return ruleError(
    BUSINESS_RULES.CATEGORY_DEPTH,
    `Categories nest at most ${MAX_CATEGORY_DEPTH} levels deep`,
    { field: "parentId", maxDepth: MAX_CATEGORY_DEPTH },
  );
}

async function linkImage(
  tx: Tx,
  categoryId: string,
  previous: string | null,
  next: string | null,
): Promise<void> {
  if (previous === next) return;
  if (previous) await detachFromOwner(tx, previous, OWNER_TYPE, categoryId);
  if (next) await attachToOwner(tx, next, OWNER_TYPE, categoryId);
}

/** Creates a category (CAT-01). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    name: string;
    slug?: string | undefined;
    parentId: string | null;
    sortOrder: number;
    imageFileId: string | null;
    pointsExcluded: boolean;
    promotionExcluded: boolean;
  },
): Promise<{ category: CategoryDto; created: boolean }> {
  const existing = await categoriesRepository.findCategory(db, body.id);
  if (existing) {
    if (existing.name !== body.name || existing.parentId !== body.parentId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different category already has this id");
    }
    return { category: await get(context, existing.id), created: false };
  }
  const parent = body.parentId ? await requireActiveCategory(body.parentId, "parentId") : null;
  const depth = parent ? parent.depth + 1 : 1;
  if (depth > MAX_CATEGORY_DEPTH) throw depthError();
  if (await categoriesRepository.isSiblingNameTaken(db, body.parentId, body.name)) {
    throw duplicateError("name", "Another category at this level already has this name");
  }
  if (body.slug !== undefined && (await categoriesRepository.isSlugTaken(db, body.slug))) {
    throw duplicateError("slug", "Another category already uses this slug");
  }
  const owner = { type: OWNER_TYPE, id: body.id };
  if (body.imageFileId) {
    await requireFreeFileFor(body.imageFileId, "catalog_image", "imageFileId", owner);
  }
  const slug =
    body.slug ??
    (await uniqueSlug(body.name, "category", (candidate) =>
      categoriesRepository.isSlugTaken(db, candidate),
    ));
  try {
    await db.transaction(async (tx) => {
      // Checked again under a lock: the parent cannot be deactivated while this commits.
      if (body.parentId) await useActiveCategory(tx, body.parentId, "parentId");
      const now = new Date();
      const row = await categoriesRepository.insertCategory(tx, {
        id: body.id,
        name: body.name,
        slug,
        parentId: body.parentId,
        depth,
        sortOrder: body.sortOrder,
        imageFileId: body.imageFileId,
        pointsExcluded: body.pointsExcluded,
        promotionExcluded: body.promotionExcluded,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await linkImage(tx, row.id, null, row.imageFileId);
      await audit.record(tx, context, {
        action: "category.created",
        entityType: "category",
        entityId: row.id,
        branchId: null,
        after: snapshot(row),
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { category: await get(context, body.id), created: true };
}

/** Renames, re-orders or moves a category; a move keeps the whole subtree within three levels. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    slug?: string | undefined;
    parentId?: string | null | undefined;
    sortOrder?: number | undefined;
    imageFileId?: string | null | undefined;
    pointsExcluded?: boolean | undefined;
    promotionExcluded?: boolean | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<CategoryDto> {
  const current = await load(id);
  assertFresh(current, body.ifUnmodifiedSince, "category");
  const changes = changesOf(body);
  const parentId = changes.parentId !== undefined ? changes.parentId : current.parentId;
  const name = changes.name ?? current.name;
  if (
    (changes.name !== undefined || changes.parentId !== undefined) &&
    (await categoriesRepository.isSiblingNameTaken(db, parentId, name, id))
  ) {
    throw duplicateError("name", "Another category at this level already has this name");
  }
  if (
    changes.slug !== undefined &&
    (await categoriesRepository.isSlugTaken(db, changes.slug, id))
  ) {
    throw duplicateError("slug", "Another category already uses this slug");
  }
  if (changes.imageFileId) {
    await requireFreeFileFor(changes.imageFileId, "catalog_image", "imageFileId", {
      type: OWNER_TYPE,
      id,
    });
  }
  const moving = changes.parentId !== undefined && changes.parentId !== current.parentId;

  try {
    await db.transaction(async (tx) => {
      let depth = current.depth;
      if (moving) {
        const map = await categoryMap(tx);
        const subtree = subtreeOf(map, id);
        const newParent = changes.parentId
          ? await useActiveCategory(tx, changes.parentId, "parentId")
          : null;
        if (newParent && subtree.some((row) => row.id === newParent.id)) {
          throw ruleError(
            BUSINESS_RULES.CATEGORY_CYCLE,
            "A category cannot be moved below itself or one of its sub-categories",
            { field: "parentId" },
          );
        }
        depth = newParent ? newParent.depth + 1 : 1;
        const deepest = Math.max(...subtree.map((row) => row.depth)) - current.depth + depth;
        if (deepest > MAX_CATEGORY_DEPTH) throw depthError();
        await categoriesRepository.lockCategories(
          tx,
          subtree.map((row) => row.id),
        );
        const shift = depth - current.depth;
        for (const row of subtree) {
          if (row.id !== id) await categoriesRepository.setDepth(tx, row.id, row.depth + shift);
        }
      }
      const updated = await categoriesRepository.updateCategory(tx, id, {
        ...changes,
        depth,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await linkImage(tx, id, current.imageFileId, updated.imageFileId);
      await audit.record(tx, context, {
        action: "category.updated",
        entityType: "category",
        entityId: id,
        branchId: null,
        before: snapshot(current),
        after: snapshot(updated),
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return get(context, id);
}

/**
 * Deactivating needs an empty category: no active sub-categories and no products in it that can
 * still be sold or bought (blocked products do not count). Reactivating needs an active parent.
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<CategoryDto> {
  const current = await load(id);
  if (current.isActive === isActive) return get(context, id);
  await db.transaction(async (tx) => {
    await categoriesRepository.lockCategories(tx, [id]);
    if (isActive) {
      if (current.parentId) await useActiveCategory(tx, current.parentId, "parentId");
    } else {
      const map = await categoryMap(tx);
      const activeChildren = childrenOf(map, id).filter((child) => child.isActive).length;
      const activeProducts = await categoriesRepository.countOpenProductsIn(tx, id);
      if (activeChildren > 0 || activeProducts > 0) {
        throw ruleError(
          BUSINESS_RULES.CATEGORY_IN_USE,
          "Move the products and sub-categories out of this category first",
          { activeProducts, activeChildren },
        );
      }
    }
    await categoriesRepository.updateCategory(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "category.activated" : "category.deactivated",
      entityType: "category",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}
