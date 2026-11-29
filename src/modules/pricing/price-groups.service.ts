/**
 * Price groups (PRC-12): zone prices over regions. A branch takes the price of its region's group
 * (or the nearest parent region's), unless it has its own override:
 * branch override → group price → base price. Group prices change only through the price-change
 * service (history, schedule, MRP guard). Groups are company-wide: managing them needs access to
 * every branch, like regions (D-040).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type PriceGroupDto,
  type PriceGroupPriceDto,
  type PriceGroupRefDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, forbidden, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as groupsRepository from "./price-groups.repository";
import type { PriceGroupRow } from "./price-groups.repository";

export function assertCompanyWide(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden(
      "Price groups span branches; only users with access to every branch change them",
    );
  }
}

export function groupRef(row: Pick<PriceGroupRow, "id" | "code" | "name">): PriceGroupRefDto {
  return { id: row.id, code: row.code, name: row.name };
}

/** For each group: the regions it holds and how many branches take its prices. */
async function regionFacts(database: DbOrTx) {
  const [members, tree, branchRows] = await Promise.all([
    groupsRepository.memberships(database),
    groupsRepository.regionTree(database),
    groupsRepository.branchRegions(database),
  ]);
  const parentOf = new Map(tree.map((row) => [row.id, row.parentId]));
  const groupOfRegion = new Map(members.map((row) => [row.regionId, row.priceGroupId]));
  const branchCounts = new Map<string, number>();
  for (const branch of branchRows) {
    let regionId: string | null = branch.regionId;
    for (let guard = 0; regionId && guard < 5; guard += 1) {
      const groupId = groupOfRegion.get(regionId);
      if (groupId) {
        branchCounts.set(groupId, (branchCounts.get(groupId) ?? 0) + 1);
        break;
      }
      regionId = parentOf.get(regionId) ?? null;
    }
  }
  return { members, branchCounts };
}

