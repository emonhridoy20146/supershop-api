/**
 * AUTH-11 (D-147): a user's data scope by region (and its sub-regions) and by legal entity, on
 * top of their branches. Grants are resolved to branches when access is loaded, so branches
 * added there later are covered. Only a user who sees every branch grants them.
 */
import type { setUserScopesBodySchema } from "@supershop/shared";
import { asc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import type { DbOrTx, Tx } from "../../db/client";
import { legalEntities, regions, userLegalEntities, userRegions } from "../../db/schema";
import { AppError, forbidden } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";

type Ref = { id: string; code: string; name: string };

export async function scopesOf(
  database: DbOrTx,
  userId: string,
): Promise<{ regions: Ref[]; legalEntities: Ref[] }> {
  const [regionRows, entityRows] = await Promise.all([
    database
      .select({ id: regions.id, code: regions.code, name: regions.name })
      .from(userRegions)
      .innerJoin(regions, eq(regions.id, userRegions.regionId))
      .where(eq(userRegions.userId, userId))
      .orderBy(asc(regions.code)),
    database
      .select({ id: legalEntities.id, code: legalEntities.code, name: legalEntities.name })
      .from(userLegalEntities)
      .innerJoin(legalEntities, eq(legalEntities.id, userLegalEntities.legalEntityId))
      .where(eq(userLegalEntities.userId, userId))
      .orderBy(asc(legalEntities.code)),
  ]);
  return { regions: regionRows, legalEntities: entityRows };
}

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** Replaces the grants (inside the caller's transaction, after its checks). */
export async function replaceScopes(
  tx: Tx,
  context: AuthedContext,
  userId: string,
  body: z.output<typeof setUserScopesBodySchema>,
): Promise<{ before: { regions: string[]; legalEntities: string[] }; after: typeof body }> {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Regions and legal entities are granted by users with access to every branch");
  }
  if (body.regionIds.length > 0) {
    const found = await tx
      .select({ id: regions.id, isActive: regions.isActive })
      .from(regions)
      .where(inArray(regions.id, body.regionIds));
    if (found.length !== body.regionIds.length || found.some((row) => !row.isActive)) {
      throw invalid("regionIds", "Choose active regions");
    }
  }
  if (body.legalEntityIds.length > 0) {
    const found = await tx
      .select({ id: legalEntities.id, isActive: legalEntities.isActive })
      .from(legalEntities)
      .where(inArray(legalEntities.id, body.legalEntityIds));
    if (found.length !== body.legalEntityIds.length || found.some((row) => !row.isActive)) {
      throw invalid("legalEntityIds", "Choose active legal entities");
    }
  }
  const current = await scopesOf(tx, userId);
  await tx.delete(userRegions).where(eq(userRegions.userId, userId));
  await tx.delete(userLegalEntities).where(eq(userLegalEntities.userId, userId));
  if (body.regionIds.length > 0) {
    await tx
      .insert(userRegions)
      .values(
        body.regionIds.map((regionId) => ({ userId, regionId, createdBy: context.actor.id })),
      );
  }
  if (body.legalEntityIds.length > 0) {
    await tx.insert(userLegalEntities).values(
      body.legalEntityIds.map((legalEntityId) => ({
        userId,
        legalEntityId,
        createdBy: context.actor.id,
      })),
    );
  }
  await audit.record(tx, context, {
    action: "user.scopes_changed",
    entityType: "user",
    entityId: userId,
    before: {
      regions: current.regions.map((row) => row.code),
      legalEntities: current.legalEntities.map((row) => row.code),
    },
    after: { regionIds: body.regionIds, legalEntityIds: body.legalEntityIds },
  });
  return {
    before: {
      regions: current.regions.map((row) => row.id),
      legalEntities: current.legalEntities.map((row) => row.id),
    },
    after: body,
  };
}
