/**
 * MKT-09 promotion and campaign effectiveness (task 7.14 part 2b, D-179): uplift against the
 * promoted products' sales before the promotion started, redemption, cost and margin impact.
 */
import {
  businessDateOf,
  divRoundHalfUp,
  PROMOTION_BASELINE_DAYS,
  type campaignEffectivenessQuerySchema,
  type CampaignEffectivenessRowDto,
  type MessageChannel,
  type promotionEffectivenessQuerySchema,
  type PromotionEffectivenessRowDto,
  type PromotionType,
} from "@supershop/shared";
import type { z } from "zod";
import { reportDb } from "../../db/replica";
import type { AuthedContext } from "../../lib/request-context";
import { listBranchScope } from "../purchasing/common";
import { num } from "../reports/report-kit";
import * as repo from "./effectiveness.repository";
import { branchesOf } from "./scorecards.service";

const BP_BIG = 10_000n;

function ratioBp(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return Number(divRoundHalfUp(BigInt(part) * BP_BIG, BigInt(whole)));
}

const perDay = (total: number, days: number): number =>
  days <= 0 ? 0 : Number(divRoundHalfUp(BigInt(total), BigInt(days)));

export async function promotionEffectiveness(
  context: AuthedContext,
  query: z.output<typeof promotionEffectivenessQuerySchema>,
): Promise<PromotionEffectivenessRowDto[]> {
  const seesCost = context.actor.permissions.has("report.profit");
  const rows = await repo.promotionFacts(await reportDb(), {
    from: query.from,
    to: query.to,
    today: businessDateOf(new Date()),
    branchIds: branchesOf(context, query.branchId),
    promotionId: query.promotionId,
  });
  return rows.map((row) => {
    const days = num(row.days);
    const discount = num(row.discount);
    const funded = num(row.funded);
    const baselineDaily = perDay(num(row.before_qty), PROMOTION_BASELINE_DAYS);
    const daily = perDay(num(row.during_qty), days);
    // Normal margin over as many days as the promotion ran: before ÷ baseline days × days.
    const normalMargin = Number(
      divRoundHalfUp(
        BigInt(num(row.before_margin)) * BigInt(days),
        BigInt(PROMOTION_BASELINE_DAYS),
      ),
    );
    const issued = num(row.issued);
    const redeemed = num(row.redeemed);
    return {
      promotion: {
        id: String(row.id),
        name: String(row.name),
        type: String(row.type) as PromotionType,
      },
      from: String(row.w_from),
      to: String(row.w_to),
      days,
      bills: num(row.bills),
      customers: num(row.customers),
      discountPaisa: discount,
      fundedPaisa: funded,
      costPaisa: discount - funded,
      qtyMilli: num(row.qty),
      salesPaisa: num(row.net),
      marginPaisa: seesCost ? num(row.net) - num(row.cost) : null,
      baselineDailyMilli: baselineDaily,
      dailyMilli: daily,
      upliftBp: baselineDaily === 0 ? null : ratioBp(daily - baselineDaily, baselineDaily),
      incrementalMarginPaisa: seesCost ? num(row.during_margin) - normalMargin : null,
      couponsIssued: issued,
      couponsRedeemed: redeemed,
      redemptionBp: ratioBp(redeemed, issued),
    };
  });
}

export async function campaignEffectiveness(
  context: AuthedContext,
  query: z.output<typeof campaignEffectivenessQuerySchema>,
): Promise<CampaignEffectivenessRowDto[]> {
  const rows = await repo.campaignFacts(await reportDb(), {
    from: query.from,
    to: query.to,
    windowDays: query.windowDays,
    branchIds: listBranchScope(context, undefined),
  });
  return rows.map((row) => {
    const sent = num(row.sent);
    const cost = num(row.cost);
    const discount = num(row.discount);
    const revenue = num(row.revenue);
    const launchedAt = row.launched_at === null ? null : new Date(String(row.launched_at));
    return {
      campaign: { id: String(row.id), name: String(row.name) },
      channel: String(row.channel) as MessageChannel,
      launchedAt: launchedAt ? launchedAt.toISOString() : null,
      sent,
      failed: num(row.failed),
      costPaisa: cost,
      couponsIssued: num(row.issued),
      couponsRedeemed: num(row.redeemed),
      redemptionBp: ratioBp(num(row.redeemed), num(row.issued)),
      responders: num(row.responders),
      responseBp: ratioBp(num(row.responders), sent),
      revenuePaisa: revenue,
      discountPaisa: discount,
      revenuePerCostBp: ratioBp(revenue, cost + discount),
    };
  });
}
