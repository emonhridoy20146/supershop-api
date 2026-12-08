import {
  adBillListQuerySchema,
  adPerformanceQuerySchema,
  cancelAdBillBodySchema,
  createAdBillBodySchema,
  adBookingListQuerySchema,
  cancelAdBookingBodySchema,
  confirmAdBookingBodySchema,
  createAdBookingBodySchema,
  idParamSchema,
  updateAdBookingBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as adBills from "./ad-bills.service";
import * as adBookings from "./ad-bookings.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;

/** /api/v1/ad-bookings — supplier ads on screens and sponsored products (ADS-01, D-224). */
export const adBookingsRouter: Router = Router();
adBookingsRouter.use(requireAuth());

const listSchemas = { query: adBookingListQuerySchema };
adBookingsRouter.get(
  "/",
  requirePermission("ad_booking.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await adBookings.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
adBookingsRouter.get(
  "/:id",
  requirePermission("ad_booking.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await adBookings.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createAdBookingBodySchema };
adBookingsRouter.post(
  "/",
  requirePermission("ad_booking.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { booking, created } = await adBookings.create(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: booking });
  },
);

const updateSchemas = { params: idParamSchema, body: updateAdBookingBodySchema };
adBookingsRouter.patch(
  "/:id",
  requirePermission("ad_booking.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await adBookings.update(authedCtx(req), params.id, body) });
  },
);

const confirmSchemas = { params: idParamSchema, body: confirmAdBookingBodySchema };
adBookingsRouter.post(
  "/:id/confirm",
  requirePermission("ad_booking.manage"),
  validate(confirmSchemas),
  async (req, res) => {
    const { params, body } = input(req, confirmSchemas);
    res.json({ data: await adBookings.confirm(authedCtx(req), params.id, body) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelAdBookingBodySchema };
adBookingsRouter.post(
  "/:id/cancel",
  requirePermission("ad_booking.manage"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await adBookings.cancel(authedCtx(req), params.id, body) });
  },
);

/** ADS-02 (D-225): proof of play of a booking, by day and branch, against its promise. */
const performanceSchemas = { params: idParamSchema, query: adPerformanceQuerySchema };
adBookingsRouter.get(
  "/:id/performance",
  requirePermission("ad_booking.view"),
  validate(performanceSchemas),
  async (req, res) => {
    const { params, query } = input(req, performanceSchemas);
    res.json({ data: await adBills.performance(authedCtx(req), params.id, query) });
  },
);

/** ADS-02 (D-225): bill what the booking delivered so far (a tax invoice to the supplier). */
const billSchemas = { params: idParamSchema, body: createAdBillBodySchema };
adBookingsRouter.post(
  "/:id/bills",
  requirePermission("ad_booking.bill"),
  validate(billSchemas),
  async (req, res) => {
    const { params, body } = input(req, billSchemas);
    const { bill, created } = await adBills.createBill(authedCtx(req), params.id, body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: bill });
  },
);

/** /api/v1/ad-bills — ad bills to suppliers (ADS-02, D-225). */
export const adBillsRouter: Router = Router();
adBillsRouter.use(requireAuth());

const billListSchemas = { query: adBillListQuerySchema };
adBillsRouter.get(
  "/",
  requirePermission("ad_booking.view"),
  validate(billListSchemas),
  async (req, res) => {
    const { query } = input(req, billListSchemas);
    const result = await adBills.listBills(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

adBillsRouter.get(
  "/:id",
  requirePermission("ad_booking.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await adBills.getBill(authedCtx(req), params.id) });
  },
);

adBillsRouter.get(
  "/:id/pdf",
  requirePermission("ad_booking.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await adBills.billPdf(authedCtx(req), params.id);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

const cancelBillSchemas = { params: idParamSchema, body: cancelAdBillBodySchema };
adBillsRouter.post(
  "/:id/cancel",
  requirePermission("ad_booking.bill"),
  validate(cancelBillSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelBillSchemas);
    res.json({ data: await adBills.cancelBill(authedCtx(req), params.id, body) });
  },
);
