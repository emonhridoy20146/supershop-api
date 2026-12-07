/**
 * BIZ-10 KPI targets with progress and alerts (task 7.13, D-176). A target is set for one KPI
 * over one period; its actual is worked out on read from posted sales. Totals (sales, margin,
 * bills) are judged by pace — the share of the target due by the day — and averages (margin %,
 * average bill, items per bill) against the target itself. The `kpi-alerts` job warns once a day
 * about each target that has fallen below its alert line.
 */
import {
  businessDateOf,
  CONFLICT_REASONS,
  businessDaysBetween,
  divRoundHalfUp,
  KPI_CUMULATIVE,
  KPI_KEY_KINDS,
  KPI_KEY_LABELS,
  kpiPeriodRange,
  type KpiKey,
  type KpiProgressDto,
  type kpiProgressQuerySchema,
  type KpiStatus,
  type kpiTargetBodySchema,
  type updateKpiTargetBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { num, type SqlRow } from "../reports/report-kit";
import * as repo from "./kpi.repository";
import * as scorecards from "./scorecards.service";

const BP = 10_000;
const BP_BIG = 10_000n;
/** Pace is not judged (or alerted on) before this many days of a period have passed. */
const MIN_ALERT_DAYS = 3;
/** Sorting by status puts what needs attention first. */
const STATUS_ORDER: readonly KpiStatus[] = ["behind", "at_risk", "missed", "on_track", "met"];
const BP_PER_PERCENT = 100;
const percent = (bp: number): string => `${String(Math.trunc(bp / BP_PER_PERCENT))}%`;

const today = () => businessDateOf(new Date());

/** Business and all-branch targets need every branch; the rest need their own branch. */
function visible(context: AuthedContext, target: repo.KpiTargetRow): boolean {
  if (target.branchId) return isBranchVisible(context, target.branchId);
  return context.actor.branchIds === "all";
}

function assertCanSee(context: AuthedContext, target: repo.KpiTargetRow): void {
  if (!visible(context, target)) throw forbidden("You do not have access to this target");
}

const ratio = (part: number, whole: number): number | null =>
  whole === 0 ? null : Number(divRoundHalfUp(BigInt(part) * BP_BIG, BigInt(whole)));

const average = (total: number, count: number): number =>
  count === 0 ? 0 : Number(divRoundHalfUp(BigInt(total), BigInt(count)));

interface KpiScope {
  readonly target: repo.KpiTargetRow;
  readonly from: string;
  readonly to: string;
  readonly branchIds: readonly string[] | "all";
}

/** A sales KPI from the raw sums of the subject's sales. */
function fromSales(pick: (sums: SqlRow) => number): (scope: KpiScope) => Promise<number> {
  return async (scope) =>
    pick(
      await repo.kpiSums(db, {
        from: scope.from,
        to: scope.to,
        branchIds: scope.branchIds,
        cashierId: scope.target.subject === "staff" ? scope.target.subjectId : null,
        categoryId: scope.target.subject === "category" ? scope.target.subjectId : null,
      }),
    );
}

/** A scorecard KPI (7.14, D-177): the supplier's deliveries or the warehouse's picking. */
async function supplierOrWarehouse(
  scope: KpiScope,
  pick: "onTimeBp" | "fillRateBp" | "pickAccuracyBp",
): Promise<number> {
  if (scope.target.subject === "supplier") {
    const [row] = await scorecards.supplierRows({
      from: scope.from,
      to: scope.to,
      branchIds: scope.branchIds,
      supplierId: scope.target.subjectId ?? undefined,
    });
    return pick === "pickAccuracyBp" ? 0 : (row?.[pick] ?? 0);
  }
  const [row] = await scorecards.warehouseRows(scope);
  return pick === "onTimeBp" ? 0 : (row?.[pick] ?? 0);
}

/** How each KPI's actual is worked out. */
const KPI_ACTUAL: Readonly<Record<KpiKey, (scope: KpiScope) => Promise<number>>> = {
  net_sales: fromSales((sums) => num(sums.net)),
  gross_margin: fromSales((sums) => num(sums.net) - num(sums.cost)),
  margin_bp: fromSales((sums) => ratio(num(sums.net) - num(sums.cost), num(sums.net)) ?? 0),
  bills: fromSales((sums) => num(sums.bills)),
  avg_basket: fromSales((sums) => average(num(sums.value), num(sums.bills))),
  items_per_bill: fromSales((sums) => average(num(sums.qty), num(sums.bills))),
  sales_per_hour: async (scope) => {
    const [row] = await scorecards.staffRows({
      from: scope.from,
      to: scope.to,
      branchIds: scope.branchIds,
      userId: scope.target.subjectId ?? undefined,
    });
    return row?.salesPerHourPaisa ?? 0;
  },
  on_time_bp: (scope) => supplierOrWarehouse(scope, "onTimeBp"),
  fill_rate_bp: (scope) => supplierOrWarehouse(scope, "fillRateBp"),
  pick_accuracy_bp: (scope) => supplierOrWarehouse(scope, "pickAccuracyBp"),
};

function statusOf(input: {
  readonly cumulative: boolean;
  readonly finished: boolean;
  readonly actual: number;
  readonly target: number;
  readonly progressBp: number | null;
  readonly paceBp: number | null;
  readonly alertBelowBp: number;
}): KpiStatus {
  const reached = input.actual >= input.target;
  if (input.finished) return reached ? "met" : "missed";
  if (reached && input.cumulative) return "met";
  const measure = input.cumulative ? input.paceBp : input.progressBp;
  if (measure === null || measure >= BP) return "on_track";
  return measure >= input.alertBelowBp ? "at_risk" : "behind";
}

async function progressOf(
  target: repo.KpiTargetRow,
  date: string,
  names: ReadonlyMap<string, string>,
): Promise<KpiProgressDto> {
  const through = date < target.endsOn ? date : target.endsOn;
  const kpi = target.kpi;
  const actual = await KPI_ACTUAL[kpi]({
    target,
    from: target.startsOn,
    to: through,
    branchIds: target.branchId ? [target.branchId] : "all",
  });
  const cumulative = KPI_CUMULATIVE.includes(kpi);
  const totalDays = businessDaysBetween(target.startsOn, target.endsOn) + 1;
  const elapsed = businessDaysBetween(target.startsOn, through) + 1;
  const due = Number(divRoundHalfUp(BigInt(target.target) * BigInt(elapsed), BigInt(totalDays)));
  const progressBp = ratio(actual, target.target);
  const judged = elapsed >= Math.min(MIN_ALERT_DAYS, totalDays);
  const paceBp = cumulative && judged ? ratio(actual, due) : null;
  const finished = target.endsOn < today() && date >= target.endsOn;
  return {
    id: target.id,
    subject: target.subject,
    subjectRef: target.subjectId
      ? { id: target.subjectId, name: names.get(target.subjectId) ?? "Unknown" }
      : null,
    branch: target.branchId
      ? { id: target.branchId, name: names.get(target.branchId) ?? "Unknown" }
      : null,
    kpi,
    kind: KPI_KEY_KINDS[kpi],
    period: target.period,
    startsOn: target.startsOn,
    endsOn: target.endsOn,
    target: target.target,
    actual,
    progressBp,
    paceBp,
    alertBelowBp: target.alertBelowBp,
    status:
      judged || finished
        ? statusOf({
            cumulative,
            finished,
            actual,
            target: target.target,
            progressBp,
            paceBp,
            alertBelowBp: target.alertBelowBp,
          })
        : "on_track",
    isActive: target.isActive,
  };
}

async function namesFor(targets: readonly repo.KpiTargetRow[]): Promise<Map<string, string>> {
  const ids = targets.flatMap((target) => [target.subjectId, target.branchId]);
  return repo.subjectNames(db, [...new Set(ids.filter((id): id is string => id !== null))]);
}

async function progressOne(target: repo.KpiTargetRow): Promise<KpiProgressDto> {
  const date = today() < target.endsOn ? today() : target.endsOn;
  const at = date < target.startsOn ? target.startsOn : date;
  return progressOf(target, at, await namesFor([target]));
}

/** The subject must exist; branch targets carry their branch for scope. */
async function subjectBranch(
  context: AuthedContext,
  body: z.output<typeof kpiTargetBodySchema>,
): Promise<string | null> {
  const subjectId = body.subjectId;
  if (subjectId !== null) {
    const names = await repo.subjectNames(db, [subjectId]);
    if (!names.has(subjectId))
      throw notFound(body.subject === "staff" ? "Staff member" : "Subject");
  }
  const branchId =
    body.subject === "branch" || body.subject === "warehouse" ? subjectId : body.branchId;
  if (branchId) assertBranchInScope(context, branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("Targets across every branch need access to every branch");
  }
  return branchId;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof kpiTargetBodySchema>,
): Promise<KpiProgressDto> {
  const branchId = await subjectBranch(context, body);
  const { startsOn, endsOn } = kpiPeriodRange(body.period, body.periodOf);
  const row = await db.transaction(async (tx) => {
    const inserted = await repo.insertTarget(tx, {
      id: body.id,
      subject: body.subject,
      subjectId: body.subjectId,
      branchId,
      kpi: body.kpi,
      period: body.period,
      startsOn,
      endsOn,
      target: body.target,
      alertBelowBp: body.alertBelowBp,
      isActive: body.isActive,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    if (!inserted) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        `A ${KPI_KEY_LABELS[body.kpi]} target is already set for this subject and period`,
      );
    }
    await audit.record(tx, context, {
      action: "kpi_target.created",
      entityType: "kpi_target",
      entityId: inserted.id,
      branchId,
      after: inserted,
    });
    return inserted;
  });
  return progressOne(row);
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateKpiTargetBodySchema>,
): Promise<KpiProgressDto> {
  const row = await db.transaction(async (tx) => {
    const before = await repo.lockTarget(tx, id);
    if (!before) throw notFound("KPI target");
    assertCanSee(context, before);
    const after = await repo.updateTarget(tx, id, {
      ...(body.target === undefined ? {} : { target: body.target }),
      ...(body.alertBelowBp === undefined ? {} : { alertBelowBp: body.alertBelowBp }),
      ...(body.isActive === undefined ? {} : { isActive: body.isActive }),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "kpi_target.updated",
      entityType: "kpi_target",
      entityId: id,
      branchId: before.branchId,
      before,
      after,
    });
    return after ?? before;
  });
  return progressOne(row);
}

export async function get(context: AuthedContext, id: string): Promise<KpiProgressDto> {
  const target = await repo.findTarget(db, id);
  if (!target) throw notFound("KPI target");
  assertCanSee(context, target);
  return progressOne(target);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof kpiProgressQuerySchema>,
): Promise<{ rows: KpiProgressDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const date = query.date ?? today();
  const targets = (
    await repo.targetsOn(db, { date, subject: query.subject, activeOnly: false })
  ).filter(
    (target) => visible(context, target) && (!query.branchId || target.branchId === query.branchId),
  );
  const names = await namesFor(targets);
  const all = await Promise.all(targets.map((target) => progressOf(target, date, names)));
  const filtered = all.filter((row) => !query.status || row.status === query.status);
  const key = (row: KpiProgressDto): number =>
    query.sort.field === "status" ? STATUS_ORDER.indexOf(row.status) : (row.progressBp ?? 0);
  const sign = query.sort.direction === "desc" ? -1 : 1;
  const sorted = [...filtered].sort((a, b) => sign * (key(a) - key(b)) || a.id.localeCompare(b.id));
  const offset = (query.page - 1) * query.pageSize;
  return { rows: sorted.slice(offset, offset + query.pageSize), total: filtered.length };
}

/** Job `kpi-alerts`: one notification a day per active target below its alert line. */
export async function alertBehind(): Promise<{ targets: number; alerts: number }> {
  const date = today();
  const targets = await repo.targetsOn(db, { date, subject: undefined, activeOnly: true });
  const names = await namesFor(targets);
  const results = await Promise.all(
    targets.map(async (target) => {
      const progress = await progressOf(target, date, names);
      if (progress.status !== "behind" || target.lastAlertedOn === date) return false;
      const label = KPI_KEY_LABELS[target.kpi];
      const who = progress.subjectRef?.name ?? "The business";
      await db.transaction(async (tx) => {
        await notify(tx, {
          audience: { roleKey: target.branchId ? "manager" : "owner" },
          branchId: target.branchId,
          type: "kpi.behind",
          title: `${who}: ${label} is behind target`,
          body: `${label} is at ${percent(progress.paceBp ?? progress.progressBp ?? 0)} of where it should be (alert below ${percent(target.alertBelowBp)}).`,
          link: `/analytics/kpis/${target.id}`,
          data: { targetId: target.id, paceBp: progress.paceBp, progressBp: progress.progressBp },
          key: `kpi:${target.id}:${date}`,
        });
        await repo.markAlerted(tx, target.id, date);
      });
      return true;
    }),
  );
  return { targets: targets.length, alerts: results.filter(Boolean).length };
}
