/**
 * Every background job (OPS-01, ADM-06): its schedule (cron, Asia/Dhaka), retries, and the work.
 * Each job is idempotent — a retry, a second worker or a manual run never does the work twice.
 */
import { geocodeDue } from "../modules/couriers/geocoding.service";
import {
  alertBreaches as alertTicketBreaches,
  alertStatutory as alertStatutoryComplaints,
} from "../modules/service/tickets.service";
import { alertAuthorityNotices } from "../modules/service/recalls.service";
import { remindDeadlines as remindConsumerCases } from "../modules/service/consumer-cases.service";
import { chargeRent as chargeInvestorRent } from "../modules/franchise/investors.service";
import { deliverDue as deliverWebhooks } from "../modules/platform/webhooks.service";
import { deliverDue as deliverEdi } from "../modules/edi/edi.service";
import { refreshAll as refreshShelfLabels } from "../modules/shelf/esl.service";
import { checkAll as checkLabelScales } from "../modules/shelf/label-scales.service";
import { checkSilent as checkShelfCameras } from "../modules/shelf/shelf-cameras.service";
import { checkSilent as checkSilentScreens } from "../modules/display/signage.service";
import { submitDue as submitFiscalReceipts } from "../modules/fiscal/fiscal.service";
import { runDue as sendAnalyticsEmails } from "../modules/analytics/analytics-schedules.service";
import { refreshRecent as refreshFacts } from "../modules/analytics/analytics.service";
import { expireQuotes } from "../modules/b2b/b2b-documents.service";
import { classify as classifyAssortment } from "../modules/forecasting/assortment.service";
import { alertBehind as alertKpisBehind } from "../modules/analytics/kpi.service";
import { runNightly as runDemandForecast } from "../modules/forecasting/forecasting.service";
import { businessDateOf, type JobName } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { ensurePartitions } from "../db/migrate";
import { purgeRateLimitCounters } from "../middleware/pg-rate-store";
import { newId } from "../lib/ids";
import { systemContext } from "../lib/request-context";
import { sendOwnerDailySummary } from "../modules/sms/sms.service";
import { takeBackUnpaid } from "../modules/vat/input-credit.service";
import { applyAutoHolds, refreshAllOverdue } from "../modules/credit/credit-ledger.service";
import {
  sendActivitySms,
  sendDueReminders,
  sendMonthlyStatements,
} from "../modules/credit/credit-notify.service";
import { chargeDue } from "../modules/credit/mandates.service";
import { issueLastMonth } from "../modules/credit/month-invoices.service";
import { expireAllDue } from "../modules/customers/points.service";
import { runThrough as runLoyaltyLiability } from "../modules/accounting/loyalty-liability.service";
import { generateDue } from "../modules/expenses/expenses.service";
import { runAuditVerification, runIntegrityCheck } from "../modules/insights/integrity";
import { watchSystemHealth } from "../modules/system/health.service";
import { markdownSuggestions } from "../modules/insights/markdown";
import { reorderSuggestions } from "../modules/insights/reorder";
import { runPosSignals } from "../modules/insights/signals";
import { runStockAlerts } from "../modules/insights/stock-alerts";
import { notify } from "../modules/notifications/notify";
import { checkGuidelineTimers, notifyDelays } from "../modules/orders/orders.service";
import { checkSla as checkDarkStoreSla } from "../modules/dark-store/dark-store.service";
import { runRenewals } from "../modules/compliance/compliance.service";
import { watch as watchColdChain } from "../modules/cold-chain/cold-chain.service";
import { remindExpiring } from "../modules/procurement/supplier-documents.service";
import { accrueDue } from "../modules/procurement/trade.service";
import { runDue } from "../modules/warehouse/count-plans.service";
import { generateAll } from "../modules/warehouse/replenishment.service";
import { applyDue } from "../modules/pricing/price-changes.service";
import { refreshAll as refreshSegments } from "../modules/crm/segments.service";
import { runAll as runAutomations } from "../modules/crm/automations.service";
import { dispatch as dispatchCampaigns } from "../modules/crm/campaigns.service";
import { qualifyAll as qualifyReferrals } from "../modules/crm/referrals.service";
import { expireDue as expireGiftCards } from "../modules/stored-value/gift-cards.service";
import { expireDue as expirePaymentIntents } from "../modules/online-payments/intents.service";
import { processDue as processPaymentRefunds } from "../modules/online-payments/refunds.service";
import { releaseDue as releasePaymentHolds } from "../modules/online-payments/holds.service";
import { cancelUnpaidOnline } from "../modules/orders/orders.service";
import { trackDue as trackCourierParcels } from "../modules/couriers/bookings.service";
import { runDue as runScheduledOrders } from "../modules/order-schedules/order-schedules.service";
import { purgeOldLocations } from "../modules/orders/rider.service";
import { rebuildAffinities } from "../modules/store/recommendations.service";
import { evaluateAll as evaluateTiers } from "../modules/crm/tiers.service";
import { generateFor } from "../modules/workflow/tasks.service";
import { escalateDue } from "../modules/workflow/workflow.service";
import { applyRetention } from "../modules/system/retention.service";
import { warnBreachDeadlines } from "../modules/privacy/governance.service";
import { eraseInactiveCustomers } from "../modules/privacy/erasure.service";
import { archivePartitions } from "../modules/system/archive.service";

