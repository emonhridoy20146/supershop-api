import {
  addEmployeeDocumentBodySchema,
  createDepartmentBodySchema,
  createDesignationBodySchema,
  createEmployeeBodySchema,
  createSalaryStructureBodySchema,
  employeeListQuerySchema,
  hrLookupListQuerySchema,
  idParamSchema,
  idSchema,
  updateDepartmentBodySchema,
  updateDesignationBodySchema,
  updateEmployeeBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as hr from "./hr.service";

const idSchemas = { params: idParamSchema };
const lookupSchemas = { query: hrLookupListQuerySchema };

/** /api/v1/departments (HRM-02). */
export const departmentsRouter: Router = Router();
departmentsRouter.use(requireAuth());

departmentsRouter.get(
  "/",
  requirePermission("employee.view"),
  validate(lookupSchemas),
  async (req, res) => {
    const { query } = input(req, lookupSchemas);
    res.json({ data: await hr.listDepartments(query.status) });
  },
);

const departmentCreate = { body: createDepartmentBodySchema };
departmentsRouter.post(
  "/",
  requirePermission("employee.manage"),
  validate(departmentCreate),
  async (req, res) => {
    const { body } = input(req, departmentCreate);
    const { department, created } = await hr.createDepartment(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: department });
  },
);

const departmentUpdate = { params: idParamSchema, body: updateDepartmentBodySchema };
departmentsRouter.patch(
  "/:id",
  requirePermission("employee.manage"),
  validate(departmentUpdate),
  async (req, res) => {
    const { params, body } = input(req, departmentUpdate);
    res.json({ data: await hr.updateDepartment(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/designations (HRM-02). */
export const designationsRouter: Router = Router();
designationsRouter.use(requireAuth());

designationsRouter.get(
  "/",
  requirePermission("employee.view"),
  validate(lookupSchemas),
  async (req, res) => {
    const { query } = input(req, lookupSchemas);
    res.json({ data: await hr.listDesignations(query.status) });
  },
);

const designationCreate = { body: createDesignationBodySchema };
designationsRouter.post(
  "/",
  requirePermission("employee.manage"),
  validate(designationCreate),
  async (req, res) => {
    const { body } = input(req, designationCreate);
    const { designation, created } = await hr.createDesignation(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: designation });
  },
);

const designationUpdate = { params: idParamSchema, body: updateDesignationBodySchema };
designationsRouter.patch(
  "/:id",
  requirePermission("employee.manage"),
  validate(designationUpdate),
  async (req, res) => {
    const { params, body } = input(req, designationUpdate);
    res.json({ data: await hr.updateDesignation(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/employees — the employee master, documents and salaries (HRM-01, HRM-02). */
export const employeesRouter: Router = Router();
employeesRouter.use(requireAuth());

const listSchemas = { query: employeeListQuerySchema };
employeesRouter.get(
  "/",
  requirePermission("employee.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await hr.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createEmployeeBodySchema };
employeesRouter.post(
  "/",
  requirePermission("employee.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { employee, created } = await hr.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: employee });
  },
);

employeesRouter.get(
  "/:id",
  requirePermission("employee.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await hr.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateEmployeeBodySchema };
employeesRouter.patch(
  "/:id",
  requirePermission("employee.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await hr.update(authedCtx(req), params.id, body) });
  },
);

employeesRouter.get(
  "/:id/documents",
  requirePermission("employee.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await hr.documents(authedCtx(req), params.id) });
  },
);

const documentSchemas = { params: idParamSchema, body: addEmployeeDocumentBodySchema };
employeesRouter.post(
  "/:id/documents",
  requirePermission("employee.manage"),
  validate(documentSchemas),
  async (req, res) => {
    const { params, body } = input(req, documentSchemas);
    res.status(201).json({ data: await hr.addDocument(authedCtx(req), params.id, body) });
  },
);

const documentParams = { params: z.strictObject({ id: idSchema, documentId: idSchema }) };
employeesRouter.delete(
  "/:id/documents/:documentId",
  requirePermission("employee.manage"),
  validate(documentParams),
  async (req, res) => {
    const { params } = input(req, documentParams);
    res.json({ data: await hr.removeDocument(authedCtx(req), params.id, params.documentId) });
  },
);

employeesRouter.get(
  "/:id/salary-structures",
  requirePermission("salary.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await hr.structures(authedCtx(req), params.id) });
  },
);

const structureSchemas = { params: idParamSchema, body: createSalaryStructureBodySchema };
employeesRouter.post(
  "/:id/salary-structures",
  requirePermission("salary.manage"),
  validate(structureSchemas),
  async (req, res) => {
    const { params, body } = input(req, structureSchemas);
    res.status(201).json({ data: await hr.addStructure(authedCtx(req), params.id, body) });
  },
);
