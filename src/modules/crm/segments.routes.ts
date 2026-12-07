import {
  createSegmentBodySchema,
  idParamSchema,
  segmentBodySchema,
  segmentCouponsBodySchema,
  segmentListQuerySchema,
  segmentMemberQuerySchema,
  segmentMembersBodySchema,
  segmentPreviewBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as segments from "./segments.service";

const viewSegments = requirePermission("segment.view");
const manageSegments = requirePermission("segment.manage");
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/segments/… (task 7.6, MKT-02, MKT-08, D-168): customer segments from rules, their
 * members, and personal coupons for a segment.
 */
export const segmentsRouter: Router = Router();
segmentsRouter.use(requireAuth());

const listSchemas = { query: segmentListQuerySchema };
segmentsRouter.get("/", viewSegments, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await segments.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createSegmentBodySchema };
segmentsRouter.post("/", manageSegments, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { segment, created } = await segments.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: segment });
});

const previewSchemas = { body: segmentPreviewBodySchema };
segmentsRouter.post("/preview", viewSegments, validate(previewSchemas), async (req, res) => {
  const { body } = input(req, previewSchemas);
  res.json({ data: await segments.preview(authedCtx(req), body.rules) });
});

segmentsRouter.get("/:id", viewSegments, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await segments.get(params.id) });
});

const updateSchemas = { params: idParamSchema, body: segmentBodySchema };
segmentsRouter.patch("/:id", manageSegments, validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await segments.update(authedCtx(req), params.id, body) });
});

segmentsRouter.post("/:id/refresh", manageSegments, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await segments.refresh(params.id) });
});

const memberListSchemas = { params: idParamSchema, query: segmentMemberQuerySchema };
segmentsRouter.get("/:id/members", viewSegments, validate(memberListSchemas), async (req, res) => {
  const { params, query } = input(req, memberListSchemas);
  const { rows, total } = await segments.members(authedCtx(req), params.id, query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const membersSchemas = { params: idParamSchema, body: segmentMembersBodySchema };
segmentsRouter.post("/:id/members", manageSegments, validate(membersSchemas), async (req, res) => {
  const { params, body } = input(req, membersSchemas);
  res.json({ data: await segments.changeMembers(authedCtx(req), params.id, body) });
});

const couponSchemas = { params: idParamSchema, body: segmentCouponsBodySchema };
segmentsRouter.post(
  "/:id/coupons",
  requirePermission("campaign.manage"),
  requirePermission("coupon.manage"),
  validate(couponSchemas),
  async (req, res) => {
    const { params, body } = input(req, couponSchemas);
    res.json({ data: await segments.issueSegmentCoupons(authedCtx(req), params.id, body) });
  },
);
