import {
  BUSINESS_RULES,
  MAX_IMPORT_FILE_BYTES,
  attendanceQuerySchema,
  clockBodySchema,
  createHolidayBodySchema,
  createLeaveRequestBodySchema,
  createLeaveTypeBodySchema,
  decideLeaveBodySchema,
  holidayQuerySchema,
  idParamSchema,
  idSchema,
  leaveRequestListQuerySchema,
  manualAttendanceBodySchema,
  rosterQuerySchema,
  setRosterBodySchema,
  updateLeaveTypeBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { AppError, forbidden, ruleError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as time from "./time.service";

const idSchemas = { params: idParamSchema };

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES + 1, files: 1, fields: 2, fieldSize: 64, parts: 3 },
}).single("file");

const receiveFile: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) {
        return next(
          new AppError("VALIDATION_FAILED", "Check the upload", [
            { path: "file", message: "Choose the device's CSV or XLSX export" },
          ]),
        );
      }
      if (req.file.size > MAX_IMPORT_FILE_BYTES) {
        return next(ruleError(BUSINESS_RULES.FILE_REJECTED, "The file is too large"));
      }
      return next();
    }
    if (error instanceof multer.MulterError) {
      return next(
        new AppError("VALIDATION_FAILED", "Check the upload", [
          { path: error.field ?? "file", message: error.message },
        ]),
      );
    }
    next(error);
  });
};

/** /api/v1/rosters — weekly shift planning (HRM-03, HRM-13). */
export const rostersRouter: Router = Router();
rostersRouter.use(requireAuth());

const rosterSchemas = { query: rosterQuerySchema };
rostersRouter.get(
  "/",
  requirePermission("roster.view"),
  validate(rosterSchemas),
  async (req, res) => {
    const { query } = input(req, rosterSchemas);
    res.json({ data: await time.roster(authedCtx(req), query) });
  },
);

const setSchemas = { body: setRosterBodySchema };
rostersRouter.put(
  "/",
  requirePermission("roster.manage"),
  validate(setSchemas),
  async (req, res) => {
    const { body } = input(req, setSchemas);
    res.json({ data: await time.setRoster(authedCtx(req), body) });
  },
);

/** /api/v1/attendance — clock in/out, corrections, device import (HRM-04, INT-07). */
export const attendanceRouter: Router = Router();
attendanceRouter.use(requireAuth());

