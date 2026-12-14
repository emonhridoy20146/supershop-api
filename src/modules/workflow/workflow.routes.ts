import {
  approvalDecisionBodySchema,
  approvalRejectBodySchema,
  approvalRequestListQuerySchema,
  approvalRuleListQuerySchema,
  createApprovalRuleBodySchema,
  createDelegationBodySchema,
  delegationListQuerySchema,
  idParamSchema,
  milliQty,
  updateApprovalRuleBodySchema,
  selfApprovalListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx, type AuthedContext } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as adjustments from "../inventory/adjustments.service";
import * as paymentBatches from "../payments/payment-batches.service";
import * as requisitions from "../procurement/requisitions.service";
import * as purchaseOrders from "../purchasing/purchase-orders.service";
import * as workflow from "./workflow.service";

const idSchemas = { params: idParamSchema };
const manageRules = requirePermission("approval_rule.manage");
const viewApprovals = requirePermission("approval.view");

/**
 * /api/v1/approvals/… — the workflow engine (task 7.3, WFL-01…04, D-164): approval rules, the
 * unified inbox of multi-level requests, delegations and the segregation-of-duties report. The
 * older `GET /approvals` list (D-109) stays on the notifications router.
 */
export const workflowRouter: Router = Router();
workflowRouter.use(requireAuth());

// Rules

const ruleListSchemas = { query: approvalRuleListQuerySchema };
workflowRouter.get("/rules", manageRules, validate(ruleListSchemas), async (req, res) => {
  const { query } = input(req, ruleListSchemas);
  const { rows, total } = await workflow.listRules(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const ruleCreateSchemas = { body: createApprovalRuleBodySchema };
workflowRouter.post("/rules", manageRules, validate(ruleCreateSchemas), async (req, res) => {
  const { body } = input(req, ruleCreateSchemas);
  const { rule, created } = await workflow.createRule(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: rule });
});

workflowRouter.get("/rules/:id", manageRules, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await workflow.getRule(params.id) });
});

const ruleUpdateSchemas = { params: idParamSchema, body: updateApprovalRuleBodySchema };
workflowRouter.patch("/rules/:id", manageRules, validate(ruleUpdateSchemas), async (req, res) => {
  const { params, body } = input(req, ruleUpdateSchemas);
  res.json({ data: await workflow.updateRule(authedCtx(req), params.id, body) });
});

workflowRouter.get("/sod-conflicts", manageRules, async (_req, res) => {
  res.json({ data: await workflow.sodReport() });
});

// D-272: the owner's self-approvals, reviewed beside the duty conflicts.
const selfApprovalSchemas = { query: selfApprovalListQuerySchema };
workflowRouter.get(
  "/self-approvals",
  manageRules,
  validate(selfApprovalSchemas),
  async (req, res) => {
    const { query } = input(req, selfApprovalSchemas);
    const { rows, total } = await workflow.selfApprovals(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

// Requests (the inbox)

const requestListSchemas = { query: approvalRequestListQuerySchema };
workflowRouter.get("/requests", viewApprovals, validate(requestListSchemas), async (req, res) => {
  const { query } = input(req, requestListSchemas);
  const { rows, total } = await workflow.listRequests(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

workflowRouter.get("/requests/:id", viewApprovals, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await workflow.getRequest(authedCtx(req), params.id) });
});

/** Approves through the document's own approve, so every check of the document still runs. */
async function approveDocument(
  context: AuthedContext,
  request: workflow.ApprovalRequestRowLike,
  comment: string | null,
  acknowledgeWarnings: boolean,
): Promise<void> {
  switch (request.docType) {
    case "purchase_order":
      await purchaseOrders.approve(context, request.refId, { acknowledgeWarnings, comment });
      return;
    case "stock_adjustment":
      await adjustments.approve(context, request.refId, comment);
      return;
    case "requisition": {
      const requisition = await requisitions.get(context, request.refId);
      await requisitions.approve(context, request.refId, {
        lines: requisition.lines.map((line) => ({
          itemId: line.id,
          approvedMilli: milliQty(line.qtyMilli),
        })),
        note: comment,
      });
      return;
    }
    case "payment_batch":
      await paymentBatches.approve(context, request.refId, comment);
      return;
  }
}

const decideSchemas = { params: idParamSchema, body: approvalDecisionBodySchema };
workflowRouter.post(
  "/requests/:id/approve",
  viewApprovals,
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    const context = authedCtx(req);
    const request = await workflow.requestForDecision(context, params.id);
    await approveDocument(context, request, body.comment, body.acknowledgeWarnings);
    res.json({ data: await workflow.getRequest(context, params.id) });
  },
);

const rejectSchemas = { params: idParamSchema, body: approvalRejectBodySchema };
workflowRouter.post(
  "/requests/:id/reject",
  viewApprovals,
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    const context = authedCtx(req);
    const request = await workflow.requestForDecision(context, params.id);
    await workflow.assertCanReject(context, request);
    switch (request.docType) {
      case "stock_adjustment":
        await adjustments.reject(context, request.refId, body.comment);
        break;
      case "requisition":
        await requisitions.reject(context, request.refId, body.comment);
        break;
      case "purchase_order":
      case "payment_batch":
        await workflow.rejectRequest(context, request, body.comment);
        break;
    }
    res.json({ data: await workflow.getRequest(context, params.id) });
  },
);

// Delegations

const delegationListSchemas = { query: delegationListQuerySchema };
workflowRouter.get(
  "/delegations",
  viewApprovals,
  validate(delegationListSchemas),
  async (req, res) => {
    const { query } = input(req, delegationListSchemas);
    const { rows, total } = await workflow.listDelegations(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const delegationCreateSchemas = { body: createDelegationBodySchema };
workflowRouter.post(
  "/delegations",
  requirePermission("delegation.manage"),
  validate(delegationCreateSchemas),
  async (req, res) => {
    const { body } = input(req, delegationCreateSchemas);
    const { delegation, created } = await workflow.createDelegation(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: delegation });
  },
);

workflowRouter.post(
  "/delegations/:id/cancel",
  requirePermission("delegation.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await workflow.cancelDelegation(authedCtx(req), params.id) });
  },
);
