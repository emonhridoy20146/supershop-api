import {
  bookDockAppointmentBodySchema,
  createProductProposalBodySchema,
  dockAppointmentListQuerySchema,
  dockSlotsQuerySchema,
  productProposalListQuerySchema,
  proposePriceListBodySchema,
  acceptClaimBodySchema,
  complianceRequestListQuerySchema,
  createComplianceRequestBodySchema,
  deductionsQuerySchema,
  portalCertificateListQuerySchema,
  billListQuerySchema,
  submitSupplierInvoiceBodySchema,
  supplierInvoiceListQuerySchema,
  asnListQuerySchema,
  createAsnBodySchema,
  createSupplierDocumentBodySchema,
  idParamSchema,
  idSchema,
  portalDateListQuerySchema,
  portalLedgerQuerySchema,
  portalPurchaseOrderListQuerySchema,
  portalStatementQuerySchema,
  reasonBodySchema,
  respondPurchaseOrderBodySchema,
  createPortalUserBodySchema,
  updatePortalUserBodySchema,
  supplierDocumentListQuerySchema,
  portalForecastQuerySchema,
  portalFunderClaimListQuerySchema,
  portalNearExpiryQuerySchema,
  portalPromotionResultsQuerySchema,
  portalScorecardQuerySchema,
  portalSellThroughQuerySchema,
  adBillListQuerySchema,
  adPerformanceQuerySchema,
  supplierAdBookingListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { sendStoredFile } from "../../lib/send-file";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as ads from "./ads.service";
import * as portalBills from "./bills.service";
import * as collaboration from "./collaboration.service";
import * as deductions from "./deductions.service";
import * as insights from "./insights.service";
import * as proposals from "./proposals.service";
import * as portalUsers from "./portal-users.service";
import * as portal from "./portal.service";

/**
 * /api/v1/supplier-portal — a supplier user's own orders, receipts, returns, payments, ledger
 * and (when shared) stock and sales (SUP-01…06). Supplier accounts only (`supplier_portal.access`);
 * the supplier is taken from the session, never from the request.
 */
export const supplierPortalRouter: Router = Router();
supplierPortalRouter.use(requireAuth(), requirePermission("supplier_portal.access"));

supplierPortalRouter.get("/me", async (req, res) => {
  res.json({ data: await portal.me(authedCtx(req)) });
});

supplierPortalRouter.get("/dashboard", async (req, res) => {
  res.json({ data: await portal.dashboard(authedCtx(req)) });
});

const orderListSchemas = { query: portalPurchaseOrderListQuerySchema };
supplierPortalRouter.get("/purchase-orders", validate(orderListSchemas), async (req, res) => {
  const { query } = input(req, orderListSchemas);
  const { rows, total } = await portal.orders(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const idSchemas = { params: idParamSchema };
supplierPortalRouter.get("/purchase-orders/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.order(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/purchase-orders/:id/pdf", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const { bytes, fileName } = await portal.orderPdf(authedCtx(req), params.id);
  await portal.recordDownload(authedCtx(req), {
    entityType: "purchase_order",
    entityId: params.id,
    document: "purchase order PDF",
    fileName,
  });
  sendPdf(res, bytes, fileName);
});

const dateListSchemas = { query: portalDateListQuerySchema };
supplierPortalRouter.get("/goods-receipts", validate(dateListSchemas), async (req, res) => {
  const { query } = input(req, dateListSchemas);
  const { rows, total } = await portal.receipts(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/goods-receipts/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.receipt(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/purchase-returns", validate(dateListSchemas), async (req, res) => {
  const { query } = input(req, dateListSchemas);
  const { rows, total } = await portal.returns(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/purchase-returns/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.returnDoc(authedCtx(req), params.id) });
});

supplierPortalRouter.get(
  "/payments",
  requirePermission("supplier_portal.finance"),
  validate(dateListSchemas),
  async (req, res) => {
    const { query } = input(req, dateListSchemas);
    const { rows, total } = await portal.payments(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const ledgerSchemas = { query: portalLedgerQuerySchema };
supplierPortalRouter.get(
  "/ledger",
  requirePermission("supplier_portal.finance"),
  validate(ledgerSchemas),
  async (req, res) => {
    const { query } = input(req, ledgerSchemas);
    const { ledger, total } = await portal.ledger(authedCtx(req), query);
    res.json({ data: ledger, meta: listMeta(query, total) });
  },
);

const statementSchemas = { query: portalStatementQuerySchema };
supplierPortalRouter.get(
  "/statement",
  requirePermission("supplier_portal.finance"),
  validate(statementSchemas),
  async (req, res) => {
    const { query } = input(req, statementSchemas);
    const file = await portal.statement(authedCtx(req), query);
    await portal.recordDownload(authedCtx(req), {
      entityType: "supplier",
      entityId: null,
      document: `statement ${query.from} to ${query.to}`,
      fileName: file.fileName,
    });
    if (file.contentType === "application/pdf") {
      sendPdf(res, file.bytes, file.fileName);
      return;
    }
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", String(file.bytes.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
    res.end(file.bytes);
  },
);

supplierPortalRouter.get("/products", async (req, res) => {
  res.json({ data: await portal.products(authedCtx(req)) });
});

// Task 6.8 (D-136): answers, shipping notices and documents ----------------------------------

const respondSchemas = { params: idParamSchema, body: respondPurchaseOrderBodySchema };
supplierPortalRouter.post(
  "/purchase-orders/:id/respond",
  requirePermission("supplier_portal.respond"),
  validate(respondSchemas),
  async (req, res) => {
    const { params, body } = input(req, respondSchemas);
    await collaboration.respond(authedCtx(req), params.id, body);
    res.json({ data: await portal.order(authedCtx(req), params.id) });
  },
);

const asnListSchemas = {
  query: asnListQuerySchema.pick({
    page: true,
    pageSize: true,
    status: true,
    purchaseOrderId: true,
  }),
};
supplierPortalRouter.get("/asns", validate(asnListSchemas), async (req, res) => {
  const { query } = input(req, asnListSchemas);
  const { rows, total } = await collaboration.asns(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createAsnSchemas = { body: createAsnBodySchema };
supplierPortalRouter.post(
  "/asns",
  requirePermission("supplier_portal.asn"),
  validate(createAsnSchemas),
  async (req, res) => {
    const { body } = input(req, createAsnSchemas);
    res.status(201).json({ data: await collaboration.createAsn(authedCtx(req), body) });
  },
);

const settlementListSchemas = { query: portalDateListQuerySchema };
supplierPortalRouter.get(
  "/consignment-settlements",
  validate(settlementListSchemas),
  async (req, res) => {
    const { query } = input(req, settlementListSchemas);
    const { rows, total } = await collaboration.consignmentSettlements(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierPortalRouter.get("/consignment-settlements/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.consignmentSettlement(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/asns/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.asn(authedCtx(req), params.id) });
});

const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierPortalRouter.post(
  "/asns/:id/cancel",
  requirePermission("supplier_portal.asn"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await collaboration.cancelAsn(authedCtx(req), params.id, body.reason) });
  },
);

const documentListSchemas = { query: supplierDocumentListQuerySchema };
supplierPortalRouter.get("/documents", validate(documentListSchemas), async (req, res) => {
  const { query } = input(req, documentListSchemas);
  res.json({ data: await collaboration.listDocuments(authedCtx(req), query) });
});

const addDocumentSchemas = { body: createSupplierDocumentBodySchema };
supplierPortalRouter.post(
  "/documents",
  requirePermission("supplier_portal.documents"),
  validate(addDocumentSchemas),
  async (req, res) => {
    const { body } = input(req, addDocumentSchemas);
    res.status(201).json({ data: await collaboration.addDocument(authedCtx(req), body) });
  },
);

supplierPortalRouter.get("/documents/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.document(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/documents/:id/content", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const { file, bytes } = await collaboration.documentContent(authedCtx(req), params.id);
  await portal.recordDownload(authedCtx(req), {
    entityType: "supplier_document",
    entityId: params.id,
    document: "supplier document",
    fileName: file.originalName ?? params.id,
  });
  res.setHeader("Content-Type", file.mime);
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
  res.setHeader("Content-Disposition", "inline");
  res.end(bytes);
});

supplierPortalRouter.post(
  "/documents/:id/withdraw",
  requirePermission("supplier_portal.documents"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({
      data: await collaboration.withdrawDocument(authedCtx(req), params.id, body.reason),
    });
  },
);

// AUTH-12: the supplier's own portal users, managed by its main user.
supplierPortalRouter.get("/users", requirePermission("supplier_portal.users"), async (req, res) => {
  res.json({ data: await portalUsers.list(authedCtx(req)) });
});

const createUserSchemas = { body: createPortalUserBodySchema };
supplierPortalRouter.post(
  "/users",
  requirePermission("supplier_portal.users"),
  validate(createUserSchemas),
  async (req, res) => {
    const { body } = input(req, createUserSchemas);
    const { user, created } = await portalUsers.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: user });
  },
);

const updateUserSchemas = { params: idParamSchema, body: updatePortalUserBodySchema };
supplierPortalRouter.patch(
  "/users/:id",
  requirePermission("supplier_portal.users"),
  validate(updateUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateUserSchemas);
    res.json({ data: await portalUsers.update(authedCtx(req), params.id, body) });
  },
);

// SUP-07: receiving outcome of a receipt.
supplierPortalRouter.get("/goods-receipts/:id/outcome", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portalBills.receiptOutcome(authedCtx(req), params.id) });
});

// SUP-08: bills with match status, ageing and expected payment.
const billSchemas = { query: billListQuerySchema };
supplierPortalRouter.get(
  "/bills",
  requirePermission("supplier_portal.finance"),
  validate(billSchemas),
  async (req, res) => {
    const { query } = input(req, billSchemas);
    const { rows, total } = await portalBills.myBills(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierPortalRouter.get(
  "/bills/ageing",
  requirePermission("supplier_portal.finance"),
  async (req, res) => {
    res.json({ data: await portalBills.myAgeing(authedCtx(req)) });
  },
);

// SUP-17: invoices against posted receipts.
const invoiceListSchemas = { query: supplierInvoiceListQuerySchema };
supplierPortalRouter.get(
  "/invoices",
  requirePermission("supplier_portal.finance"),
  validate(invoiceListSchemas),
  async (req, res) => {
    const { query } = input(req, invoiceListSchemas);
    const { rows, total } = await portalBills.myInvoices(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const submitInvoiceSchemas = { body: submitSupplierInvoiceBodySchema };
supplierPortalRouter.post(
  "/invoices",
  requirePermission("supplier_portal.finance"),
  validate(submitInvoiceSchemas),
  async (req, res) => {
    const { body } = input(req, submitInvoiceSchemas);
    const { invoice, created } = await portalBills.submitInvoice(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: invoice });
  },
);

supplierPortalRouter.get(
  "/invoices/:id",
  requirePermission("supplier_portal.finance"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await portalBills.myInvoice(authedCtx(req), params.id) });
  },
);

supplierPortalRouter.get(
  "/invoices/:id/file",
  requirePermission("supplier_portal.finance"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const { file, bytes } = await portalBills.invoiceFile(authedCtx(req), params.id);
    sendStoredFile(res, file, bytes);
  },
);

supplierPortalRouter.post(
  "/invoices/:id/withdraw",
  requirePermission("supplier_portal.finance"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await portalBills.withdrawInvoice(authedCtx(req), params.id) });
  },
);

// SUP-09: deductions and charges; answers to claims.
const deductionSchemas = { query: deductionsQuerySchema };
supplierPortalRouter.get(
  "/deductions",
  requirePermission("supplier_portal.finance"),
  validate(deductionSchemas),
  async (req, res) => {
    const { query } = input(req, deductionSchemas);
    res.json({ data: await deductions.deductions(authedCtx(req), query) });
  },
);

supplierPortalRouter.get(
  "/claims",
  requirePermission("supplier_portal.finance"),
  async (req, res) => {
    res.json({ data: await deductions.claims(authedCtx(req)) });
  },
);

const acceptClaimSchemas = { params: idParamSchema, body: acceptClaimBodySchema };
supplierPortalRouter.post(
  "/claims/:id/accept",
  requirePermission("supplier_portal.finance"),
  validate(acceptClaimSchemas),
  async (req, res) => {
    const { params, body } = input(req, acceptClaimSchemas);
    res.json({
      data: await deductions.decideClaim(authedCtx(req), params.id, { accept: body }),
    });
  },
);

const rejectClaimSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierPortalRouter.post(
  "/claims/:id/reject",
  requirePermission("supplier_portal.finance"),
  validate(rejectClaimSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectClaimSchemas);
    res.json({
      data: await deductions.decideClaim(authedCtx(req), params.id, { reject: body.reason }),
    });
  },
);

// SUP-10: VDS (Mushak-6.6) and TDS certificates.
const certificateSchemas = { query: portalCertificateListQuerySchema };
supplierPortalRouter.get(
  "/certificates",
  requirePermission("supplier_portal.finance"),
  validate(certificateSchemas),
  async (req, res) => {
    const { query } = input(req, certificateSchemas);
    const { rows, total } = await deductions.certificates(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierPortalRouter.get(
  "/certificates/:id/pdf",
  requirePermission("supplier_portal.finance"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await deductions.certificatePdf(authedCtx(req), params.id);
    await portal.recordDownload(authedCtx(req), {
      entityType: "withholding",
      entityId: params.id,
      document: "withholding certificate",
      fileName: pdf.fileName,
    });
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

// SUP-14: compliance profile and update requests.
supplierPortalRouter.get(
  "/compliance",
  requirePermission("supplier_portal.documents"),
  async (req, res) => {
    res.json({ data: await deductions.complianceProfile(authedCtx(req)) });
  },
);

const complianceListSchemas = { query: complianceRequestListQuerySchema };
supplierPortalRouter.get(
  "/compliance/requests",
  requirePermission("supplier_portal.documents"),
  validate(complianceListSchemas),
  async (req, res) => {
    const { query } = input(req, complianceListSchemas);
    const { rows, total } = await deductions.complianceRequests(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const complianceCreateSchemas = { body: createComplianceRequestBodySchema };
supplierPortalRouter.post(
  "/compliance/requests",
  requirePermission("supplier_portal.documents"),
  validate(complianceCreateSchemas),
  async (req, res) => {
    const { body } = input(req, complianceCreateSchemas);
    const { request, created } = await deductions.requestComplianceUpdate(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: request });
  },
);

supplierPortalRouter.post(
  "/compliance/requests/:id/withdraw",
  requirePermission("supplier_portal.documents"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await deductions.withdrawComplianceUpdate(authedCtx(req), params.id) });
  },
);

// SUP-17: the products the supplier supplies (for cost proposals), and its proposals.
supplierPortalRouter.get(
  "/catalog",
  requirePermission("supplier_portal.respond"),
  async (req, res) => {
    res.json({ data: await proposals.catalog(authedCtx(req)) });
  },
);

supplierPortalRouter.get(
  "/dock-branches",
  requirePermission("supplier_portal.asn"),
  async (req, res) => {
    res.json({ data: await proposals.dockBranches(authedCtx(req)) });
  },
);

// SUP-17: cost-change proposals (price lists sent for approval).
supplierPortalRouter.get(
  "/price-lists",
  requirePermission("supplier_portal.respond"),
  async (req, res) => {
    res.json({ data: await proposals.myPriceLists(authedCtx(req)) });
  },
);

const proposeCostsSchemas = { body: proposePriceListBodySchema };
supplierPortalRouter.post(
  "/price-lists",
  requirePermission("supplier_portal.respond"),
  validate(proposeCostsSchemas),
  async (req, res) => {
    const { body } = input(req, proposeCostsSchemas);
    const { priceList, created } = await proposals.proposeCosts(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: priceList });
  },
);

supplierPortalRouter.get(
  "/price-lists/:id",
  requirePermission("supplier_portal.respond"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.getPriceList(authedCtx(req), params.id) });
  },
);

// SUP-16: delivery appointments.
const slotSchemas = { query: dockSlotsQuerySchema };
supplierPortalRouter.get(
  "/dock-slots",
  requirePermission("supplier_portal.asn"),
  validate(slotSchemas),
  async (req, res) => {
    const { query } = input(req, slotSchemas);
    res.json({ data: await proposals.dockSlots(authedCtx(req), query.branchId, query.date) });
  },
);

const appointmentListSchemas = { query: dockAppointmentListQuerySchema };
supplierPortalRouter.get(
  "/dock-appointments",
  requirePermission("supplier_portal.asn"),
  validate(appointmentListSchemas),
  async (req, res) => {
    const { query } = input(req, appointmentListSchemas);
    const { rows, total } = await proposals.myAppointments(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const bookSchemas = { body: bookDockAppointmentBodySchema };
supplierPortalRouter.post(
  "/dock-appointments",
  requirePermission("supplier_portal.asn"),
  validate(bookSchemas),
  async (req, res) => {
    const { body } = input(req, bookSchemas);
    const { appointment, created } = await proposals.bookDelivery(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: appointment });
  },
);

supplierPortalRouter.get(
  "/dock-appointments/:id",
  requirePermission("supplier_portal.asn"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.getAppointment(authedCtx(req), params.id) });
  },
);

const cancelAppointmentSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierPortalRouter.post(
  "/dock-appointments/:id/cancel",
  requirePermission("supplier_portal.asn"),
  validate(cancelAppointmentSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelAppointmentSchemas);
    res.json({ data: await proposals.cancelDelivery(authedCtx(req), params.id, body.reason) });
  },
);

// SUP-13: new-product proposals.
const proposalListSchemas = { query: productProposalListQuerySchema };
supplierPortalRouter.get(
  "/product-proposals",
  requirePermission("supplier_portal.respond"),
  validate(proposalListSchemas),
  async (req, res) => {
    const { query } = input(req, proposalListSchemas);
    const { rows, total } = await proposals.myProposals(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const proposeProductSchemas = { body: createProductProposalBodySchema };
supplierPortalRouter.post(
  "/product-proposals",
  requirePermission("supplier_portal.respond"),
  validate(proposeProductSchemas),
  async (req, res) => {
    const { body } = input(req, proposeProductSchemas);
    const { proposal, created } = await proposals.proposeProduct(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: proposal });
  },
);

supplierPortalRouter.get(
  "/product-proposals/:id",
  requirePermission("supplier_portal.respond"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.getProposal(authedCtx(req), params.id) });
  },
);

const proposalImageSchemas = {
  params: z.strictObject({ id: idSchema, fileId: idSchema }),
};
supplierPortalRouter.get(
  "/product-proposals/:id/images/:fileId",
  requirePermission("supplier_portal.respond"),
  validate(proposalImageSchemas),
  async (req, res) => {
    const { params } = input(req, proposalImageSchemas);
    const { file, bytes } = await proposals.proposalImage(authedCtx(req), params.id, params.fileId);
    sendStoredFile(res, file, bytes);
  },
);

supplierPortalRouter.post(
  "/product-proposals/:id/withdraw",
  requirePermission("supplier_portal.respond"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.withdrawProposal(authedCtx(req), params.id) });
  },
);

// 7.E13 (D-211): insights about the supplier's own products --------------------------------------

const insightAccess = requirePermission("supplier_portal.insights");

// SUP-11: sell-through by branch and day, and near-expiry stock (while stock is shared).
const sellThroughSchemas = { query: portalSellThroughQuerySchema };
supplierPortalRouter.get(
  "/sell-through",
  insightAccess,
  validate(sellThroughSchemas),
  async (req, res) => {
    const { query } = input(req, sellThroughSchemas);
    res.json({ data: await insights.sellThrough(authedCtx(req), query) });
  },
);

const nearExpirySchemas = { query: portalNearExpiryQuerySchema };
supplierPortalRouter.get(
  "/near-expiry",
  insightAccess,
  validate(nearExpirySchemas),
  async (req, res) => {
    const { query } = input(req, nearExpirySchemas);
    res.json({ data: await insights.nearExpiry(authedCtx(req), query) });
  },
);

// SUP-12: results of the promotions the supplier funds, and the claims billed to it.
const promotionResultSchemas = { query: portalPromotionResultsQuerySchema };
supplierPortalRouter.get(
  "/promotion-results",
  insightAccess,
  validate(promotionResultSchemas),
  async (req, res) => {
    const { query } = input(req, promotionResultSchemas);
    res.json({ data: await insights.promotionResults(authedCtx(req), query) });
  },
);

const funderClaimListSchemas = { query: portalFunderClaimListQuerySchema };
supplierPortalRouter.get(
  "/funder-claims",
  requirePermission("supplier_portal.finance"),
  validate(funderClaimListSchemas),
  async (req, res) => {
    const { query } = input(req, funderClaimListSchemas);
    const { rows, total } = await insights.funderClaims(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierPortalRouter.get(
  "/funder-claims/:id",
  requirePermission("supplier_portal.finance"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await insights.funderClaim(authedCtx(req), params.id) });
  },
);

// SUP-15: the supplier's own scorecard.
const scorecardSchemas = { query: portalScorecardQuerySchema };
supplierPortalRouter.get(
  "/scorecard",
  insightAccess,
  validate(scorecardSchemas),
  async (req, res) => {
    const { query } = input(req, scorecardSchemas);
    res.json({ data: await insights.scorecard(authedCtx(req), query) });
  },
);

// SUP-18: forecast and open order plan (while the owner shares them).
const forecastSchemas = { query: portalForecastQuerySchema };
supplierPortalRouter.get(
  "/forecast",
  insightAccess,
  validate(forecastSchemas),
  async (req, res) => {
    const { query } = input(req, forecastSchemas);
    res.json({ data: await insights.forecast(authedCtx(req), query) });
  },
);

supplierPortalRouter.get("/order-plan", insightAccess, async (req, res) => {
  res.json({ data: await insights.orderPlan(authedCtx(req)) });
});

// ADS-02 (D-225): the supplier's ad bookings, their proof of play and bills.
const adListSchemas = { query: supplierAdBookingListQuerySchema };
supplierPortalRouter.get("/ad-bookings", validate(adListSchemas), async (req, res) => {
  const { query } = input(req, adListSchemas);
  const { rows, total } = await ads.bookings(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/ad-bookings/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await ads.booking(authedCtx(req), params.id) });
});

const adPerformanceSchemas = { params: idParamSchema, query: adPerformanceQuerySchema };
supplierPortalRouter.get(
  "/ad-bookings/:id/performance",
  validate(adPerformanceSchemas),
  async (req, res) => {
    const { params, query } = input(req, adPerformanceSchemas);
    res.json({ data: await ads.performance(authedCtx(req), params.id, query) });
  },
);

const adBillSchemas = { query: adBillListQuerySchema };
supplierPortalRouter.get("/ad-bills", validate(adBillSchemas), async (req, res) => {
  const { query } = input(req, adBillSchemas);
  const { rows, total } = await ads.billList(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/ad-bills/:id/pdf", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const pdf = await ads.billPdf(authedCtx(req), params.id);
  sendPdf(res, pdf.bytes, pdf.fileName);
});
