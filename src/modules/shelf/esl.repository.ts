/** Queries for the shelf label feed (INT-06, D-186). */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { eslChanges, eslLabels } from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

const seqList = (seqs: readonly number[]): SQL =>
  sql.join(
    seqs.map((seq) => sql`${seq}::bigint`),
    sql`, `,
  );

/** Creates the branch's feed row if needed and locks it; numbers are given out under this lock. */
export async function lockFeed(tx: Tx, branchId: string): Promise<number> {
  await tx.execute(
    sql`insert into esl_feeds (branch_id) values (${branchId}::uuid) on conflict do nothing`,
  );
  const row = (
    await rowsOf(
      tx,
      sql`select last_seq from esl_feeds where branch_id = ${branchId}::uuid for update`,
    )
  )[0];
  return Number(row?.last_seq ?? 0);
}

export async function saveFeed(tx: Tx, branchId: string, lastSeq: number, at: Date) {
  await tx.execute(
    sql`update esl_feeds set last_seq = ${lastSeq}, last_refresh_at = ${at.toISOString()}::timestamptz,
      updated_at = now() where branch_id = ${branchId}::uuid`,
  );
}

export async function feedOf(database: DbOrTx, branchId: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      database,
      sql`select last_seq, last_refresh_at from esl_feeds where branch_id = ${branchId}::uuid`,
    )
  )[0];
}

/** Current hash of every label of the branch. */
export async function labelHashes(
  database: DbOrTx,
  branchId: string,
): Promise<Map<string, string>> {
  const rows = await rowsOf(
    database,
    sql`select variant_id::text, hash from esl_labels where branch_id = ${branchId}::uuid`,
  );
  return new Map(rows.map((row) => [String(row.variant_id), String(row.hash)]));
}

export async function insertChanges(tx: Tx, rows: readonly (typeof eslChanges.$inferInsert)[]) {
  if (rows.length > 0) await tx.insert(eslChanges).values([...rows]);
}

export async function upsertLabels(tx: Tx, rows: readonly (typeof eslLabels.$inferInsert)[]) {
  if (rows.length === 0) return;
  await tx
    .insert(eslLabels)
    .values([...rows])
    .onConflictDoUpdate({
      target: [eslLabels.branchId, eslLabels.variantId],
      set: {
        hash: sql`excluded.hash`,
        content: sql`excluded.content`,
        seq: sql`excluded.seq`,
        status: sql`'pending'::esl_label_status`,
        changedAt: sql`excluded.changed_at`,
        shownAt: sql`null`,
        failure: sql`null`,
      },
    });
}

export async function deleteLabels(tx: Tx, branchId: string, variantIds: readonly string[]) {
  if (variantIds.length === 0) return;
  await tx.execute(
    sql`delete from esl_labels where branch_id = ${branchId}::uuid and variant_id in (${sql.join(
      variantIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
}

export async function changesAfter(
  database: DbOrTx,
  branchId: string,
  after: number,
  limit: number,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select seq, kind::text, variant_id::text, content, created_at from esl_changes
      where branch_id = ${branchId}::uuid and seq > ${after} order by seq limit ${limit}`,
  );
}

export async function changesBySeq(
  database: DbOrTx,
  branchId: string,
  seqs: readonly number[],
): Promise<SqlRow[]> {
  if (seqs.length === 0) return [];
  return rowsOf(
    database,
    sql`select seq, kind::text, variant_id::text from esl_changes
      where branch_id = ${branchId}::uuid and seq in (${seqList(seqs)})`,
  );
}

/** Marks labels whose current change is one of `seqs`; returns the seqs that matched. */
export async function markLabels(
  tx: Tx,
  branchId: string,
  seqs: readonly number[],
  outcome: { status: "shown" } | { status: "failed"; failure: string },
): Promise<number[]> {
  if (seqs.length === 0) return [];
  const failure = outcome.status === "failed" ? outcome.failure : null;
  const rows = await rowsOf(
    tx,
    sql`update esl_labels set status = ${outcome.status}::esl_label_status,
        shown_at = ${outcome.status === "shown" ? sql`now()` : sql`shown_at`},
        failure = ${failure}
      where branch_id = ${branchId}::uuid and seq in (${seqList(seqs)})
      returning seq`,
  );
  return rows.map((row) => Number(row.seq));
}

const LABEL_SORT: Readonly<Record<string, SQL>> = {
  sku: sql`l.content->>'sku'`,
  name: sql`l.content->>'name'`,
  changedAt: sql`l.changed_at`,
};

export async function listLabels(
  database: DbOrTx,
  branchId: string,
  filter: { status?: string | undefined; search?: string | undefined },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`l.branch_id = ${branchId}::uuid
    and ${filter.status ? sql`l.status = ${filter.status}::esl_label_status` : sql`true`}
    and ${filter.search ? sql`(l.content->>'sku' ilike ${filter.search} or l.content->>'name' ilike ${filter.search} or l.content->>'barcode' ilike ${filter.search})` : sql`true`}`;
  const order = LABEL_SORT[page.sort.field] ?? sql`l.changed_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`select l.variant_id::text, l.content, l.seq, l.status::text, l.changed_at, l.shown_at,
          l.failure
        from esl_labels l where ${where} order by ${order} ${direction}, l.variant_id
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from esl_labels l where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function allLabels(database: DbOrTx, branchId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select content, seq from esl_labels where branch_id = ${branchId}::uuid
      order by content->>'sku'`,
  );
}

export async function statusCounts(database: DbOrTx, branchId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select status::text, count(*)::int as count, min(changed_at) as oldest
      from esl_labels where branch_id = ${branchId}::uuid group by status`,
  );
}
