/** Queries of tasks, recurring checklists and the generators (task 7.4, D-165). */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { taskTemplates, tasks } from "../../db/schema";

export type TaskRow = typeof tasks.$inferSelect;
export type TaskTemplateRow = typeof taskTemplates.$inferSelect;

export async function findTask(database: DbOrTx, id: string): Promise<TaskRow | undefined> {
  const [row] = await database.select().from(tasks).where(eq(tasks.id, id));
  return row;
}

export async function lockTask(tx: Tx, id: string): Promise<TaskRow | undefined> {
  const [row] = await tx.select().from(tasks).where(eq(tasks.id, id)).for("update");
  return row;
}

export async function listTasks(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: TaskRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(tasks)
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database.$count(tasks, where),
  ]);
  return { rows, total };
}

export async function insertTask(tx: Tx, values: typeof tasks.$inferInsert): Promise<boolean> {
  const inserted = await tx
    .insert(tasks)
    .values(values)
    .onConflictDoNothing({
      target: [tasks.branchId, tasks.sourceKey],
      where: sql`${tasks.sourceKey} is not null`,
    })
    .returning({ id: tasks.id });
  return inserted.length > 0;
}

export async function updateTask(
  tx: Tx,
  id: string,
  values: Partial<typeof tasks.$inferInsert>,
): Promise<TaskRow> {
  const [row] = await tx
    .update(tasks)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  if (!row) throw new Error("update task failed");
  return row;
}

export async function findTemplate(
  database: DbOrTx,
  id: string,
): Promise<TaskTemplateRow | undefined> {
  const [row] = await database.select().from(taskTemplates).where(eq(taskTemplates.id, id));
  return row;
}

export async function activeTemplates(database: DbOrTx): Promise<TaskTemplateRow[]> {
  return database.select().from(taskTemplates).where(eq(taskTemplates.isActive, true));
}

export async function listTemplates(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: TaskTemplateRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(taskTemplates)
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database.$count(taskTemplates, where),
  ]);
  return { rows, total };
}

export async function activeBranchIds(database: DbOrTx): Promise<string[]> {
  const result = await database.execute<{ id: string }>(
    sql`select id from branches where is_active order by code`,
  );
  return result.rows.map((row) => row.id);
}

export async function roleByKey(
  database: DbOrTx,
  key: string,
): Promise<{ id: string } | undefined> {
  const result = await database.execute<{ id: string }>(
    sql`select id from roles where key = ${key} and is_active limit 1`,
  );
  return result.rows[0];
}

/** Prices that changed at the branch during the day (branch-wide changes count everywhere). */
export async function pricesChangedOn(
  database: DbOrTx,
  branchId: string,
  from: Date,
  to: Date,
): Promise<{ variantId: string; sku: string; name: string; newPricePaisa: number }[]> {
  const result = await database.execute<{
    variant_id: string;
    sku: string;
    name: string;
    new_price_paisa: string;
  }>(sql`
    select distinct on (pc.variant_id) pc.variant_id, v.sku,
      p.name || case when v.name is null or v.name = '' then '' else ' ' || v.name end as name,
      coalesce(pc.new_price_paisa, v.price_paisa)::text as new_price_paisa
    from price_changes pc
    join variants v on v.id = pc.variant_id
    join products p on p.id = v.product_id
    where pc.status = 'applied' and pc.price_group_id is null
      and (pc.branch_id = ${branchId} or pc.branch_id is null)
      and pc.applied_at >= ${from} and pc.applied_at < ${to}
    order by pc.variant_id, pc.applied_at desc
    limit 100`);
  return result.rows.map((row) => ({
    variantId: row.variant_id,
    sku: row.sku,
    name: row.name,
    newPricePaisa: Number(row.new_price_paisa),
  }));
}

/** Batches still in stock at the branch that expire on or before the day. */
export async function expiringBatches(
  database: DbOrTx,
  branchId: string,
  onOrBefore: string,
): Promise<
  { sku: string; name: string; batchNo: string | null; expiryDate: string; qtyMilli: number }[]
> {
  const result = await database.execute<{
    sku: string;
    name: string;
    batch_no: string | null;
    expiry_date: string;
    qty: string;
  }>(sql`
    select v.sku,
      p.name || case when v.name is null or v.name = '' then '' else ' ' || v.name end as name,
      b.batch_no, b.expiry_date::text as expiry_date, sum(sl.qty_milli)::text as qty
    from stock_levels sl
    join stock_batches b on b.id = sl.batch_id
    join variants v on v.id = sl.variant_id
    join products p on p.id = v.product_id
    where sl.branch_id = ${branchId} and b.expiry_date is not null and b.expiry_date <= ${onOrBefore}
    group by v.sku, p.name, v.name, b.id, b.batch_no, b.expiry_date
    having sum(sl.qty_milli) > 0
    order by b.expiry_date, v.sku
    limit 100`);
  return result.rows.map((row) => ({
    sku: row.sku,
    name: row.name,
    batchNo: row.batch_no,
    expiryDate: row.expiry_date,
    qtyMilli: Number(row.qty),
  }));
}

/** WFL-05 completion: counts per branch of tasks due in the period. */
export async function completion(
  database: DbOrTx,
  from: Date,
  to: Date,
  branchIds: readonly string[] | "all",
  now: Date,
): Promise<
  {
    branchId: string;
    total: number;
    done: number;
    onTime: number;
    open: number;
    overdue: number;
    cancelled: number;
  }[]
> {
  const scope =
    branchIds === "all"
      ? sql`true`
      : branchIds.length === 0
        ? sql`false`
        : sql`t.branch_id in (${sql.join(
            branchIds.map((id) => sql`${id}`),
            sql`, `,
          )})`;
  const result = await database.execute<{
    branch_id: string;
    total: number;
    done: number;
    on_time: number;
    open: number;
    overdue: number;
    cancelled: number;
  }>(sql`
    select t.branch_id,
      count(*)::int as total,
      count(*) filter (where t.status = 'done')::int as done,
      count(*) filter (where t.status = 'done' and (t.due_at is null or t.completed_at <= t.due_at))::int as on_time,
      count(*) filter (where t.status in ('open', 'in_progress'))::int as open,
      count(*) filter (where t.status in ('open', 'in_progress') and t.due_at < ${now})::int as overdue,
      count(*) filter (where t.status = 'cancelled')::int as cancelled
    from tasks t
    where coalesce(t.due_at, t.created_at) >= ${from} and coalesce(t.due_at, t.created_at) < ${to}
      and ${scope}
    group by t.branch_id`);
  return result.rows.map((row) => ({
    branchId: row.branch_id,
    total: row.total,
    done: row.done,
    onTime: row.on_time,
    open: row.open,
    overdue: row.overdue,
    cancelled: row.cancelled,
  }));
}
