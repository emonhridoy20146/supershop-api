/**
 * POS-21: suspicious-activity signals — per cashier and day, voided bills, lines removed from
 * bills, no-sale drawer opens and approved discounts or price overrides, against the branch's
 * thresholds. Signalled cashiers are reported to the branch managers and the owner.
 */
import { businessDateOf, type PosSignalDto } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { inBranches, num, rowsOf } from "../reports/report-kit";

export async function posSignals(
  branchIds: readonly string[] | "all",
  date: string,
): Promise<PosSignalDto[]> {
  const rows = await rowsOf(
    db,
    sql`
    with activity as (
      select s.branch_id, s.cashier_id, 'voids' as kind, count(*) as n from sales s
      where s.status = 'voided' and s.business_date = ${date}::date group by 1, 2
      union all
      select e.branch_id, e.cashier_id,
        case e.type when 'line_removed' then 'lineRemoves' when 'drawer_opened' then 'drawerOpens' else 'cancelled' end,
        count(*) from pos_events e where e.business_date = ${date}::date group by 1, 2, 3
      union all
      select o.branch_id, o.requested_by, 'discountApprovals', count(*) from overrides o
      where o.type in ('discount', 'price') and o.used_at is not null
        and (o.used_at at time zone 'Asia/Dhaka')::date = ${date}::date group by 1, 2
    )
    select a.branch_id, b.code as branch_code, b.name as branch_name, a.cashier_id, u.name as cashier,
      sum(a.n) filter (where a.kind = 'voids')::int as voids,
      sum(a.n) filter (where a.kind = 'lineRemoves')::int as line_removes,
      sum(a.n) filter (where a.kind = 'drawerOpens')::int as drawer_opens,
      sum(a.n) filter (where a.kind = 'discountApprovals')::int as discount_approvals
    from activity a
    join branches b on b.id = a.branch_id
    join users u on u.id = a.cashier_id
    where ${inBranches(sql`a.branch_id`, branchIds)}
    group by a.branch_id, b.code, b.name, a.cashier_id, u.name
    order by b.code, u.name`,
  );
  const thresholds = new Map<
    string,
    { voids: number; lineRemoves: number; drawerOpens: number; discountApprovals: number }
  >();
  const out: PosSignalDto[] = [];
  for (const row of rows) {
    const branchId = String(row.branch_id);
    let limits = thresholds.get(branchId);
    if (!limits) {
      limits = {
        voids: await getSetting("pos.signalVoidsPerDay", branchId),
        lineRemoves: await getSetting("pos.signalLineRemovesPerDay", branchId),
        drawerOpens: await getSetting("pos.signalDrawerOpensPerDay", branchId),
        discountApprovals: await getSetting("pos.signalDiscountApprovalsPerDay", branchId),
      };
      thresholds.set(branchId, limits);
    }
    const counts = {
      voids: num(row.voids),
      lineRemoves: num(row.line_removes),
      drawerOpens: num(row.drawer_opens),
      discountApprovals: num(row.discount_approvals),
    };
    const flags = (Object.keys(counts) as (keyof typeof counts)[]).filter(
      (key) => counts[key] > limits[key],
    );
    out.push({
      cashier: { id: String(row.cashier_id), name: String(row.cashier) },
      branch: { id: branchId, code: String(row.branch_code), name: String(row.branch_name) },
      date,
      ...counts,
      flags,
    });
  }
  return out;
}

const FLAG_TEXT: Record<PosSignalDto["flags"][number], string> = {
  voids: "voided bills",
  lineRemoves: "removed lines",
  drawerOpens: "no-sale drawer opens",
  discountApprovals: "approved discounts",
};

/** The nightly run looks at the day just ended. */
export async function runPosSignals(now = new Date()) {
  const date = businessDateOf(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const signals = (await posSignals("all", date)).filter((signal) => signal.flags.length > 0);
  let sent = 0;
  for (const signal of signals) {
    const what = signal.flags.map((flag) => `${signal[flag]} ${FLAG_TEXT[flag]}`).join(", ");
    for (const target of [
      { roleKey: "manager", branchId: signal.branch.id },
      { roleKey: "owner", branchId: null },
    ]) {
      if (
        await notify(db, {
          audience: { roleKey: target.roleKey },
          branchId: target.branchId,
          type: "pos.signal",
          title: `${signal.cashier.name} at ${signal.branch.code}: ${what} on ${date}`,
          link: `/reports/pos_activity?branchId=${signal.branch.id}&from=${date}&to=${date}`,
          data: { cashierId: signal.cashier.id, date, flags: signal.flags },
          key: `pos.signal:${signal.cashier.id}:${date}`,
        })
      ) {
        sent += 1;
      }
    }
  }
  return { date, signalled: signals.length, notifications: sent };
}
