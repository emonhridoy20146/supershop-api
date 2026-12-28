import { SYNC_EXPORT_MAX_BYTES } from "@supershop/shared";
import { desktopTerminalsRouter, syncFlagsRouter, syncRouter } from "./modules/sync/sync.routes";
import { fiscalRouter } from "./modules/fiscal/fiscal.routes";
import {
  eslRouter,
  labelScaleRouter,
  planogramRouter,
  shelfCameraRouter,
} from "./modules/shelf/shelf.routes";
import {
  apiKeysRouter,
  featureFlagsRouter,
  impersonationRouter,
  webhookEndpointsRouter,
} from "./modules/platform/platform.routes";
import { analyticsRouter } from "./modules/analytics/analytics.routes";
import { forecastingRouter } from "./modules/forecasting/forecasting.routes";
import { b2bRouter, businessPortalRouter } from "./modules/b2b/b2b.routes";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { env } from "./config/env";
import { loggedUrl } from "./lib/log-redact";
import { logger } from "./lib/logger";
import { errorHandler, notFound } from "./middleware/error-handler";
import { originCheck } from "./middleware/origin-check";
import { requestId } from "./middleware/request-id";
import { httpMetrics } from "./lib/metrics";
import { metricsRouter } from "./modules/system/metrics.routes";
import { openapiRouter } from "./openapi/openapi.routes";
import { accountingPeriodRouter, accountsRouter } from "./modules/accounting/accounts.routes";
import { cashFlowRouter } from "./modules/accounting/cash-flow.routes";
import { loyaltyLiabilityRouter } from "./modules/accounting/loyalty-liability.routes";
import {
  investorChargesRouter,
  investorSettlementsRouter,
  investorPortalRouter,
  investorStoresRouter,
  investorsRouter,
} from "./modules/franchise/franchise.routes";
import {
  consumerCasesRouter,
  recallsRouter,
  storeTicketsRouter,
  ticketsRouter,
  warrantyServicesRouter,
} from "./modules/service/service.routes";
import { journalEntriesRouter, ownerTransactionsRouter } from "./modules/accounting/ledger.routes";
import {
  jobsRouter,
  markdownSuggestionsRouter,
  posSignalsRouter,
  reorderSuggestionsRouter,
} from "./modules/jobs/jobs.routes";
import {
  approvalsRouter,
  customerDuplicatesRouter,
  customerMergeRouter,
  notificationsRouter,
} from "./modules/notifications/notifications.routes";
import { dashboardRouter, reportsRouter } from "./modules/reports/reports.routes";
import { statutoryRouter } from "./modules/statutory/statutory.routes";
import { vatRouter } from "./modules/vat/vat.routes";
import {
  expenseCategoriesRouter,
  expensesRouter,
  recurringExpensesRouter,
} from "./modules/expenses/expenses.routes";
import { auditRouter } from "./modules/audit/audit.routes";
import {
  chequesRouter,
  payablesRouter,
  supplierPaymentsRouter,
} from "./modules/payments/payments.routes";
import {
  cashAccountsRouter,
  cashPositionRouter,
  cashTransfersRouter,
  mfsPaymentsRouter,
} from "./modules/payments/cash.routes";
import { authRouter } from "./modules/auth/auth.routes";
import { brandsRouter } from "./modules/catalog/brands.routes";
import { categoriesRouter } from "./modules/catalog/categories.routes";
import { productsRouter } from "./modules/catalog/products.routes";
import { catalogSearchRouter } from "./modules/catalog/search.routes";
import { unitsRouter } from "./modules/catalog/units.routes";
import { variantsRouter } from "./modules/catalog/variants.routes";
import { filesRouter, mediaRouter } from "./modules/files/files.routes";
import { adjustmentsRouter } from "./modules/inventory/adjustments.routes";
import { destructionsRouter } from "./modules/inventory/destructions.routes";
import {
  locationsRouter,
  stockRelocationsRouter,
  stockRouter,
} from "./modules/inventory/inventory.routes";
import { repacksRouter } from "./modules/inventory/repacks.routes";
import { stockCountsRouter } from "./modules/inventory/stock-counts.routes";
import { transfersRouter } from "./modules/inventory/transfers.routes";
import { healthRouter } from "./modules/health/health.routes";
import { landing } from "./modules/health/landing";
import { dataExportsRouter, systemRouter } from "./modules/system/system.routes";
import { exportsRouter, importsRouter } from "./modules/imports/imports.routes";
import { branchesRouter } from "./modules/org/branches.routes";
import { businessRouter } from "./modules/org/business.routes";
import { numberSeriesRouter } from "./modules/org/number-series.routes";
import { regionsRouter } from "./modules/org/regions.routes";
import { settingsRouter } from "./modules/org/settings.routes";
import { terminalsRouter } from "./modules/org/terminals.routes";
import {
  supplierComplianceRequestsRouter,
  supplierProductsRouter,
  suppliersRouter,
} from "./modules/suppliers/suppliers.routes";
import { savedViewsRouter } from "./modules/saved-views/saved-views.routes";
import { goodsReceiptsRouter } from "./modules/purchasing/goods-receipts.routes";
import {
  publicPurchaseOrdersRouter,
  purchaseOrdersRouter,
} from "./modules/purchasing/purchase-orders.routes";
import { purchaseReturnsRouter } from "./modules/purchasing/purchase-returns.routes";
import { priceChangesRouter } from "./modules/pricing/price-changes.routes";
import { priceGroupsRouter } from "./modules/pricing/price-groups.routes";
import { couponsRouter, promotionsRouter } from "./modules/promotions/promotions.routes";
import { funderClaimsRouter } from "./modules/promotions/funder-claims.routes";
import { orderProposalsRouter } from "./modules/purchasing/order-proposals.routes";
import { otbBudgetsRouter } from "./modules/purchasing/open-to-buy.routes";
import {
  displayPlaylistsRouter,
  displayPlaysRouter,
  signageScreensRouter,
} from "./modules/display/display-ads.routes";
import { adBillsRouter, adBookingsRouter } from "./modules/display/ad-bookings.routes";
import { assistantRouter, sopsRouter } from "./modules/assistant/assistant.routes";
import { allocationPlansRouter } from "./modules/purchasing/allocation-plans.routes";
import { promotionFundersRouter } from "./modules/promotions/promotion-funders.routes";
import { customerGroupsRouter, customersRouter } from "./modules/customers/customers.routes";
import { smsRouter } from "./modules/sms/sms.routes";
import { storeRouter } from "./modules/store/store.routes";
import {
  orderSchedulesRouter,
  storeSchedulesRouter,
} from "./modules/order-schedules/order-schedules.routes";
import {
  courierWebhookRouter,
  couriersRouter,
  mapsRouter,
} from "./modules/couriers/couriers.routes";
import { supplierPortalRouter } from "./modules/supplier-portal/portal.routes";
import {
  pickListsRouter,
  replenishmentsRouter,
  shipmentsRouter,
  vehiclesRouter,
} from "./modules/warehouse/distribution.routes";
import {
  requisitionsRouter,
  rfqsRouter,
  supplierPriceListsRouter,
} from "./modules/procurement/procurement.routes";
import { asnsRouter, supplierDocumentsRouter } from "./modules/procurement/collaboration.routes";
import { consignmentRouter } from "./modules/procurement/consignment.routes";
import {
  depreciationRunsRouter,
  fixedAssetsRouter,
  loansRouter,
} from "./modules/finance/assets.routes";
import { bankStatementsRouter } from "./modules/finance/bank-rec.routes";
import { advanceTaxRouter, leasesRouter } from "./modules/finance/leases.routes";
import { vatCoefficientsRouter } from "./modules/vat/vat-coefficients.routes";
import { vatRateChangesRouter } from "./modules/vat/vat-rate-changes.routes";
import { complianceRouter } from "./modules/compliance/compliance.routes";
import { legalHoldsRouter } from "./modules/legal-holds/legal-holds.routes";
import { privacyRouter } from "./modules/privacy/privacy.routes";
import { coldChainRouter } from "./modules/cold-chain/cold-chain.routes";
import { pharmacyRouter } from "./modules/pharmacy/pharmacy.routes";
import {
  commentsRouter,
  documentsRouter,
  taskTemplatesRouter,
  tasksRouter,
} from "./modules/workflow/tasks.routes";
import { workflowRouter } from "./modules/workflow/workflow.routes";
import {
  automationsRouter,
  campaignsRouter,
  feedbackRouter,
  publicFeedbackRouter,
  publicUnsubscribeRouter,
  referralsRouter,
} from "./modules/crm/marketing.routes";
import { segmentsRouter } from "./modules/crm/segments.routes";
import {
  giftCardsRouter,
  publicGiftCardsRouter,
  walletsRouter,
} from "./modules/stored-value/stored-value.routes";
import {
  banglaQrWebhookRouter,
  gatewayCallbacksRouter,
  onlinePaymentsRouter,
  publicOrderPaymentsRouter,
} from "./modules/online-payments/online-payments.routes";
import { tiersRouter } from "./modules/crm/tiers.routes";
import {
  consentsRouter,
  messagesRouter,
  pushDevicesRouter,
  webhooksRouter,
} from "./modules/messaging/messaging.routes";
import { doNotCallRouter } from "./modules/messaging/do-not-call.routes";
import { ediPartnerRouter, ediRouter } from "./modules/edi/edi.routes";
import { productionRouter, recipesRouter } from "./modules/production/production.routes";
import {
  dockAppointmentsRouter,
  productProposalsRouter,
} from "./modules/procurement/supplier-collaboration.routes";
import {
  supplierBillsRouter,
  supplierInvoicesRouter,
} from "./modules/purchasing/supplier-bills.routes";
import {
  bookExportsRouter,
  fiscalYearsRouter,
  withholdingRulesRouter,
  withholdingsRouter,
} from "./modules/finance/year-end.routes";
import {
  budgetsRouter,
  costCentresRouter,
  pettyCashRouter,
} from "./modules/finance/budgets.routes";
import { landedCostsRouter } from "./modules/finance/landed-costs.routes";
import { departmentsRouter, designationsRouter, employeesRouter } from "./modules/hr/hr.routes";
import {
  employeeConsentsRouter,
  hrCasesRouter,
  hrCommitteeRouter,
} from "./modules/hr/compliance.routes";
import {
  employeeTaxRouter,
  maternityLeavesRouter,
  salaryTaxRouter,
} from "./modules/hr/statutory-pay.routes";
import { legalEntitiesRouter } from "./modules/org/legal-entities.routes";
import { paymentBatchesRouter } from "./modules/payments/payment-batches.routes";
import {
  farmBenchmarksRouter,
  farmCollectionsRouter,
  farmersRouter,
  farmPayoutsRouter,
} from "./modules/procurement/farm.routes";
import {
  attendanceRouter,
  holidaysRouter,
  leaveRouter,
  leaveTypesRouter,
  rostersRouter,
} from "./modules/hr/time.routes";
import { commissionsRouter } from "./modules/hr/commissions.routes";
import {
  advancesRouter,
  payrollRunsRouter,
  payslipsRouter,
  settlementsRouter,
} from "./modules/hr/payroll.routes";
import {
  debitNotesRouter,
  rebatesRouter,
  supplierClaimsRouter,
  supplierTermsRouter,
} from "./modules/procurement/trade.routes";
import { countPlansRouter, serialsRouter } from "./modules/warehouse/serials.routes";
import {
  binsRouter,
  putawayTasksRouter,
  qualityChecksRouter,
} from "./modules/warehouse/warehouse.routes";
import {
  bannersRouter,
  deliverySlotsRouter,
  deliveryZonesRouter,
  featuredProductsRouter,
} from "./modules/store/storefront.routes";
import { ordersRouter, publicOrderTrackingRouter } from "./modules/orders/orders.routes";
import { orderProblemsRouter } from "./modules/orders/order-problems.routes";
import { riderTripsRouter } from "./modules/orders/trips.routes";
import { voiceWebhookRouter } from "./modules/orders/orders.routes";
import { darkStoreRouter } from "./modules/dark-store/dark-store.routes";
import {
  creditAccountsRouter,
  creditProvisionsRouter,
  creditReportsRouter,
  creditMonthInvoicesRouter,
} from "./modules/credit/credit.routes";
import { customerPaymentsRouter } from "./modules/credit/collections.routes";
import { shiftsRouter } from "./modules/shifts/shifts.routes";
import { posRouter } from "./modules/pos/pos.routes";
import { overridesRouter } from "./modules/overrides/overrides.routes";
import { heldCartsRouter } from "./modules/sales/held-carts.routes";
import {
  governmentPricesRouter,
  priceListRouter,
  purchaseLimitsRouter,
} from "./modules/pricing/price-controls.routes";
import {
  publicReceiptCapturesRouter,
  publicReceiptsRouter,
  saleReturnsRouter,
  salesRouter,
} from "./modules/sales/sales.routes";
import { publicStatementsRouter } from "./modules/credit/statement-links.routes";
import {
  creditTransferClaimsRouter,
  publicCreditRepaymentsRouter,
} from "./modules/credit/repayments.routes";
import { creditMandatesRouter, publicAutoDebitRouter } from "./modules/credit/mandates.routes";
import { rolesRouter } from "./modules/users/roles.routes";
import { usersRouter } from "./modules/users/users.routes";
import { whatsappInboxRouter } from "./modules/whatsapp-inbox/whatsapp-inbox.routes";
import { handheldRouter } from "./modules/handheld/handheld.routes";

