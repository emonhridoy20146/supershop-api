/**
 * NTF-03: the notification centre. A user sees the notifications sent to them and those sent to
 * one of their roles at one of their branches (or company-wide); each is read per user.
 */
import type { NotificationDto, SortSpec } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { pageWindow } from "../../lib/pagination";
import { inBranches, num, rowsOf } from "../reports/report-kit";

function visibleTo(context: AuthedContext): SQL {
  const roles = [...context.actor.roleKeys];
  const branches = context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds];
  const roleMatch =
    roles.length === 0
      ? sql`false`
      : sql`n.role_key in (${sql.join(
          roles.map((role) => sql`${role}`),
          sql`, `,
        )})
          and (n.branch_id is null or ${inBranches(sql`n.branch_id`, branches)})`;
  return sql`(n.user_id = ${context.actor.id}::uuid or (${roleMatch}))`;
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"createdAt">;
    unread?: boolean | undefined;
    type?: string | undefined;
  },
): Promise<{ rows: NotificationDto[]; total: number; unread: number }> {
  const where = sql`${visibleTo(context)}
    ${query.type ? sql`and n.type = ${query.type}` : sql``}
    ${query.unread ? sql`and r.read_at is null` : sql``}`;
  const { limit, offset } = pageWindow(query);
  const join = sql`left join notification_reads r on r.notification_id = n.id and r.user_id = ${context.actor.id}::uuid`;
  const rows = await rowsOf(
    db,
    sql`
    select n.id, n.type, n.title, n.body, n.link, n.data, n.created_at, r.read_at,
      b.id as branch_id, b.code as branch_code, b.name as branch_name
    from notifications n ${join}
    left join branches b on b.id = n.branch_id
    where ${where}
    order by n.created_at ${query.sort.direction === "asc" ? sql`asc` : sql`desc`}, n.id desc
    limit ${limit} offset ${offset}`,
  );
  const [counts] = await rowsOf(
    db,
    sql`
    select count(*)::int as total, count(*) filter (where r.read_at is null)::int as unread
    from notifications n ${join}
    where ${where}`,
  );
  const [unread] = await rowsOf(
    db,
    sql`
    select count(*)::int as unread from notifications n ${join}
    where ${visibleTo(context)} and r.read_at is null`,
  );
  return {
    rows: rows.map((row) => ({
      id: String(row.id),
      type: String(row.type),
      title: String(row.title),
      body: row.body === null ? null : String(row.body),
      link: row.link === null ? null : String(row.link),
      branch: row.branch_id
        ? {
            id: String(row.branch_id),
            code: String(row.branch_code),
            name: String(row.branch_name),
          }
        : null,
      data: (row.data as Record<string, unknown> | null) ?? null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      readAt: row.read_at === null ? null : new Date(String(row.read_at)).toISOString(),
    })),
    total: num(counts?.total),
    unread: num(unread?.unread),
  };
}

export async function unreadCount(context: AuthedContext): Promise<number> {
  const [row] = await rowsOf(
    db,
    sql`
    select count(*)::int as unread from notifications n
    left join notification_reads r on r.notification_id = n.id and r.user_id = ${context.actor.id}::uuid
    where ${visibleTo(context)} and r.read_at is null`,
  );
  return num(row?.unread);
}

/** Marks the given notifications (only those the user can see), or all of them, read. */
export async function markRead(
  context: AuthedContext,
  body: { readonly ids?: readonly string[] | undefined },
): Promise<{ marked: number }> {
  const ids = body.ids
    ? sql`and n.id in (${sql.join(
        body.ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;
  const result = await db.execute(sql`
    insert into notification_reads (notification_id, user_id)
    select n.id, ${context.actor.id}::uuid from notifications n
    where ${visibleTo(context)} ${ids}
      and not exists (select 1 from notification_reads r where r.notification_id = n.id and r.user_id = ${context.actor.id}::uuid)
    on conflict do nothing`);
  return { marked: result.rowCount ?? 0 };
}