export interface JobData {
  readonly branchId?: string;
  readonly requestedBy?: string;
  /** OPS-02 (D-233): the request that queued a manual run; its runs log under the same id. */
  readonly correlationId?: string;
}

export interface JobDefinition {
  readonly name: JobName;
  readonly label: string;
  readonly description: string;
  readonly schedule: string;
  readonly retryLimit: number;
  readonly run: (data: JobData) => Promise<Record<string, unknown>>;
}

async function activeBranches(data: JobData): Promise<string[]> {
  if (data.branchId) return [data.branchId];
  const rows = await db.execute<{ id: string }>(
    sql`select id from branches where is_active order by code`,
  );
  return rows.rows.map((row) => row.id);
}

/** One notification per branch and day when a list (reorders, markdowns) is not empty. */
async function listAlert(
  branchIds: readonly string[],
  type: string,
  load: (branchId: string) => Promise<readonly unknown[]>,
  title: (count: number) => string,
  link: string,
  roles: readonly string[],
) {
  const today = businessDateOf(new Date());
  let items = 0;
  let sent = 0;
  for (const branchId of branchIds) {
    const count = (await load(branchId)).length;
    items += count;
    if (count === 0) continue;
    for (const roleKey of roles) {
      const written = await notify(db, {
        audience: { roleKey },
        branchId,
        type,
        title: title(count),
        link: `${link}?branchId=${branchId}`,
        data: { count, date: today },
        key: `${type}:${today}`,
      });
      if (written) sent += 1;
    }
  }
  return { branches: branchIds.length, items, notifications: sent };
}