async function toDtos(rows: readonly PriceGroupRow[]): Promise<PriceGroupDto[]> {
  const [{ members, branchCounts }, priceCounts] = await Promise.all([
    regionFacts(db),
    groupsRepository.priceCounts(
      db,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => ({
    ...groupRef(row),
    isActive: row.isActive,
    regions: members
      .filter((member) => member.priceGroupId === row.id)
      .map((member) => ({ id: member.regionId, code: member.regionCode, name: member.regionName })),
    branchCount: branchCounts.get(row.id) ?? 0,
    priceCount: priceCounts.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function dtoOf(id: string): Promise<PriceGroupDto> {
  const row = await groupsRepository.findGroup(db, id);
  if (!row) throw notFound("Price group");
  const [dto] = await toDtos([row]);
  if (!dto) throw notFound("Price group");
  return dto;
}

export async function list(
  _context: AuthedContext,
  query: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    page: number;
    pageSize: number;
    sort: { field: "code" | "name"; direction: "asc" | "desc" };
  },
): Promise<{ rows: PriceGroupDto[]; total: number }> {
  const result = await groupsRepository.listGroups(db, query, query);
  return { rows: await toDtos(result.rows), total: result.total };
}

export function get(_context: AuthedContext, id: string): Promise<PriceGroupDto> {
  return dtoOf(id);
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "price_groups_code_uq")) {
    throw duplicateError("code", "Another price group has this code");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "price_groups_name_lower_uq")) {
    throw duplicateError("name", "Another price group has this name");
  }
  throw error;
}

export async function create(
  context: AuthedContext,
  body: { id: string; code: string; name: string },
): Promise<{ group: PriceGroupDto; created: boolean }> {
  assertCompanyWide(context);
  const existing = await groupsRepository.findGroup(db, body.id);
  if (existing) {
    if (existing.code !== body.code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different price group has this id");
    }
    return { group: await dtoOf(existing.id), created: false };
  }
  if (await groupsRepository.isTaken(db, { code: body.code })) {
    throw duplicateError("code", "Another price group has this code");
  }
  if (await groupsRepository.isTaken(db, { name: body.name })) {
    throw duplicateError("name", "Another price group has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const row = await groupsRepository.insertGroup(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "price_group.created",
        entityType: "price_group",
        entityId: row.id,
        branchId: null,
        after: { code: row.code, name: row.name },
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { group: await dtoOf(body.id), created: true };
}

async function lockForChange(
  tx: Tx,
  id: string,
  ifUnmodifiedSince?: string,
): Promise<PriceGroupRow> {
  const row = await groupsRepository.lockGroup(tx, id);
  if (!row) throw notFound("Price group");
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this price group. Reload and try again.",
    );
  }
  return row;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: { name: string; ifUnmodifiedSince?: string | undefined },
): Promise<PriceGroupDto> {
  assertCompanyWide(context);
  if (await groupsRepository.isTaken(db, { name: body.name }, id)) {
    throw duplicateError("name", "Another price group has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const current = await lockForChange(tx, id, body.ifUnmodifiedSince);
      const updated = await groupsRepository.updateGroup(tx, id, {
        name: body.name,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "price_group.updated",
        entityType: "price_group",
        entityId: id,
        branchId: null,
        before: { name: current.name },
        after: { name: updated.name },
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return dtoOf(id);
}

/** A deactivated group gives no prices: its branches fall back to the base price. */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
): Promise<PriceGroupDto> {
  assertCompanyWide(context);
  await db.transaction(async (tx) => {
    const current = await lockForChange(tx, id);
    if (current.isActive === isActive) return;
    await groupsRepository.updateGroup(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "price_group.status_changed",
      entityType: "price_group",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
    });
  });
  return dtoOf(id);
}

/**
 * Sets the regions whose branches take the group's prices (sub-regions follow their parent). A
 * region belongs to at most one group: one in another group is refused, never moved silently.
 */
export async function setRegions(
  context: AuthedContext,
  id: string,
  regionIds: readonly string[],
): Promise<PriceGroupDto> {
  assertCompanyWide(context);
  await db.transaction(async (tx) => {
    const current = await lockForChange(tx, id);
    if (!current.isActive && regionIds.length > 0) {
      throw ruleError(BUSINESS_RULES.PRICE_GROUP_INACTIVE, "This price group is deactivated");
    }
    const found = await groupsRepository.findRegions(tx, regionIds);
    for (const regionId of regionIds) {
      const region = found.find((row) => row.id === regionId);
      if (!region) throw notFound("Region");
      if (!region.isActive) {
        throw ruleError(BUSINESS_RULES.REGION_INACTIVE, `Region ${region.code} is deactivated`, {
          regionId,
        });
      }
    }
    const members = await groupsRepository.memberships(tx);
    const taken = members.find(
      (member) => regionIds.includes(member.regionId) && member.priceGroupId !== id,
    );
    if (taken) {
      throw ruleError(
        BUSINESS_RULES.PRICE_GROUP_REGION_TAKEN,
        `Region ${taken.regionCode} is in another price group; remove it there first`,
        { regionId: taken.regionId, priceGroupId: taken.priceGroupId },
      );
    }
    const before = members
      .filter((member) => member.priceGroupId === id)
      .map((member) => member.regionId)
      .sort();
    await groupsRepository.setRegions(tx, id, regionIds, context.actor.id);
    await groupsRepository.updateGroup(tx, id, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "price_group.regions_changed",
      entityType: "price_group",
      entityId: id,
      branchId: null,
      before: { regionIds: before },
      after: { regionIds: [...regionIds].sort() },
    });
  });
  return dtoOf(id);
}

export async function prices(
  _context: AuthedContext,
  id: string,
  query: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
): Promise<{ rows: PriceGroupPriceDto[]; total: number }> {
  if (!(await groupsRepository.findGroup(db, id))) throw notFound("Price group");
  const result = await groupsRepository.listPrices(db, id, query);
  return {
    total: result.total,
    rows: result.rows.flatMap(({ price, sku, variantName, basePricePaisa, productName }) =>
      price.pricePaisa === null
        ? []
        : [
            {
              variant: { id: price.variantId, sku, name: variantName },
              productName,
              pricePaisa: price.pricePaisa,
              basePricePaisa,
              updatedAt: price.updatedAt.toISOString(),
            },
          ],
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// For the catalog, search and the POS

export interface BranchGroupPrices {
  readonly group: PriceGroupRefDto | null;
  readonly prices: ReadonlyMap<string, number>;
}

/** The branch's price group and its prices of these SKUs (empty when the branch has none). */
export async function branchGroupPrices(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<BranchGroupPrices> {
  const group = await groupsRepository.groupOfBranch(database, branchId);
  if (!group) return { group: null, prices: new Map() };
  return {
    group: groupRef(group),
    prices: await groupsRepository.pricesOf(database, group.id, variantIds),
  };
}

/** A group price of the SKU above a proposed MRP, for the MRP guard (docs/07 §3.2). */
export function groupPriceAbove(database: DbOrTx, variantId: string, mrpPaisa: number) {
  return groupsRepository.priceAbove(database, variantId, mrpPaisa);
}