const listSchemas = { query: attendanceQuerySchema };
attendanceRouter.get(
  "/",
  requirePermission("attendance.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await time.listAttendance(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const clockSchemas = { body: clockBodySchema };
attendanceRouter.get(
  "/me",
  requirePermission("hr.self"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await time.ownAttendance(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

attendanceRouter.post(
  "/clock",
  requirePermission("hr.self"),
  validate(clockSchemas),
  async (req, res) => {
    const { body } = input(req, clockSchemas);
    res.json({ data: await time.clock(authedCtx(req), body) });
  },
);

const manualSchemas = { body: manualAttendanceBodySchema };
attendanceRouter.post(
  "/manual",
  requireAnyPermission("hr.self", "attendance.approve"),
  validate(manualSchemas),
  async (req, res) => {
    const { body } = input(req, manualSchemas);
    res.json({ data: await time.manual(authedCtx(req), body) });
  },
);

attendanceRouter.post(
  "/:id/approve",
  requirePermission("attendance.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await time.approve(authedCtx(req), params.id) });
  },
);

const importSchemas = { body: z.strictObject({ branchId: idSchema }) };
attendanceRouter.post(
  "/import",
  requirePermission("attendance.approve"),
  receiveFile,
  validate(importSchemas),
  async (req, res) => {
    const { body } = input(req, importSchemas);
    const file = req.file;
    if (!file) throw new AppError("INTERNAL", "receiveFile() is missing on this route");
    res.json({ data: await time.importDevice(authedCtx(req), body.branchId, file.buffer) });
  },
);

/** /api/v1/leave-types (HRM-05). */
export const leaveTypesRouter: Router = Router();
leaveTypesRouter.use(requireAuth());

const typeListSchemas = {
  query: z.strictObject({ status: z.enum(["active", "all"]).default("active") }),
};
leaveTypesRouter.get(
  "/",
  requireAnyPermission("hr.self", "leave.view"),
  validate(typeListSchemas),
  async (req, res) => {
    const { query } = input(req, typeListSchemas);
    res.json({ data: await time.leaveTypes(query.status === "active") });
  },
);

const typeCreate = { body: createLeaveTypeBodySchema };
leaveTypesRouter.post(
  "/",
  requirePermission("leave.approve"),
  validate(typeCreate),
  async (req, res) => {
    const { body } = input(req, typeCreate);
    const { leaveType, created } = await time.createLeaveType(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: leaveType });
  },
);

const typeUpdate = { params: idParamSchema, body: updateLeaveTypeBodySchema };
leaveTypesRouter.patch(
  "/:id",
  requirePermission("leave.approve"),
  validate(typeUpdate),
  async (req, res) => {
    const { params, body } = input(req, typeUpdate);
    res.json({ data: await time.updateLeaveType(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/leave — requests, decisions and balances (HRM-05). */
export const leaveRouter: Router = Router();
leaveRouter.use(requireAuth());

const leaveListSchemas = { query: leaveRequestListQuerySchema };
leaveRouter.get(
  "/",
  requireAnyPermission("hr.self", "leave.view"),
  validate(leaveListSchemas),
  async (req, res) => {
    const { query } = input(req, leaveListSchemas);
    const { rows, total } = await time.listLeave(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const requestSchemas = { body: createLeaveRequestBodySchema };
leaveRouter.post(
  "/",
  requireAnyPermission("hr.self", "leave.approve"),
  validate(requestSchemas),
  async (req, res) => {
    const { body } = input(req, requestSchemas);
    const { request, created } = await time.requestLeave(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: request });
  },
);

const balanceSchemas = {
  query: z.strictObject({
    employeeId: z.union([idSchema, z.literal("me")]).default("me"),
    year: z.coerce.number().int().min(2000).max(2200),
  }),
};
leaveRouter.get(
  "/balances",
  requireAnyPermission("hr.self", "leave.view"),
  validate(balanceSchemas),
  async (req, res) => {
    const { query } = input(req, balanceSchemas);
    const context = authedCtx(req);
    if (query.employeeId !== "me" && !context.actor.permissions.has("leave.view")) {
      throw forbidden("You can see only your own balance");
    }
    res.json({ data: await time.employeeBalances(context, query.employeeId, query.year) });
  },
);

const decideSchemas = { params: idParamSchema, body: decideLeaveBodySchema };
leaveRouter.post(
  "/:id/decide",
  requirePermission("leave.approve"),
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    res.json({ data: await time.decideLeave(authedCtx(req), params.id, body) });
  },
);

leaveRouter.post(
  "/:id/cancel",
  requireAnyPermission("hr.self", "leave.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await time.cancelLeave(authedCtx(req), params.id) });
  },
);

/** /api/v1/holidays (HRM-05). */
export const holidaysRouter: Router = Router();
holidaysRouter.use(requireAuth());

const holidayList = { query: holidayQuerySchema };
holidaysRouter.get(
  "/",
  requireAnyPermission("hr.self", "leave.view", "roster.view"),
  validate(holidayList),
  async (req, res) => {
    const { query } = input(req, holidayList);
    res.json({ data: await time.holidays(authedCtx(req), query.year, query.branchId) });
  },
);

const holidayCreate = { body: createHolidayBodySchema };
holidaysRouter.post(
  "/",
  requirePermission("leave.approve"),
  validate(holidayCreate),
  async (req, res) => {
    const { body } = input(req, holidayCreate);
    res.status(201).json({ data: await time.addHoliday(authedCtx(req), body) });
  },
);

holidaysRouter.delete(
  "/:id",
  requirePermission("leave.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await time.removeHoliday(authedCtx(req), params.id);
    res.json({ data: { id: params.id } });
  },
);
