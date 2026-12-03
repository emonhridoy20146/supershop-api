import {
  decideProductProposalBodySchema,
  dockAppointmentListQuerySchema,
  dockAppointmentStatusBodySchema,
  dockSlotsQuerySchema,
  idParamSchema,
  idSchema,
  productProposalListQuerySchema,
  reasonBodySchema,
  staffBookDockAppointmentBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { sendStoredFile } from "../../lib/send-file";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as staffDock from "./dock-appointments.staff";
import * as proposals from "./product-proposals.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/dock-appointments — supplier deliveries booked at receiving docks (SUP-16). */
export const dockAppointmentsRouter: Router = Router();
dockAppointmentsRouter.use(requireAuth());

const slotSchemas = { query: dockSlotsQuerySchema };
dockAppointmentsRouter.get(
  "/slots",
  requirePermission("grn.view"),
  validate(slotSchemas),
  async (req, res) => {
    const { query } = input(req, slotSchemas);
    res.json({ data: await staffDock.slots(authedCtx(req), query.branchId, query.date) });
  },
);

const listSchemas = { query: dockAppointmentListQuerySchema };
dockAppointmentsRouter.get(
  "/",
  requirePermission("grn.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await staffDock.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const bookSchemas = { body: staffBookDockAppointmentBodySchema };
dockAppointmentsRouter.post(
  "/",
  requirePermission("grn.create"),
  validate(bookSchemas),
  async (req, res) => {
    const { body } = input(req, bookSchemas);
    const { appointment, created } = await staffDock.book(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: appointment });
  },
);

dockAppointmentsRouter.get(
  "/:id",
  requirePermission("grn.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await staffDock.get(authedCtx(req), params.id) });
  },
);

const statusSchemas = { params: idParamSchema, body: dockAppointmentStatusBodySchema };
dockAppointmentsRouter.post(
  "/:id/status",
  requirePermission("grn.create"),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await staffDock.setStatus(authedCtx(req), params.id, body.status) });
  },
);

const cancelSchemas = { params: idParamSchema, body: reasonBodySchema };
dockAppointmentsRouter.post(
  "/:id/cancel",
  requirePermission("grn.create"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await staffDock.cancel(authedCtx(req), params.id, body.reason) });
  },
);

/** /api/v1/product-proposals — suppliers' new-product proposals (SUP-13). */
export const productProposalsRouter: Router = Router();
productProposalsRouter.use(requireAuth());

const proposalListSchemas = { query: productProposalListQuerySchema };
productProposalsRouter.get(
  "/",
  requirePermission("supplier.view"),
  validate(proposalListSchemas),
  async (req, res) => {
    const { query } = input(req, proposalListSchemas);
    const { rows, total } = await proposals.list(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

productProposalsRouter.get(
  "/:id",
  requirePermission("supplier.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.get(params.id) });
  },
);

const imageSchemas = { params: z.strictObject({ id: idSchema, fileId: idSchema }) };
productProposalsRouter.get(
  "/:id/images/:fileId",
  requirePermission("supplier.view"),
  validate(imageSchemas),
  async (req, res) => {
    const { params } = input(req, imageSchemas);
    const { file, bytes } = await proposals.staffImage(params.id, params.fileId);
    sendStoredFile(res, file, bytes);
  },
);

const decideSchemas = { params: idParamSchema, body: decideProductProposalBodySchema };
productProposalsRouter.post(
  "/:id/decide",
  requirePermission("product.create"),
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    res.json({ data: await proposals.decide(authedCtx(req), params.id, body) });
  },
);
