/**
 * OPS-05 (task 7.16, D-184): feature flags with per-branch rollout. Each flag in the catalogue
 * runs at its default until set; setting it gives a business-wide state and a list of branch
 * exceptions (switch a feature on for two pilot branches first, or off where it misbehaves).
 * `api` flags are enforced where the feature lives through `isEnabled`; `client` flags are read
 * by the apps from `effective`.
 */
import {
  type EffectiveFeatureFlagsDto,
  FEATURE_FLAG_CATALOGUE,
  FEATURE_FLAG_KEYS,
  type FeatureFlagDto,
  type FeatureFlagKey,
  type setFeatureFlagBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { forbidden, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as repository from "./feature-flags.repository";

export async function list(): Promise<FeatureFlagDto[]> {
  const rows = await repository.allFlags(db);
  return FEATURE_FLAG_KEYS.map((key) => {
    const entry = FEATURE_FLAG_CATALOGUE[key];
    const row = rows.find((candidate) => candidate.key === key);
    const branches = (row?.branches ?? []) as { id: string; name: string; enabled: boolean }[];
    return {
      key,
      label: entry.label,
      description: entry.description,
      enforcedBy: entry.enforcedBy,
      defaultEnabled: entry.defaultEnabled,
      enabled: row ? row.enabled === true : entry.defaultEnabled,
      branches: branches.map((branch) => ({
        branch: { id: branch.id, name: branch.name },
        enabled: branch.enabled,
      })),
      updatedBy: row ? { id: String(row.updated_by), name: String(row.updated_name) } : null,
      updatedAt: row ? new Date(String(row.updated_at)).toISOString() : null,
    };
  });
}

export async function set(
  context: AuthedContext,
  key: FeatureFlagKey,
  body: z.output<typeof setFeatureFlagBodySchema>,
): Promise<FeatureFlagDto> {
  const branchIds = body.branches.map((branch) => branch.branchId);
  if ((await repository.branchesExist(db, branchIds)) !== branchIds.length) {
    throw notFound("Branch");
  }
  const scope = context.actor.branchIds;
  if (scope !== "all" && branchIds.some((branchId) => !scope.has(branchId))) {
    throw forbidden("You can only roll a feature out to branches you work in");
  }
  await db.transaction(async (tx) => {
    const before = await repository.lockFlag(tx, key);
    await repository.saveFlag(
      tx,
      { key, enabled: body.enabled, note: body.note, updatedBy: context.actor.id },
      body.branches,
    );
    await audit.record(tx, context, {
      action: "feature_flag.updated",
      entityType: "feature_flag",
      entityId: null,
      branchId: null,
      before: before ?? { enabled: FEATURE_FLAG_CATALOGUE[key].defaultEnabled, branches: [] },
      after: { key, enabled: body.enabled, branches: body.branches },
      reason: body.note,
    });
  });
  const flag = (await list()).find((candidate) => candidate.key === key);
  if (!flag) throw notFound("Feature flag");
  return flag;
}

/** Every flag's state for a branch (null = business-wide). */
export async function effective(
  branchId: string | null,
  database: DbOrTx = db,
): Promise<EffectiveFeatureFlagsDto> {
  const states = await repository.stateOf(database, branchId);
  return Object.fromEntries(
    FEATURE_FLAG_KEYS.map((key) => [
      key,
      states.find((state) => state.key === key)?.enabled ??
        FEATURE_FLAG_CATALOGUE[key].defaultEnabled,
    ]),
  ) as EffectiveFeatureFlagsDto;
}

/** Whether a feature is on for the branch. */
export async function isEnabled(
  key: FeatureFlagKey,
  branchId: string | null,
  database: DbOrTx = db,
): Promise<boolean> {
  return (await effective(branchId, database))[key];
}
