/** Feature flags and their branch exceptions (OPS-05; task 7.16, D-184). */
import { eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { featureFlagBranches, featureFlags } from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

export async function allFlags(database: DbOrTx): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select f.key, f.enabled, f.note, f.updated_by, f.updated_at, u.name as updated_name,
      coalesce((select json_agg(json_build_object('id', b.id, 'name', b.name, 'enabled', fb.enabled)
        order by b.name)
        from feature_flag_branches fb join branches b on b.id = fb.branch_id
        where fb.flag_key = f.key), '[]') as branches
    from feature_flags f join users u on u.id = f.updated_by`,
  );
}

/** The flag's state for a branch: its exception there, else its business-wide state. */
export async function stateOf(
  database: DbOrTx,
  branchId: string | null,
): Promise<{ key: string; enabled: boolean }[]> {
  const rows = await rowsOf(
    database,
    sql`select f.key, coalesce(fb.enabled, f.enabled) as enabled
    from feature_flags f
      left join feature_flag_branches fb on fb.flag_key = f.key and fb.branch_id = ${branchId}::uuid`,
  );
  return rows.map((row) => ({ key: String(row.key), enabled: row.enabled === true }));
}

export async function lockFlag(
  tx: Tx,
  key: string,
): Promise<{ enabled: boolean; branches: { branchId: string; enabled: boolean }[] } | undefined> {
  const [flag] = await tx
    .select()
    .from(featureFlags)
    .where(eq(featureFlags.key, key))
    .for("update");
  if (!flag) return undefined;
  const branches = await tx
    .select({ branchId: featureFlagBranches.branchId, enabled: featureFlagBranches.enabled })
    .from(featureFlagBranches)
    .where(eq(featureFlagBranches.flagKey, key));
  return { enabled: flag.enabled, branches };
}

export async function saveFlag(
  tx: Tx,
  row: { key: string; enabled: boolean; note: string; updatedBy: string },
  branches: readonly { branchId: string; enabled: boolean }[],
): Promise<void> {
  await tx
    .insert(featureFlags)
    .values({ ...row, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: featureFlags.key,
      set: {
        enabled: row.enabled,
        note: row.note,
        updatedBy: row.updatedBy,
        updatedAt: new Date(),
      },
    });
  await tx.delete(featureFlagBranches).where(eq(featureFlagBranches.flagKey, row.key));
  if (branches.length > 0) {
    await tx
      .insert(featureFlagBranches)
      .values(branches.map((branch) => ({ flagKey: row.key, ...branch })));
  }
}

export async function branchesExist(database: DbOrTx, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const rows = await rowsOf(
    database,
    sql`select count(*)::int as found from branches where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
  return Number(rows[0]?.found ?? 0);
}
