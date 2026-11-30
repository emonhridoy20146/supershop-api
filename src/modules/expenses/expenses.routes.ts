import {
  createExpenseBodySchema,
  createExpenseCategoryBodySchema,
  createRecurringExpenseBodySchema,
  expenseListQuerySchema,
  generateRecurringBodySchema,
  idParamSchema,
  recurringExpenseListQuerySchema,
  reverseDocumentBodySchema,
  updateExpenseCategoryBodySchema,
  updateRecurringExpenseBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as expensesService from "./expenses.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/expense-categories (ACC-03) */
export const expenseCategoriesRouter: Router = Router();

expenseCategoriesRouter.get(
  "/",
  requireAuth(),
  requirePermission("expense.view"),
  async (req, res) => {
    res.json({ data: await expensesService.listCategories(authedCtx(req)) });
  },
);

const createCategorySchemas = { body: createExpenseCategoryBodySchema };
expenseCategoriesRouter.post(
  "/",
  requireAuth(),
  requirePermission("expense.manage"),
  validate(createCategorySchemas),
  async (req, res) => {
    const { body } = input(req, createCategorySchemas);
    const { category, created } = await expensesService.createCategory(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: category });
  },
);

const updateCategorySchemas = { params: idParamSchema, body: updateExpenseCategoryBodySchema };
expenseCategoriesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("expense.manage"),
  validate(updateCategorySchemas),
  async (req, res) => {
    const { params, body } = input(req, updateCategorySchemas);
    res.json({ data: await expensesService.updateCategory(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/expenses — expenses, salaries and staff advances (ACC-03, ACC-08). */
export const expensesRouter: Router = Router();

const listSchemas = { query: expenseListQuerySchema };
expensesRouter.get(
  "/",
  requireAuth(),
  requirePermission("expense.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total, activePaisa } = await expensesService.list(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), activePaisa } });
  },
);

expensesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("expense.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await expensesService.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createExpenseBodySchema };
expensesRouter.post(
  "/",
  requireAuth(),
  requirePermission("expense.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { expense, created } = await expensesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: expense });
  },
);

const reverseSchemas = { params: idParamSchema, body: reverseDocumentBodySchema };
expensesRouter.post(
  "/:id/reverse",
  requireAuth(),
  requirePermission("expense.manage"),
  validate(reverseSchemas),
  async (req, res) => {
    const { params, body } = input(req, reverseSchemas);
    res.json({ data: await expensesService.reverse(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/recurring-expenses — rent, electricity and the like, monthly (ACC-03). */
export const recurringExpensesRouter: Router = Router();

const recurringListSchemas = { query: recurringExpenseListQuerySchema };
recurringExpensesRouter.get(
  "/",
  requireAuth(),
  requirePermission("expense.view"),
  validate(recurringListSchemas),
  async (req, res) => {
    const { query } = input(req, recurringListSchemas);
    res.json({ data: await expensesService.listRecurring(authedCtx(req), query) });
  },
);

const generateSchemas = { body: generateRecurringBodySchema };
recurringExpensesRouter.post(
  "/generate",
  requireAuth(),
  requirePermission("expense.manage"),
  validate(generateSchemas),
  async (req, res) => {
    const { body } = input(req, generateSchemas);
    res.json({ data: await expensesService.generateForCaller(authedCtx(req), body) });
  },
);

const createRecurringSchemas = { body: createRecurringExpenseBodySchema };
recurringExpensesRouter.post(
  "/",
  requireAuth(),
  requirePermission("expense.manage"),
  requireBranch(),
  validate(createRecurringSchemas),
  async (req, res) => {
    const { body } = input(req, createRecurringSchemas);
    const { recurring, created } = await expensesService.createRecurring(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: recurring });
  },
);

const updateRecurringSchemas = { params: idParamSchema, body: updateRecurringExpenseBodySchema };
recurringExpensesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("expense.manage"),
  validate(updateRecurringSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateRecurringSchemas);
    res.json({ data: await expensesService.updateRecurring(authedCtx(req), params.id, body) });
  },
);
