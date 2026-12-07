import { createDefaultCashAccounts } from "../accounting/default-cash-accounts";
import {
  branchLegalIssues,
  BUSINESS_RULES,
  businessDateOf,
  closingRuleStatus,
  CONFLICT_REASONS,
  SHOP_CLOSING_TIME,
  type BranchDto,
  type createBranchBodySchema,
  type LegalEntityRefDto,
  type RegionRefDto,
  type updateBranchBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import {
  AppError,
  conflictError,
  duplicateError,
  forbidden,
  notFound,
  ruleError,
} from "../../lib/errors";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { createDefaultLocations } from "../inventory/default-locations";
import * as branchesRepository from "./branches.repository";
import type { BranchRow } from "./branches.repository";
import { createBranchSeries, setBranchInvoicePrefix } from "./number-series.service";
import { branchHasPostings, entityRefs } from "./legal-entities.repository";
import { entityForBranch } from "./legal-entities.service";
import { regionRefs, regionSubtreeIds, requireActiveRegion } from "./regions.service";

type CreateBranchInput = z.output<typeof createBranchBodySchema>;
type UpdateBranchInput = z.output<typeof updateBranchBodySchema>;

export interface BranchRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** The given branches, all existing and active; used when assigning branches to people. */
export async function requireActiveBranches(
  ids: readonly string[],
  database: DbOrTx = db,
): Promise<BranchRef[]> {
  if (ids.length === 0) return [];
  const rows = await branchesRepository.findBranches(database, ids);
  if (rows.length !== new Set(ids).size) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "branchIds", message: "One of the branches does not exist" },
    ]);
  }
  const inactive = rows.find((row) => !row.isActive);
  if (inactive) {
    throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, `Branch ${inactive.code} is deactivated`, {
      field: "branchIds",
    });
  }
  return rows.map(({ id, code, name }) => ({ id, code, name }));
}

