/**
 * ADM-02: the approval inbox — what is waiting for someone with the caller's permissions at the
 * caller's branches: stock adjustments and destructions to approve, counts to post, purchase
 * orders to approve, transfers to dispatch, offline bills to review. Requests the caller made
 * are marked (a second person approves them).
 */
import {
  APPROVAL_KIND_LABELS,
  type ApprovalInboxDto,
  type ApprovalItemDto,
  type ApprovalKind,
  type Permission,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { inBranches, num, rowsOf } from "../reports/report-kit";

interface Source {
  readonly kind: ApprovalKind;
  readonly permission: Permission;
  readonly query: (branchIds: readonly string[] | "all") => SQL;
  readonly link: (id: string) => string;
}

const SOURCES: readonly Source[] = [
  {
    kind: "adjustment",
    permission: "stock.adjust.approve",
    query: (branchIds) => sql`
      select a.id, a.number, a.branch_id, a.value_paisa as amount, coalesce(a.submitted_by, a.created_by) as requested_by,
        coalesce(a.submitted_at, a.created_at) as requested_at, initcap(replace(a.reason::text, '_', ' ')) as summary
      from adjustments a where a.status = 'pending' and ${inBranches(sql`a.branch_id`, branchIds)}`,
    link: (id) => `/inventory/adjustments/${id}`,
  },
  {
    kind: "destruction",
    permission: "stock.adjust.approve",
    query: (branchIds) => sql`
      select d.id, d.number, d.branch_id, d.value_paisa as amount, d.created_by as requested_by,
        d.created_at as requested_at, 'Destroy: ' || replace(d.reason::text, '_', ' ') as summary
      from destructions d where d.status = 'draft' and ${inBranches(sql`d.branch_id`, branchIds)}`,
    link: (id) => `/inventory/destructions/${id}`,
  },
  {
    kind: "stock_count",
    permission: "stock.count.post",
    query: (branchIds) => sql`
      select c.id, c.number, c.branch_id, null::bigint as amount, c.created_by as requested_by,
        c.updated_at as requested_at, initcap(c.type::text) || ' count ready to post' as summary
      from stock_counts c where c.status = 'review' and ${inBranches(sql`c.branch_id`, branchIds)}`,
    link: (id) => `/inventory/counts/${id}`,
  },
  {
    kind: "purchase_order",
    permission: "po.approve",
    query: (branchIds) => sql`
      select po.id, po.number, po.branch_id, po.total_paisa as amount, po.created_by as requested_by,
        po.updated_at as requested_at, 'Order from ' || s.name as summary
      from purchase_orders po join suppliers s on s.id = po.supplier_id
      where po.status = 'draft' and ${inBranches(sql`po.branch_id`, branchIds)}`,
    link: (id) => `/purchasing/orders/${id}`,
  },
  {
    kind: "transfer",
    permission: "transfer.dispatch",
    query: (branchIds) => sql`
      select t.id, t.number, t.from_branch_id as branch_id, null::bigint as amount, t.requested_by,
        t.created_at as requested_at, 'To ' || tb.name as summary
      from transfers t join branches tb on tb.id = t.to_branch_id
      where t.status = 'requested' and ${inBranches(sql`t.from_branch_id`, branchIds)}`,
    link: (id) => `/inventory/transfers/${id}`,
  },
  {
    kind: "sale_review",
    permission: "sale.review",
    query: (branchIds) => sql`
      select s.id, s.invoice_no as number, s.branch_id, s.total_paisa as amount, s.cashier_id as requested_by,
        s.sold_at as requested_at, 'Offline bill flagged for review' as summary
      from sales s where s.needs_review and s.status = 'completed' and ${inBranches(sql`s.branch_id`, branchIds)}`,
    link: (id) => `/sales/${id}`,
  },
];

/** At most this many items of each kind (the counts cover them all). */
const PER_KIND = 200;

export async function inbox(
  context: AuthedContext,
  query: { branchId?: string | undefined; kind?: ApprovalKind | undefined },
): Promise<ApprovalInboxDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const branchIds = listBranchScope(context, query.branchId);
  const sources = SOURCES.filter(
    (source) =>
      context.actor.permissions.has(source.permission) &&
      (!query.kind || query.kind === source.kind),
  );
  const items: ApprovalItemDto[] = [];
  const counts: Partial<Record<ApprovalKind, number>> = {};
  for (const source of sources) {
    const rows = await rowsOf(
      db,
      sql`
      select x.*, b.code as branch_code, b.name as branch_name, u.name as requester,
        count(*) over ()::int as total
      from (${source.query(branchIds)}) x
      join branches b on b.id = x.branch_id
      left join users u on u.id = x.requested_by
      order by x.requested_at
      limit ${PER_KIND}`,
    );
    counts[source.kind] = num(rows[0]?.total);
    for (const row of rows) {
      const id = String(row.id);
      items.push({
        kind: source.kind,
        id,
        number: row.number === null ? null : String(row.number),
        branch: {
          id: String(row.branch_id),
          code: String(row.branch_code),
          name: String(row.branch_name),
        },
        summary: `${APPROVAL_KIND_LABELS[source.kind]} · ${String(row.summary)}`,
        amountPaisa: row.amount === null ? null : num(row.amount),
        requestedBy: row.requested_by
          ? { id: String(row.requested_by), name: String(row.requester ?? "") }
          : null,
        requestedAt: new Date(String(row.requested_at)).toISOString(),
        ownRequest: row.requested_by === context.actor.id,
        link: source.link(id),
      });
    }
  }
  items.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  return {
    items,
    counts,
    total: Object.values(counts).reduce((sum, count) => sum + (count ?? 0), 0),
  };
}
