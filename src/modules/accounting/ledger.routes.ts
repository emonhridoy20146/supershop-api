import {
  createJournalEntryBodySchema,
  createOwnerTransactionBodySchema,
  idParamSchema,
  journalEntryListQuerySchema,
  ownerTransactionListQuerySchema,
  reverseDocumentBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as journalsService from "./journals.service";
import * as ownerService from "./owner-transactions.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/journal-entries — the journal and manual entries (ACC-02, ACC-05). */
export const journalEntriesRouter: Router = Router();

const listSchemas = { query: journalEntryListQuerySchema };
journalEntriesRouter.get(
  "/",
  requireAuth(),
  requirePermission("account.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await journalsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

journalEntriesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("account.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await journalsService.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createJournalEntryBodySchema };
journalEntriesRouter.post(
  "/",
  requireAuth(),
  requirePermission("journal.create"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { entry, created } = await journalsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: entry });
  },
);

const reverseSchemas = { params: idParamSchema, body: reverseDocumentBodySchema };
journalEntriesRouter.post(
  "/:id/reverse",
  requireAuth(),
  requirePermission("journal.create"),
  validate(reverseSchemas),
  async (req, res) => {
    const { params, body } = input(req, reverseSchemas);
    res.json({ data: await journalsService.reverse(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/owner-transactions — drawings and capital (ACC-04). */
export const ownerTransactionsRouter: Router = Router();

const ownerListSchemas = { query: ownerTransactionListQuerySchema };
ownerTransactionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("account.view"),
  optionalBranch(),
  validate(ownerListSchemas),
  async (req, res) => {
    const { query } = input(req, ownerListSchemas);
    const { rows, total } = await ownerService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

ownerTransactionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("account.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ownerService.get(authedCtx(req), params.id) });
  },
);

const ownerCreateSchemas = { body: createOwnerTransactionBodySchema };
ownerTransactionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("drawing.create"),
  requireBranch(),
  validate(ownerCreateSchemas),
  async (req, res) => {
    const { body } = input(req, ownerCreateSchemas);
    const { transaction, created } = await ownerService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: transaction });
  },
);