function toDto(
  row: BranchRow,
  terminalCount: number,
  region: RegionRefDto | null,
  legalEntity: LegalEntityRefDto | undefined,
): BranchDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    address: row.address,
    location: row.location ?? null,
    phone: row.phone,
    email: row.email,
    openingHours: row.openingHours,
    isActive: row.isActive,
    terminalCount,
    region,
    format: row.format,
    sizeClass: row.sizeClass,
    sellingAreaSqft: row.sellingAreaSqft,
    hasFreshSection: row.hasFreshSection,
    counterCount: row.counterCount,
    staffingTemplate: row.staffingTemplate,
    bin: row.bin,
    vatRegistrationType: row.vatRegistrationType,
    vatRegisteredAddress: row.vatRegisteredAddress,
    invoicePrefix: row.invoicePrefix,
    closingRule: {
      closesBy: SHOP_CLOSING_TIME,
      exempt: row.closingRuleExempt,
      exemptionRef: row.closingRuleExemptionRef,
      exemptUntil: row.closingRuleExemptUntil,
      status: closingRuleStatus(row, businessDateOf(new Date())),
    },
    nearSensitiveSite: row.nearSensitiveSite,
    ...(legalEntity ? { legalEntity } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function withCounts(rows: readonly BranchRow[]): Promise<BranchDto[]> {
  const [counts, regions, entities] = await Promise.all([
    branchesRepository.terminalCounts(
      db,
      rows.map((row) => row.id),
    ),
    regionRefs(rows.map((row) => row.regionId)),
    entityRefs(
      db,
      rows.map((row) => row.legalEntityId),
    ),
  ]);
  return rows.map((row) =>
    toDto(
      row,
      counts.get(row.id) ?? 0,
      row.regionId ? (regions.get(row.regionId) ?? null) : null,
      entities.get(row.legalEntityId),
    ),
  );
}

function canSee(context: AuthedContext, branchId: string): boolean {
  return context.actor.branchIds === "all" || context.actor.branchIds.has(branchId);
}

/** A branch the actor may see, or 404. */
export async function loadVisible(context: AuthedContext, id: string): Promise<BranchRow> {
  const row = await branchesRepository.findBranch(db, id);
  if (!row || !canSee(context, id)) throw notFound("Branch");
  return row;
}

function snapshot(row: BranchRow) {
  return {
    code: row.code,
    name: row.name,
    type: row.type,
    address: row.address,
    location: row.location ?? null,
    phone: row.phone,
    email: row.email,
    openingHours: row.openingHours,
    isActive: row.isActive,
    regionId: row.regionId,
    format: row.format,
    sizeClass: row.sizeClass,
    sellingAreaSqft: row.sellingAreaSqft,
    hasFreshSection: row.hasFreshSection,
    counterCount: row.counterCount,
    staffingTemplate: row.staffingTemplate,
    bin: row.bin,
    vatRegistrationType: row.vatRegistrationType,
    vatRegisteredAddress: row.vatRegisteredAddress,
    invoicePrefix: row.invoicePrefix,
    closingRuleExempt: row.closingRuleExempt,
    closingRuleExemptionRef: row.closingRuleExemptionRef,
    closingRuleExemptUntil: row.closingRuleExemptUntil,
    nearSensitiveSite: row.nearSensitiveSite,
    legalEntityId: row.legalEntityId,
  };
}

function assertLegalFields(branch: Parameters<typeof branchLegalIssues>[0]): void {
  const issues = branchLegalIssues(branch);
  if (issues.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", issues);
  }
}

export async function list(
  context: AuthedContext,
  query: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    regionId?: string | undefined;
    legalEntityId?: string | undefined;
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "createdAt"; direction: "asc" | "desc" };
  },
): Promise<{ rows: BranchDto[]; total: number }> {
  const { page, pageSize, sort, regionId, ...filters } = query;
  const regionIds = regionId ? await regionSubtreeIds(regionId) : undefined;
  const result = await branchesRepository.listBranches(
    db,
    { ...filters, regionIds, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await withCounts(result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<BranchDto> {
  const [dto] = await withCounts([await loadVisible(context, id)]);
  if (!dto) throw notFound("Branch");
  return dto;
}

/** Creates a branch (ORG-02) with its document number series. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: CreateBranchInput,
): Promise<{ branch: BranchDto; created: boolean }> {
  // A new branch lies outside every branch-scoped user's access, like other company-wide data.
  if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can create a branch");
  }
  const existing = await branchesRepository.findBranch(db, body.id);
  if (existing) {
    const same = existing.code === body.code && existing.name === body.name;
    if (!same)
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different branch already has this id");
    return { branch: await get(context, existing.id), created: false };
  }
  assertLegalFields(body);
  if (body.regionId) await requireActiveRegion(body.regionId, "regionId");
  if (await branchesRepository.isCodeTaken(db, body.code)) {
    throw duplicateError("code", "Another branch already uses this code");
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const branch = await branchesRepository.insertBranch(tx, {
        ...body,
        ...(await entityForBranch(tx, body.legalEntityId).then((legalEntityId) =>
          legalEntityId ? { legalEntityId } : {},
        )),
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await createBranchSeries(tx, branch.id);
      await createDefaultLocations(tx, branch.id, context.actor.id);
      await createDefaultCashAccounts(tx, branch.id, context.actor.id);
      await audit.record(tx, context, {
        action: "branch.created",
        entityType: "branch",
        entityId: branch.id,
        branchId: branch.id,
        after: snapshot(branch),
      });
      return branch;
    });
    const [dto] = await withCounts([row]);
    if (!dto) throw notFound("Branch");
    return { branch: dto, created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "branches_code_uq")) {
      throw duplicateError("code", "Another branch already uses this code");
    }
    throw error;
  }
}

/**
 * Edits a branch (ORG-02, 10, 12, 15). A new invoice prefix is applied to the invoice series of
 * every counter of the branch in the same transaction, so printed invoices carry it at once.
 */
export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateBranchInput,
): Promise<BranchDto> {
  const current = await loadVisible(context, id);
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this branch. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  assertLegalFields({ ...current, ...changes });
  // WMS-01: a warehouse has no tills, so a branch with counters cannot become one.
  if (changes.type === "warehouse" && current.type !== "warehouse") {
    const tills = (await branchesRepository.terminalCounts(db, [id])).get(id) ?? 0;
    if (tills > 0) {
      throw ruleError(
        BUSINESS_RULES.WAREHOUSE_NO_TILLS,
        `Deactivate the branch's ${tills} counter${tills === 1 ? "" : "s"} first: a warehouse has no tills`,
        { activeTerminals: tills },
      );
    }
  }
  if (changes.regionId && changes.regionId !== current.regionId) {
    await requireActiveRegion(changes.regionId, "regionId");
  }
  // ORG-13: a branch changes company only before anything is posted in its books.
  if (changes.legalEntityId && changes.legalEntityId !== current.legalEntityId) {
    if (context.actor.branchIds !== "all") {
      throw forbidden("Moving a branch to another entity needs access to every branch");
    }
    await entityForBranch(db, changes.legalEntityId);
    if (await branchHasPostings(db, id)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        {
          path: "legalEntityId",
          message: "The branch already has postings under its entity; open a new branch instead",
        },
      ]);
    }
  }
  const row = await db.transaction(async (tx) => {
    const updated = await branchesRepository.updateBranch(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const reprefixedSeries =
      changes.invoicePrefix !== undefined && changes.invoicePrefix !== current.invoicePrefix
        ? await setBranchInvoicePrefix(tx, id, changes.invoicePrefix)
        : 0;
    await audit.record(tx, context, {
      action: "branch.updated",
      entityType: "branch",
      entityId: id,
      branchId: id,
      before: snapshot(current),
      after: { ...snapshot(updated), ...(reprefixedSeries > 0 ? { reprefixedSeries } : {}) },
    });
    return updated;
  });
  const [dto] = await withCounts([row]);
  if (!dto) throw notFound("Branch");
  return dto;
}

/**
 * Deactivates a branch: nobody can act in it any more (requireBranch answers BRANCH_INACTIVE),
 * but its documents and history stay. The last active branch cannot be deactivated.
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<BranchDto> {
  const current = await loadVisible(context, id);
  if (current.isActive === isActive) return get(context, id);
  if (!isActive && (await branchesRepository.countOtherActiveBranches(db, id)) === 0) {
    throw ruleError(BUSINESS_RULES.LAST_BRANCH, "The last active branch cannot be deactivated");
  }
  if (!isActive && context.actor.branchIds !== "all" && !context.actor.branchIds.has(id)) {
    throw forbidden("You do not have access to this branch");
  }
  await db.transaction(async (tx) => {
    await branchesRepository.updateBranch(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "branch.activated" : "branch.deactivated",
      entityType: "branch",
      entityId: id,
      branchId: id,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}
