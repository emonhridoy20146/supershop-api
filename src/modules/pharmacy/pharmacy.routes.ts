import {
  cancelPrescriptionBodySchema,
  createPrescriptionBodySchema,
  dispenseRegisterQuerySchema,
  idParamSchema,
  pharmacyStatusQuerySchema,
  prescriptionListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as pharmacy from "./pharmacy.service";

const idSchemas = { params: idParamSchema };
const view = requirePermission("pharmacy.view");
const dispense = requirePermission("pharmacy.dispense");

/** /api/v1/pharmacy — branch status, prescriptions and the dispensing register (7.X1, D-161). */
export const pharmacyRouter: Router = Router();
pharmacyRouter.use(requireAuth());

const statusSchemas = { query: pharmacyStatusQuerySchema };
pharmacyRouter.get("/status", view, validate(statusSchemas), async (req, res) => {
  const { query } = input(req, statusSchemas);
  res.json({ data: await pharmacy.status(authedCtx(req), query.branchId) });
});

const listSchemas = { query: prescriptionListQuerySchema };
pharmacyRouter.get("/prescriptions", view, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await pharmacy.listPrescriptions(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createPrescriptionBodySchema };
pharmacyRouter.post("/prescriptions", dispense, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { prescription, created } = await pharmacy.recordPrescription(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: prescription });
});

pharmacyRouter.get("/prescriptions/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await pharmacy.getPrescription(authedCtx(req), params.id) });
});

const cancelSchemas = { params: idParamSchema, body: cancelPrescriptionBodySchema };
pharmacyRouter.post(
  "/prescriptions/:id/cancel",
  dispense,
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await pharmacy.cancelPrescription(authedCtx(req), params.id, body) });
  },
);

const registerSchemas = { query: dispenseRegisterQuerySchema };
pharmacyRouter.get("/register", view, validate(registerSchemas), async (req, res) => {
  const { query } = input(req, registerSchemas);
  const { rows, total } = await pharmacy.register(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});