export const JOB_DEFINITIONS: readonly JobDefinition[] = [
  {
    name: "price-changes",
    label: "Scheduled price changes",
    description: "Applies price changes when their time comes (PRC-02).",
    schedule: "* * * * *",
    retryLimit: 3,
    run: async () => ({ ...(await applyDue(systemContext(`job-price-changes-${newId()}`))) }),
  },
  {
    name: "partition-maintenance",
    label: "Monthly partitions",
    description: "Keeps the monthly partitions of the large tables three months ahead.",
    schedule: "15 1 * * *",
    retryLimit: 5,
    run: async () => ({ created: await ensurePartitions(db) }),
  },
  {
    name: "audit-verification",
    label: "Audit log check",
    description: "Verifies the audit log's hash chain; tells the owner if it is broken.",
    schedule: "30 2 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await runAuditVerification()) }),
  },
  {
    name: "integrity-check",
    label: "Integrity check",
    description:
      "Stock, supplier and customer balances, the journal and invoice chains against their ledgers.",
    schedule: "45 2 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await runIntegrityCheck()) }),
  },
  {
    name: "system-health-watch",
    label: "System health watch",
    description:
      "Alerts the owner once a day about each open problem: backups missing, stale or failed, restore test due, jobs failing, a slow database (ADM-05).",
    schedule: "*/15 * * * *",
    retryLimit: 1,
    run: async () => ({ ...(await watchSystemHealth()) }),
  },
  {
    name: "credit-overdue",
    label: "Credit overdue dates and holds",
    description:
      "Refreshes which credit accounts have bills past due, then puts accounts overdue beyond grace or over their limit on hold and lifts the automatic holds that cleared (CRD-18).",
    schedule: "5 * * * *",
    retryLimit: 3,
    run: async () => ({ changed: await refreshAllOverdue(), ...(await applyAutoHolds()) }),
  },
  {
    name: "credit-activity-sms",
    label: "Credit sale and payment SMS",
    description:
      "Tells credit customers the amount and their new balance after each credit sale and payment (CRD-16).",
    schedule: "* * * * *",
    retryLimit: 3,
    run: async () => ({ ...(await sendActivitySms()) }),
  },
  {
    name: "credit-monthly-statements",
    label: "Monthly credit statements",
    description:
      "On the 1st, sends each credit customer last month's figures and a link to the full statement (CRD-17).",
    schedule: "30 9 1 * *",
    retryLimit: 3,
    run: async () => ({ ...(await sendMonthlyStatements()) }),
  },
  {
    name: "credit-due-reminders",
    label: "Credit due reminders",
    description:
      "Texts credit customers the amount due, the due date and their balance before an invoice falls due and while it is overdue (CRD-08).",
    schedule: "40 10 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await sendDueReminders()) }),
  },
  {
    name: "data-retention",
    label: "Data retention",
    description:
      "Deletes or redacts expired personal and operational data by the retention settings; financial, audit and compliance records are kept (OPS-09).",
    schedule: "25 3 * * *",
    retryLimit: 2,
    run: async () => ({
      ...(await applyRetention()),
      ...(await eraseInactiveCustomers()),
      rateLimitCountersPurged: await purgeRateLimitCounters(),
    }),
  },
  {
    name: "breach-deadlines",
    label: "Breach notice deadlines",
    description:
      "Tells the owners about personal-data breaches whose notice to the authority falls due within 12 hours or is late (CUS-14).",
    schedule: "7 * * * *",
    retryLimit: 2,
    run: async () => ({ ...(await warnBreachDeadlines()) }),
  },
  {
    name: "partition-archive",
    label: "Partition archive",
    description:
      "Moves months of the large tables older than the archive setting to the archive tablespace, when the server has one; they stay readable (OPS-06).",
    schedule: "55 2 * * 0",
    retryLimit: 1,
    run: async () => ({ ...(await archivePartitions()) }),
  },
  {
    name: "credit-month-invoices",
    label: "Monthly consolidated credit invoices",
    description:
      "On the 1st, issues last month's consolidated invoice to each credit account of the chosen types that bought on credit (CRD-23).",
    schedule: "10 9 1 * *",
    retryLimit: 3,
    run: async () => ({
      ...(await issueLastMonth(systemContext(`job:credit-month-invoices:${newId()}`))),
    }),
  },
  {
    name: "credit-auto-debit",
    label: "bKash auto-debit of credit dues",
    description:
      "Charges each active bKash agreement what has fallen due, up to its cap, from its day of the month; a failed charge is tried again on the next days (CRD-20).",
    schedule: "40 10 * * *",
    retryLimit: 0,
    run: async () => ({ ...(await chargeDue()) }),
  },
  {
    name: "order-delays",
    label: "Late online orders",
    description:
      "Tells customers whose order is past its expected time, with a new time, and alerts the branch (ONL-20).",
    schedule: "*/5 * * * *",
    retryLimit: 3,
    run: async () => ({ ...(await notifyDelays()) }),
  },
  {
    name: "dark-store-sla",
    label: "Dark store SLA timers",
    description:
      "Records each stage of an online order in a dark store that ran past its minutes, once, and alerts the branch's managers (ONL-27).",
    schedule: "* * * * *",
    retryLimit: 3,
    run: async () => ({ ...(await checkDarkStoreSla()) }),
  },
  {
    name: "order-guideline-timers",
    label: "Digital commerce deadlines",
    description:
      "Flags online orders not handed to delivery within 48 hours or not delivered within the guideline days (ONL-33).",
    schedule: "15 * * * *",
    retryLimit: 3,
    run: async () => ({ ...(await checkGuidelineTimers()) }),
  },
  {
    name: "replenishment-auto",
    label: "Branch replenishment",
    description:
      "Each night, drafts a replenishment request for every store that names its warehouse, from its min/max and sales (WMS-04).",
    schedule: "40 2 * * *",
    retryLimit: 3,
    run: async () => ({
      ...(await generateAll(systemContext(`job:replenishment-auto:${newId()}`))),
    }),
  },
  {
    name: "count-plans",
    label: "Cycle-count plans",
    description:
      "Each morning, opens bin cycle counts for every ABC class whose plan is due (WMS-10).",
    schedule: "10 3 * * *",
    retryLimit: 3,
    run: async () => ({ ...(await runDue(systemContext(`job:count-plans:${newId()}`))) }),
  },
  {
    name: "rebate-accruals",
    label: "Supplier rebates and fees",
    description:
      "On the 1st, accrues the volume rebates and fees suppliers owe for the month (and quarter or year) just ended (SRM-04).",
    schedule: "20 4 1 * *",
    retryLimit: 3,
    run: async () => ({ ...(await accrueDue(systemContext(`job:rebate-accruals:${newId()}`))) }),
  },
  {
    name: "supplier-document-expiry",
    label: "Supplier document expiry",
    description:
      "Each morning, reminds purchasing of supplier licences, certificates and agreements about to expire or expired (SRM-10).",
    schedule: "45 8 * * *",
    retryLimit: 3,
    run: async () => ({
      ...(await remindExpiring(systemContext(`job:supplier-document-expiry:${newId()}`))),
    }),
  },
  {
    name: "compliance-renewals",
    label: "Licence and scale renewals",
    description:
      "Each morning, opens renewal tasks for licences and weighing scales nearing expiry and announces those expiring or expired (CMP-02).",
    schedule: "50 8 * * *",
    retryLimit: 3,
    run: async () => ({
      ...(await runRenewals(systemContext(`job:compliance-renewals:${newId()}`))),
    }),
  },
  {
    name: "cold-chain-watch",
    label: "Cold chain watch",
    description:
      "Every 15 minutes, opens a deviation for cold units whose temperature reading is overdue and escalates deviations nobody acknowledged (CLD-02).",
    schedule: "*/15 * * * *",
    retryLimit: 1,
    run: async () => ({
      ...(await watchColdChain(systemContext(`job:cold-chain-watch:${newId()}`))),
    }),
  },
  {
    name: "approval-escalation",
    label: "Approval escalation",
    description:
      "Every 15 minutes, opens approval levels that waited past their hours to their escalation roles and tells them (WFL-02).",
    schedule: "*/15 * * * *",
    retryLimit: 1,
    run: async () => ({ ...(await escalateDue()) }),
  },
  {
    name: "task-generation",
    label: "Daily tasks",
    description:
      "Each morning, creates the day's recurring checklists, shelf-label tasks for yesterday's price changes and expiry-pull tasks, per branch (WFL-05).",
    schedule: "5 0 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await generateFor(businessDateOf(new Date()))) }),
  },
  {
    name: "tier-evaluation",
    label: "Membership tiers",
    description:
      "Each night, moves customers up or down the membership tiers by their spend over the qualifying window (MKT-01).",
    schedule: "20 0 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await evaluateTiers()) }),
  },
  {
    name: "segment-refresh",
    label: "Customer segments",
    description:
      "Each night, rebuilds the members of every active dynamic customer segment from its rules (MKT-02).",
    schedule: "40 0 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await refreshSegments()) }),
  },
  {
    name: "campaign-dispatch",
    label: "Campaign sending",
    description:
      "Every minute, launches scheduled campaigns and sends queued campaign and automation messages within the per-minute limit (MKT-03, MKT-04).",
    schedule: "* * * * *",
    retryLimit: 1,
    run: async () => ({ ...(await dispatchCampaigns()) }),
  },
  {
    name: "automation-run",
    label: "Marketing automations",
    description:
      "Every hour, queues messages for birthdays, first and recent purchases, lapsed customers, tier changes, expiring points and unpaid online carts (MKT-04).",
    schedule: "5 * * * *",
    retryLimit: 2,
    run: async () => ({ ...(await runAutomations()) }),
  },
  {
    name: "referral-qualify",
    label: "Referral rewards",
    description:
      "Every hour, rewards referrals whose new customer has spent enough, and lapses those past the window (MKT-07).",
    schedule: "15 * * * *",
    retryLimit: 2,
    run: async () => ({ ...(await qualifyReferrals()) }),
  },
  {
    name: "gift-card-expiry",
    label: "Gift card expiry",
    description:
      "Each night, moves gift card balances past their expiry date to breakage income (MKT-05).",
    schedule: "50 0 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await expireGiftCards()) }),
  },
  {
    name: "payment-intent-expiry",
    label: "Online and QR payment expiry",
    description:
      "Every minute, asks the gateway once more about payments past their time, closes the unpaid ones, releases payment holds no longer wanted (ONL-23), and cancels orders not paid online in time (ONL-14, POS-25).",
    schedule: "* * * * *",
    retryLimit: 1,
    run: async () => ({
      ...(await expirePaymentIntents()),
      ...(await releasePaymentHolds()),
      ...(await cancelUnpaidOnline()),
    }),
  },
  {
    name: "payment-refunds",
    label: "Gateway refunds",
    description:
      "Every minute, sends refunds of online payments to their gateways and asks about those still processing; retries with growing gaps (INT-01, ONL-14).",
    schedule: "* * * * *",
    retryLimit: 1,
    run: async () => ({ ...(await processPaymentRefunds()) }),
  },
  {
    name: "courier-tracking",
    label: "Courier parcel tracking",
    description:
      "Every ten minutes, asks each courier about open parcels not checked in the last half hour and moves their orders on (INT-03, ONL-18).",
    schedule: "*/10 * * * *",
    retryLimit: 1,
    run: async () => ({ ...(await trackCourierParcels()) }),
  },
  {
    name: "scheduled-orders",
    label: "Scheduled orders",
    description:
      "Each morning, places the day's scheduled and recurring orders at the day's prices and stock, leaving out what cannot be sold, and tells each customer (ONL-17).",
    schedule: "15 6 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await runScheduledOrders()) }),
  },
  {
    name: "product-affinity",
    label: "Frequently bought together",
    description:
      "Each night, works out which products are bought together from recent sales, for the storefront's recommendations (ONL-16).",
    schedule: "40 2 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await rebuildAffinities()) }),
  },
  {
    name: "quote-expiry",
    label: "Expired quotes",
    description:
      "Each night, marks business quotes past their last day as expired (B2B-04); their prices no longer hold.",
    schedule: "5 0 * * *",
    retryLimit: 1,
    run: async () => ({ expired: await expireQuotes() }),
  },
  {
    name: "fact-refresh",
    label: "Reporting store",
    description:
      "Each night, rebuilds the analytics summaries (sales, baskets, stock) for the last few days up to yesterday (BIZ-01), so late uploads and returns reach the dashboards.",
    schedule: "30 2 * * *",
    retryLimit: 2,
    run: async () => {
      const result = await refreshFacts(systemContext("job:fact-refresh"));
      return { ...result };
    },
  },
  {
    name: "demand-forecast",
    label: "Demand forecast",
    description:
      "Each night, forecasts every product's daily sales per branch for the coming weeks from its history, the weekday pattern, forecast events and planned promotions (BIZ-03); reorder suggestions use it.",
    schedule: "0 3 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await runDemandForecast()) }),
  },
  {
    name: "assortment-classes",
    label: "ABC / XYZ classes",
    description:
      "Each night, ranks every product per branch by sales value (ABC) and demand variability (XYZ) and suggests expand, keep, review or delist (BIZ-04).",
    schedule: "40 3 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await classifyAssortment()) }),
  },
  {
    name: "kpi-alerts",
    label: "KPI target alerts",
    description:
      "Each evening, checks every active KPI target and notifies the branch managers (or the owner, for business-wide targets) once a day about any that has fallen below its alert line (BIZ-10).",
    schedule: "45 20 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await alertKpisBehind()) }),
  },
  {
    name: "ticket-sla",
    label: "Ticket response times",
    description:
      "Every 15 minutes, tells the assignee (or the branch managers) once when a service ticket has had no reply in time or is past its resolution time (SVC-02), and warns before and escalates after an online complaint's legal reply deadline (SVC-06).",
    schedule: "*/15 * * * *",
    retryLimit: 1,
    run: async () => ({
      breached: await alertTicketBreaches(),
      statutory: await alertStatutoryComplaints(),
    }),
  },
  {
    name: "investor-rent",
    label: "Investor store rent",
    description:
      "Every day, charges each investor store agreement's monthly rent to the investor once per month, prorated for the days the agreement runs that month (FRN-04).",
    schedule: "20 1 * * *",
    retryLimit: 2,
    run: async () => ({ charged: await chargeInvestorRent() }),
  },
  {
    name: "service-deadlines",
    label: "Consumer case and recall deadlines",
    description:
      "Every hour, reminds the case owner and branch managers of consumer-rights case reply dates and coming hearings (SVC-07), and alerts managers once when a recall's notice to the authority is late (SVC-08).",
    schedule: "7 * * * *",
    retryLimit: 1,
    run: async () => ({
      consumerCases: await remindConsumerCases(),
      recallNotices: await alertAuthorityNotices(),
    }),
  },
  {
    name: "webhook-deliver",
    label: "Webhook deliveries",
    description:
      "Every minute, sends the queued webhook events to the endpoints that subscribe to them, signed, retrying failures from 1 minute up to 24 hours (INT-05).",
    schedule: "* * * * *",
    retryLimit: 0,
    run: async () => deliverWebhooks(),
  },
  {
    name: "edi-deliver",
    label: "Supplier EDI deliveries",
    description:
      "Every minute, pushes purchase orders, cancellations and receipt advice to suppliers on EDI with a push address, signed, retrying failures from 1 minute up to 24 hours, then telling purchasing (SRM-12).",
    schedule: "* * * * *",
    retryLimit: 0,
    run: async () => deliverEdi(),
  },
  {
    name: "address-geocode",
    label: "Address reading (Barikoi)",
    description:
      "Every minute, reads up to 25 new delivery and courier order addresses with the geocoder into a point and admin levels, kept beside the typed address; each address is looked up once in 90 days (INT-15).",
    schedule: "* * * * *",
    retryLimit: 0,
    run: async () => geocodeDue(),
  },
  {
    name: "esl-refresh",
    label: "Shelf label feed",
    description:
      "Every 5 minutes, re-prices every label of each branch with shelf labels on (as the till would, with promotions that started or ended) and adds the changes to the branch's label feed (INT-06).",
    schedule: "*/5 * * * *",
    retryLimit: 0,
    run: async () => refreshShelfLabels(),
  },
  {
    name: "label-scale-check",
    label: "Label scale PLU check",
    description:
      "Every 10 minutes, works out each active label-printing scale's PLU list from the catalog and tells branch managers, once per list, when a scale has not loaded it within the branch's allowed minutes or cannot get it (INT-12).",
    schedule: "*/10 * * * *",
    retryLimit: 0,
    run: async () => checkLabelScales(),
  },
  {
    name: "shelf-camera-check",
    label: "Shelf camera watch",
    description:
      "Every 15 minutes, tells the pilot store's managers once when an active shelf camera has sent no picture for the branch's allowed hours (INT-17).",
    schedule: "*/15 * * * *",
    retryLimit: 0,
    run: async () => checkShelfCameras(),
  },
  {
    name: "signage-check",
    label: "In-store screen watch",
    description:
      "Every 15 minutes, tells a branch's managers once when an active in-store screen has not fetched its schedule for the branch's allowed minutes (ADS-01).",
    schedule: "*/15 * * * *",
    retryLimit: 0,
    run: async () => checkSilentScreens(),
  },
  {
    name: "fiscal-submit",
    label: "Fiscal receipts",
    description:
      "Every minute, signs queued fiscal receipts of PKI devices again (1 minute up to 12 hours apart, then marks them failed) and tells branch managers once an hour when receipts wait longer than the branch allows (VAT-18).",
    schedule: "* * * * *",
    retryLimit: 0,
    run: async () => submitFiscalReceipts(),
  },
  {
    name: "analytics-emails",
    label: "Scheduled analytics emails",
    description:
      "Each morning, after the reporting store is rebuilt, sends every scheduled analytics report that is due (BIZ-02).",
    schedule: "15 7 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await sendAnalyticsEmails()) }),
  },
  {
    name: "rider-location-purge",
    label: "Old rider positions",
    description:
      "Each night, deletes rider positions older than the retention period (ONL-15, personal data).",
    schedule: "50 2 * * *",
    retryLimit: 1,
    run: async () => ({ ...(await purgeOldLocations()) }),
  },
  {
    name: "points-expiry",
    label: "Loyalty points expiry",
    description: "Expires points whose lots have come due (CUS-03).",
    schedule: "10 0 * * *",
    retryLimit: 3,
    run: async () => ({
      ...(await expireAllDue(systemContext(`job-points-expiry-${newId()}`))),
    }),
  },
  {
    name: "loyalty-liability",
    label: "Loyalty points liability",
    description:
      "Measures each finished day's loyalty points as an IFRS 15 contract liability and books it (FIN-15).",
    schedule: "40 0 * * *",
    retryLimit: 3,
    run: async () => ({
      ...(await runLoyaltyLiability(systemContext(`job-loyalty-liability-${newId()}`))),
    }),
  },
  {
    name: "recurring-expenses",
    label: "Recurring expenses",
    description: "Records rent, utilities and other monthly expenses on their day (ACC-03).",
    schedule: "20 6 * * *",
    retryLimit: 3,
    run: async (data) => {
      const result = await generateDue(
        systemContext(`job-recurring-expenses-${newId()}`),
        data.branchId ? [data.branchId] : "all",
      );
      return { created: result.created, skipped: result.skipped };
    },
  },
  {
    name: "owner-daily-sms",
    label: "Owner's daily SMS",
    description:
      "Sends each owner the day's sales, bills, cash and receivable once the day's last shift has closed, at the latest 23:45 (NTF-02, RPT-08).",
    schedule: "*/15 18-23 * * *",
    retryLimit: 2,
    run: async () => ({ ...(await sendOwnerDailySummary()) }),
  },
  {
    name: "vat-input-credit",
    label: "Input VAT bank-payment check",
    description:
      "Takes back the input VAT of large purchases not paid through a bank in time (VAT-15, VAT-16).",
    schedule: "25 1 * * *",
    retryLimit: 3,
    run: async () => ({ ...(await takeBackUnpaid()) }),
  },
  {
    name: "stock-alerts",
    label: "Stock alerts",
    description: "Out of stock, below minimum, negative, near expiry and expired stock (INV-07).",
    schedule: "40 7,15 * * *",
    retryLimit: 3,
    run: async (data) => {
      const result = await runStockAlerts(await activeBranches(data));
      return { branches: result.branches, notifications: result.notifications };
    },
  },
  {
    name: "reorder-alerts",
    label: "Reorder suggestions",
    description: "Tells purchasing staff how many products need reordering (PUR-04).",
    schedule: "50 7 * * *",
    retryLimit: 3,
    run: async (data) =>
      listAlert(
        await activeBranches(data),
        "purchasing.reorder",
        (branchId) => reorderSuggestions(branchId),
        (count) => `${count} products need reordering`,
        "/reorder-suggestions",
        ["manager", "inventory"],
      ),
  },
  {
    name: "markdown-alerts",
    label: "Markdown suggestions",
    description: "Tells managers which near-expiry stock to mark down (PRC-09).",
    schedule: "55 7 * * *",
    retryLimit: 3,
    run: async (data) =>
      listAlert(
        await activeBranches(data),
        "pricing.markdown",
        (branchId) => markdownSuggestions(branchId),
        (count) => `${count} near-expiry batches could be marked down`,
        "/markdown-suggestions",
        ["manager"],
      ),
  },
  {
    name: "pos-signals",
    label: "Suspicious-activity signals",
    description:
      "Voids, removed lines, drawer opens and discount approvals above the thresholds (POS-21).",
    schedule: "25 0 * * *",
    retryLimit: 3,
    run: async () => ({ ...(await runPosSignals()) }),
  },
];

export function jobDefinition(name: string): JobDefinition | undefined {
  return JOB_DEFINITIONS.find((job) => job.name === name);
}
