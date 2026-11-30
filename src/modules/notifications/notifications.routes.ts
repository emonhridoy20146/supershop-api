import {
  approvalInboxQuerySchema,
  customerDuplicatesQuerySchema,
  idParamSchema,
  markNotificationsReadBodySchema,
  mergeCustomerBodySchema,
  notificationListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as mergeService from "../customers/merge.service";
import * as approvalsService from "./approvals.service";
import * as notificationsService from "./notifications.service";

/** /api/v1/notifications — the notification centre (NTF-03). */
export const notificationsRouter: Router = Router();

const listSchemas = { query: notificationListQuerySchema };
notificationsRouter.get(
  "/",
  requireAuth(),
  requirePermission("notification.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total, unread } = await notificationsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), unread } });
  },
);

notificationsRouter.get(
  "/unread-count",
  requireAuth(),
  requirePermission("notification.view"),
  async (req, res) => {
    res.json({ data: { unread: await notificationsService.unreadCount(authedCtx(req)) } });
  },
);

const readSchemas = { body: markNotificationsReadBodySchema };
notificationsRouter.post(
  "/read",
  requireAuth(),
  requirePermission("notification.view"),
  validate(readSchemas),
  async (req, res) => {
    const { body } = input(req, readSchemas);
    res.json({ data: await notificationsService.markRead(authedCtx(req), body) });
  },
);

/** /api/v1/approvals — the approval inbox (ADM-02). */
export const approvalsRouter: Router = Router();

const inboxSchemas = { query: approvalInboxQuerySchema };
approvalsRouter.get(
  "/",
  requireAuth(),
  requirePermission("notification.view"),
  validate(inboxSchemas),
  async (req, res) => {
    const { query } = input(req, inboxSchemas);
    res.json({ data: await approvalsService.inbox(authedCtx(req), query) });
  },
);

/** /api/v1/customer-duplicates (CUS-06) */
export const customerDuplicatesRouter: Router = Router();

const duplicateSchemas = { query: customerDuplicatesQuerySchema };
customerDuplicatesRouter.get(
  "/",
  requireAuth(),
  requirePermission("customer.merge"),
  validate(duplicateSchemas),
  async (req, res) => {
    const { query } = input(req, duplicateSchemas);
    res.json({ data: await mergeService.duplicates(query) });
  },
);

/** POST /api/v1/customers/:id/merge (CUS-06) */
export const customerMergeRouter: Router = Router();

const mergeSchemas = { params: idParamSchema, body: mergeCustomerBodySchema };
customerMergeRouter.post(
  "/:id/merge",
  requireAuth(),
  requirePermission("customer.merge"),
  validate(mergeSchemas),
  async (req, res) => {
    const { params, body } = input(req, mergeSchemas);
    res.json({ data: await mergeService.merge(authedCtx(req), params.id, body) });
  },
);
