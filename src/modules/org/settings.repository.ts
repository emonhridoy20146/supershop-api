import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { settings } from "../../db/schema";

export type SettingRow = typeof settings.$inferSelect;

/**
 * A setting value for the jsonb column: `null` (e.g. "no geofence") is stored as JSON null, since
 * the driver would otherwise send SQL NULL into the not-null column.
 */
export function settingValue(value: unknown): unknown {
  return value === null ? (sql`'null'::jsonb` satisfies SQL) : value;
}

/** Global rows, plus one branch's overrides when a branch is given. */
export function listSettings(database: DbOrTx, branchId?: string): Promise<SettingRow[]> {
  const global = and(eq(settings.scope, "global"), isNull(settings.branchId));
  return database
    .select()
    .from(settings)
    .where(
      branchId
        ? or(global, and(eq(settings.scope, "branch"), eq(settings.branchId, branchId)))
        : global,
    );
}

export async function findSetting(
  database: DbOrTx,
  key: string,
  branchId: string | null,
): Promise<SettingRow | undefined> {
  const [row] = await database
    .select()
    .from(settings)
    .where(
      and(
        eq(settings.key, key),
        branchId === null
          ? and(eq(settings.scope, "global"), isNull(settings.branchId))
          : and(eq(settings.scope, "branch"), eq(settings.branchId, branchId)),
      ),
    );
  return row;
}

export async function upsertSetting(
  tx: Tx,
  row: {
    id: string;
    key: string;
    branchId: string | null;
    value: unknown;
    updatedBy: string;
    at: Date;
  },
): Promise<SettingRow> {
  const [saved] = await tx
    .insert(settings)
    .values({
      id: row.id,
      scope: row.branchId === null ? "global" : "branch",
      branchId: row.branchId,
      key: row.key,
      value: settingValue(row.value),
      updatedBy: row.updatedBy,
      createdAt: row.at,
      updatedAt: row.at,
    })
    .onConflictDoUpdate({
      target: [settings.scope, settings.branchId, settings.key],
      set: { value: settingValue(row.value), updatedBy: row.updatedBy, updatedAt: row.at },
    })
    .returning();
  if (!saved) throw new Error("setting upsert returned nothing");
  return saved;
}

export async function deleteBranchSetting(
  tx: Tx,
  key: string,
  branchId: string,
): Promise<SettingRow | undefined> {
  const [deleted] = await tx
    .delete(settings)
    .where(
      and(eq(settings.key, key), eq(settings.scope, "branch"), eq(settings.branchId, branchId)),
    )
    .returning();
  return deleted;
}