export interface AppOptions {
  /** Mounts extra routers before the 404 handler. Tests only. */
  readonly mount?: (app: Express) => void;
  /** The `/metrics` bearer token; defaults to `METRICS_TOKEN` (OPS-02, D-233). */
  readonly metricsToken?: string;
}

/** Builds the Express app without listening, so tests can drive it with supertest. */
export function createApp(options: AppOptions = {}): Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      customLogLevel: (_req, res, error) =>
        error || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: loggedUrl(req.url),
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(httpMetrics);
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: true }));
  // Provider webhooks need the raw body to check signatures: mounted before the JSON parser.
  app.use("/api/v1/webhooks/bangla-qr", banglaQrWebhookRouter);
  app.use("/api/v1/webhooks/couriers", courierWebhookRouter);
  app.use("/api/v1/webhooks/voice", voiceWebhookRouter);
  app.use("/api/v1/webhooks", webhooksRouter);
  // Gateways post the customer back from their own origin; nothing they send is trusted (D-170).
  app.use("/api/v1/public/payments", gatewayCallbacksRouter);
  // An unsent export from a desktop counter is one signed file that cannot be split.
  app.use("/api/v1/desktop-terminals/exports", express.json({ limit: SYNC_EXPORT_MAX_BYTES }));
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(originCheck(env.CORS_ORIGINS));

  // Module routers are mounted here, one line per module. See docs/02-architecture.md §4.
  // D-279: the API's own address shows a small "API is running" page; only "/" exactly.
  app.get("/", landing);
  app.use("/api/v1/health", healthRouter);
  app.use("/metrics", metricsRouter(options.metricsToken ?? env.METRICS_TOKEN));
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/audit", auditRouter);
  app.use("/api/v1/users", usersRouter);
  app.use("/api/v1/roles", rolesRouter);
  app.use("/api/v1/business", businessRouter);
  app.use("/api/v1/accounting-period", accountingPeriodRouter);
  app.use("/api/v1/accounts", accountsRouter);
  app.use("/api/v1/journal-entries", journalEntriesRouter);
  app.use("/api/v1/cash-flow", cashFlowRouter);
  app.use("/api/v1/loyalty-liability", loyaltyLiabilityRouter);
  app.use("/api/v1/vat", vatRouter);
  app.use("/api/v1/reports", reportsRouter);
  app.use("/api/v1/dashboard", dashboardRouter);
  app.use("/api/v1/jobs", jobsRouter);
  app.use("/api/v1/statutory-parameters", statutoryRouter);
  app.use("/api/v1/notifications", notificationsRouter);
  app.use("/api/v1/approvals", approvalsRouter);
  app.use("/api/v1/customer-duplicates", customerDuplicatesRouter);
  app.use("/api/v1/reorder-suggestions", reorderSuggestionsRouter);
  app.use("/api/v1/markdown-suggestions", markdownSuggestionsRouter);
  app.use("/api/v1/pos-signals", posSignalsRouter);
  app.use("/api/v1/owner-transactions", ownerTransactionsRouter);
  app.use("/api/v1/expense-categories", expenseCategoriesRouter);
  app.use("/api/v1/expenses", expensesRouter);
  app.use("/api/v1/recurring-expenses", recurringExpensesRouter);
  app.use("/api/v1/supplier-payments", supplierPaymentsRouter);
  app.use("/api/v1/payment-batches", paymentBatchesRouter);
  app.use("/api/v1/payables", payablesRouter);
  app.use("/api/v1/cheques", chequesRouter);
  app.use("/api/v1/cash-accounts", cashAccountsRouter);
  app.use("/api/v1/cash-transfers", cashTransfersRouter);
  app.use("/api/v1/cash-position", cashPositionRouter);
  app.use("/api/v1/mfs-payments", mfsPaymentsRouter);
  app.use("/api/v1/branches", branchesRouter);
  app.use("/api/v1/regions", regionsRouter);
  app.use("/api/v1/terminals", terminalsRouter);
  app.use("/api/v1/settings", settingsRouter);
  app.use("/api/v1/number-series", numberSeriesRouter);
  app.use("/api/v1/locations", locationsRouter);
  app.use("/api/v1/stock", stockRouter);
  app.use("/api/v1/stock-relocations", stockRelocationsRouter);
  app.use("/api/v1/transfers", transfersRouter);
  app.use("/api/v1/adjustments", adjustmentsRouter);
  app.use("/api/v1/stock-counts", stockCountsRouter);
  app.use("/api/v1/repacks", repacksRouter);
  app.use("/api/v1/destructions", destructionsRouter);
  app.use("/api/v1/saved-views", savedViewsRouter);
  app.use("/api/v1/imports", importsRouter);
  app.use("/api/v1/exports", exportsRouter);
  app.use("/api/v1/files", filesRouter);
  app.use("/api/v1/media", mediaRouter);
  app.use("/api/v1/categories", categoriesRouter);
  app.use("/api/v1/brands", brandsRouter);
  app.use("/api/v1/units", unitsRouter);
  app.use("/api/v1/products", productsRouter);
  app.use("/api/v1/variants", variantsRouter);
  app.use("/api/v1/catalog", catalogSearchRouter);
  app.use("/api/v1/price-changes", priceChangesRouter);
  app.use("/api/v1/price-groups", priceGroupsRouter);
  app.use("/api/v1/promotions", promotionsRouter);
  app.use("/api/v1/promotion-funders", promotionFundersRouter);
  app.use("/api/v1/funder-claims", funderClaimsRouter);
  app.use("/api/v1/order-proposals", orderProposalsRouter);
  app.use("/api/v1/otb-budgets", otbBudgetsRouter);
  app.use("/api/v1/display-playlists", displayPlaylistsRouter);
  app.use("/api/v1/display-plays", displayPlaysRouter);
  app.use("/api/v1/ad-bookings", adBookingsRouter);
  app.use("/api/v1/ad-bills", adBillsRouter);
  app.use("/api/v1/assistant", assistantRouter);
  app.use("/api/v1/sops", sopsRouter);
  app.use("/api/v1/signage-screens", signageScreensRouter);
  app.use("/api/v1/credit-month-invoices", creditMonthInvoicesRouter);
  app.use("/api/v1/credit-transfer-claims", creditTransferClaimsRouter);
  app.use("/api/v1/credit-mandates", creditMandatesRouter);
  app.use("/api/v1/allocation-plans", allocationPlansRouter);
  app.use("/api/v1/coupons", couponsRouter);
  app.use("/api/v1/customer-groups", customerGroupsRouter);
  app.use("/api/v1/customers", customersRouter);
  app.use("/api/v1/customers", customerMergeRouter);
  app.use("/api/v1/credit-accounts", creditAccountsRouter);
  app.use("/api/v1/credit-reports", creditReportsRouter);
  app.use("/api/v1/credit-provisions", creditProvisionsRouter);
  app.use("/api/v1/sms", smsRouter);
  app.use("/api/v1/store/schedules", storeSchedulesRouter);
  app.use("/api/v1/store/tickets", storeTicketsRouter);
  app.use("/api/v1/store", storeRouter);
  app.use("/api/v1/tickets", ticketsRouter);
  app.use("/api/v1/warranty-services", warrantyServicesRouter);
  app.use("/api/v1/recalls", recallsRouter);
  app.use("/api/v1/consumer-cases", consumerCasesRouter);
  app.use("/api/v1/investors", investorsRouter);
  app.use("/api/v1/investor-stores", investorStoresRouter);
  app.use("/api/v1/investor-charges", investorChargesRouter);
  app.use("/api/v1/investor-settlements", investorSettlementsRouter);
  app.use("/api/v1/investor-portal", investorPortalRouter);
  app.use("/api/v1/api-keys", apiKeysRouter);
  app.use("/api/v1/webhook-endpoints", webhookEndpointsRouter);
  app.use("/api/v1/whatsapp-inbox", whatsappInboxRouter);
  app.use("/api/v1/feature-flags", featureFlagsRouter);
  app.use("/api/v1/impersonation", impersonationRouter);
  app.use("/api/v1/planogram", planogramRouter);
  app.use("/api/v1/esl", eslRouter);
  app.use("/api/v1/label-scales", labelScaleRouter);
  app.use("/api/v1/shelf-cameras", shelfCameraRouter);
  app.use("/api/v1/fiscal", fiscalRouter);
  app.use("/api/v1/order-schedules", orderSchedulesRouter);
  app.use("/api/v1/orders", ordersRouter);
  app.use("/api/v1/order-problems", orderProblemsRouter);
  app.use("/api/v1/rider-trips", riderTripsRouter);
  app.use("/api/v1/dark-store", darkStoreRouter);
  app.use("/api/v1/delivery-zones", deliveryZonesRouter);
  app.use("/api/v1/delivery-slots", deliverySlotsRouter);
  app.use("/api/v1/banners", bannersRouter);
  app.use("/api/v1/featured-products", featuredProductsRouter);
  app.use("/api/v1/supplier-portal", supplierPortalRouter);
  app.use("/api/v1/bins", binsRouter);
  app.use("/api/v1/putaway-tasks", putawayTasksRouter);
  app.use("/api/v1/quality-checks", qualityChecksRouter);
  app.use("/api/v1/replenishments", replenishmentsRouter);
  app.use("/api/v1/pick-lists", pickListsRouter);
  app.use("/api/v1/handheld", handheldRouter);
  app.use("/api/v1/vehicles", vehiclesRouter);
  app.use("/api/v1/shipments", shipmentsRouter);
  app.use("/api/v1/count-plans", countPlansRouter);
  app.use("/api/v1/serials", serialsRouter);
  app.use("/api/v1/requisitions", requisitionsRouter);
  app.use("/api/v1/rfqs", rfqsRouter);
  app.use("/api/v1/supplier-price-lists", supplierPriceListsRouter);
  app.use("/api/v1/supplier-terms", supplierTermsRouter);
  app.use("/api/v1/rebates", rebatesRouter);
  app.use("/api/v1/supplier-claims", supplierClaimsRouter);
  app.use("/api/v1/debit-notes", debitNotesRouter);
  app.use("/api/v1/asns", asnsRouter);
  app.use("/api/v1/consignment", consignmentRouter);
  app.use("/api/v1/landed-costs", landedCostsRouter);
  app.use("/api/v1/fixed-assets", fixedAssetsRouter);
  app.use("/api/v1/depreciation-runs", depreciationRunsRouter);
  app.use("/api/v1/loans", loansRouter);
  app.use("/api/v1/leases", leasesRouter);
  app.use("/api/v1/advance-tax", advanceTaxRouter);
  app.use("/api/v1/vat-coefficients", vatCoefficientsRouter);
  app.use("/api/v1/vat-rate-changes", vatRateChangesRouter);
  app.use("/api/v1/supplier-invoices", supplierInvoicesRouter);
  app.use("/api/v1/supplier-bills", supplierBillsRouter);
  app.use("/api/v1/supplier-compliance-requests", supplierComplianceRequestsRouter);
  app.use("/api/v1/dock-appointments", dockAppointmentsRouter);
  app.use("/api/v1/product-proposals", productProposalsRouter);
  app.use("/api/v1/bank-statements", bankStatementsRouter);
  app.use("/api/v1/cost-centres", costCentresRouter);
  app.use("/api/v1/budgets", budgetsRouter);
  app.use("/api/v1/petty-cash", pettyCashRouter);
  app.use("/api/v1/withholding-rules", withholdingRulesRouter);
  app.use("/api/v1/withholdings", withholdingsRouter);
  app.use("/api/v1/fiscal-years", fiscalYearsRouter);
  app.use("/api/v1/book-exports", bookExportsRouter);
  app.use("/api/v1/data-exports", dataExportsRouter);
  app.use("/api/v1/system", systemRouter);
  app.use("/api/v1/openapi.json", openapiRouter);
  app.use("/api/v1/departments", departmentsRouter);
  app.use("/api/v1/designations", designationsRouter);
  app.use("/api/v1/legal-entities", legalEntitiesRouter);
  app.use("/api/v1/farmers", farmersRouter);
  app.use("/api/v1/farm-benchmarks", farmBenchmarksRouter);
  app.use("/api/v1/farm-collections", farmCollectionsRouter);
  app.use("/api/v1/farm-payouts", farmPayoutsRouter);
  app.use("/api/v1/employees", employeesRouter);
  app.use("/api/v1/employees", employeeConsentsRouter);
  app.use("/api/v1/employees", employeeTaxRouter);
  app.use("/api/v1/maternity-leaves", maternityLeavesRouter);
  app.use("/api/v1/salary-tax", salaryTaxRouter);
  app.use("/api/v1/compliance", complianceRouter);
  app.use("/api/v1/legal-holds", legalHoldsRouter);
  app.use("/api/v1/privacy", privacyRouter);
  app.use("/api/v1/cold-chain", coldChainRouter);
  app.use("/api/v1/pharmacy", pharmacyRouter);
  app.use("/api/v1/approvals", workflowRouter);
  app.use("/api/v1/tasks", tasksRouter);
  app.use("/api/v1/task-templates", taskTemplatesRouter);
  app.use("/api/v1/comments", commentsRouter);
  app.use("/api/v1/documents", documentsRouter);
  app.use("/api/v1/messages", messagesRouter);
  app.use("/api/v1/do-not-call", doNotCallRouter);
  app.use("/api/v1/edi", ediRouter);
  app.use("/api/v1/edi-partner", ediPartnerRouter);
  app.use("/api/v1/consents", consentsRouter);
  app.use("/api/v1/push-devices", pushDevicesRouter);
  app.use("/api/v1/sync", syncRouter);
  app.use("/api/v1/desktop-terminals", desktopTerminalsRouter);
  app.use("/api/v1/sync-flags", syncFlagsRouter);
  app.use("/api/v1/tiers", tiersRouter);
  app.use("/api/v1/segments", segmentsRouter);
  app.use("/api/v1/campaigns", campaignsRouter);
  app.use("/api/v1/automations", automationsRouter);
  app.use("/api/v1/feedback", feedbackRouter);
  app.use("/api/v1/referrals", referralsRouter);
  app.use("/api/v1/gift-cards", giftCardsRouter);
  app.use("/api/v1/wallets", walletsRouter);
  app.use("/api/v1/online-payments", onlinePaymentsRouter);
  app.use("/api/v1/couriers", couriersRouter);
  app.use("/api/v1/maps", mapsRouter);
  app.use("/api/v1/public/order-payments", publicOrderPaymentsRouter);
  app.use("/api/v1/public/order-tracking", publicOrderTrackingRouter);
  app.use("/api/v1/recipes", recipesRouter);
  app.use("/api/v1/production", productionRouter);
  app.use("/api/v1/hr-committee", hrCommitteeRouter);
  app.use("/api/v1/hr-cases", hrCasesRouter);
  app.use("/api/v1/rosters", rostersRouter);
  app.use("/api/v1/attendance", attendanceRouter);
  app.use("/api/v1/leave-types", leaveTypesRouter);
  app.use("/api/v1/leave", leaveRouter);
  app.use("/api/v1/holidays", holidaysRouter);
  app.use("/api/v1/payroll-runs", payrollRunsRouter);
  app.use("/api/v1/commissions", commissionsRouter);
  app.use("/api/v1/payslips", payslipsRouter);
  app.use("/api/v1/employee-advances", advancesRouter);
  app.use("/api/v1/final-settlements", settlementsRouter);
  app.use("/api/v1/supplier-documents", supplierDocumentsRouter);
  app.use("/api/v1/customer-payments", customerPaymentsRouter);
  app.use("/api/v1/shifts", shiftsRouter);
  app.use("/api/v1/pos", posRouter);
  app.use("/api/v1/overrides", overridesRouter);
  app.use("/api/v1/sales", salesRouter);
  app.use("/api/v1/sale-returns", saleReturnsRouter);
  app.use("/api/v1/public/receipts", publicReceiptsRouter);
  app.use("/api/v1/public/receipt-captures", publicReceiptCapturesRouter);
  app.use("/api/v1/public/statements", publicStatementsRouter);
  app.use("/api/v1/public/credit-repayments", publicCreditRepaymentsRouter);
  app.use("/api/v1/public/auto-debit", publicAutoDebitRouter);
  app.use("/api/v1/public/feedback", publicFeedbackRouter);
  app.use("/api/v1/public/gift-cards", publicGiftCardsRouter);
  app.use("/api/v1/public/unsubscribe", publicUnsubscribeRouter);
  app.use("/api/v1/held-carts", heldCartsRouter);
  app.use("/api/v1/government-prices", governmentPricesRouter);
  app.use("/api/v1/purchase-limits", purchaseLimitsRouter);
  app.use("/api/v1/price-list", priceListRouter);
  app.use("/api/v1/suppliers", suppliersRouter);
  app.use("/api/v1/supplier-products", supplierProductsRouter);
  app.use("/api/v1/purchase-orders", purchaseOrdersRouter);
  app.use("/api/v1/public/purchase-orders", publicPurchaseOrdersRouter);
  app.use("/api/v1/goods-receipts", goodsReceiptsRouter);
  app.use("/api/v1/purchase-returns", purchaseReturnsRouter);
  app.use("/api/v1/b2b", b2bRouter);
  app.use("/api/v1/business-portal", businessPortalRouter);
  app.use("/api/v1/analytics", analyticsRouter);
  app.use("/api/v1/forecasting", forecastingRouter);

  options.mount?.(app);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
