import {
  checkTaskItemBodySchema,
  commentListQuerySchema,
  createCommentBodySchema,
  createTaskBodySchema,
  createTaskTemplateBodySchema,
  documentRefSchema,
  idParamSchema,
  idSchema,
  taskActionBodySchema,
  taskCompletionQuerySchema,
  taskListQuerySchema,
  taskTemplateBodySchema,
  taskTemplateListQuerySchema,
  updateTaskBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as comments from "./comments.service";
import * as tasks from "./tasks.service";

const viewTasks = requirePermission("task.view");
const manageTasks = requirePermission("task.manage");
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/tasks/… and /api/v1/task-templates/… (task 7.4, WFL-05, D-165): tasks with
 * checklists, recurring checklists and completion tracking.
 */
export const tasksRouter: Router = Router();
tasksRouter.use(requireAuth());

const listSchemas = { query: taskListQuerySchema };
tasksRouter.get("/", viewTasks, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await tasks.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const completionSchemas = { query: taskCompletionQuerySchema };
tasksRouter.get("/completion", manageTasks, validate(completionSchemas), async (req, res) => {
  const { query } = input(req, completionSchemas);
  res.json({ data: await tasks.completion(authedCtx(req), query) });
});

const createSchemas = { body: createTaskBodySchema };
tasksRouter.post("/", manageTasks, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { task, created } = await tasks.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: task });
});

tasksRouter.get("/:id", viewTasks, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await tasks.get(authedCtx(req), params.id) });
});

const updateSchemas = { params: idParamSchema, body: updateTaskBodySchema };
tasksRouter.patch("/:id", manageTasks, validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await tasks.update(authedCtx(req), params.id, body) });
});

const itemSchemas = {
  params: z.strictObject({ id: idSchema, itemId: idSchema }),
  body: checkTaskItemBodySchema,
};
tasksRouter.post("/:id/items/:itemId", viewTasks, validate(itemSchemas), async (req, res) => {
  const { params, body } = input(req, itemSchemas);
  res.json({ data: await tasks.checkItem(authedCtx(req), params.id, params.itemId, body) });
});

const actionSchemas = { params: idParamSchema, body: taskActionBodySchema };
tasksRouter.post("/:id/actions", viewTasks, validate(actionSchemas), async (req, res) => {
  const { params, body } = input(req, actionSchemas);
  res.json({ data: await tasks.act(authedCtx(req), params.id, body) });
});

export const taskTemplatesRouter: Router = Router();
taskTemplatesRouter.use(requireAuth(), manageTasks);

const templateListSchemas = { query: taskTemplateListQuerySchema };
taskTemplatesRouter.get("/", validate(templateListSchemas), async (req, res) => {
  const { query } = input(req, templateListSchemas);
  const { rows, total } = await tasks.listTemplates(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const templateCreateSchemas = { body: createTaskTemplateBodySchema };
taskTemplatesRouter.post("/", validate(templateCreateSchemas), async (req, res) => {
  const { body } = input(req, templateCreateSchemas);
  const { template, created } = await tasks.createTemplate(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: template });
});

taskTemplatesRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await tasks.getTemplate(params.id) });
});

const templateUpdateSchemas = { params: idParamSchema, body: taskTemplateBodySchema };
taskTemplatesRouter.put("/:id", validate(templateUpdateSchemas), async (req, res) => {
  const { params, body } = input(req, templateUpdateSchemas);
  res.json({ data: await tasks.updateTemplate(authedCtx(req), params.id, body) });
});

/**
 * /api/v1/comments/… and /api/v1/documents/:refType/:refId/activity (task 7.4, WFL-06): notes
 * and mentions on any document the caller can read, and its full activity history.
 */
export const commentsRouter: Router = Router();
commentsRouter.use(requireAuth(), viewTasks);

const commentListSchemas = { query: commentListQuerySchema };
commentsRouter.get("/", validate(commentListSchemas), async (req, res) => {
  const { query } = input(req, commentListSchemas);
  const { rows, total } = await comments.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const commentCreateSchemas = { body: createCommentBodySchema };
commentsRouter.post("/", validate(commentCreateSchemas), async (req, res) => {
  const { body } = input(req, commentCreateSchemas);
  const { comment, created } = await comments.add(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: comment });
});

commentsRouter.post("/:id/remove", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await comments.remove(authedCtx(req), params.id) });
});

export const documentsRouter: Router = Router();
documentsRouter.use(requireAuth(), viewTasks);

const activitySchemas = { params: documentRefSchema };
documentsRouter.get("/:refType/:refId/activity", validate(activitySchemas), async (req, res) => {
  const { params } = input(req, activitySchemas);
  res.json({ data: await comments.activity(authedCtx(req), params.refType, params.refId) });
});
