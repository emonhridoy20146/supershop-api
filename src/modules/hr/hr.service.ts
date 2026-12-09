/**
 * HR core (HRM-01, HRM-02, D-143): departments, designations, the employee master with its
 * documents, and salary structures effective from a date. Personal numbers (NID, bank and
 * wallet accounts) are masked without `employee.manage`; salaries need `salary.view`.
 */
import {
  CONFLICT_REASONS,
  businessDateOf,
  maskTail,
  salaryTotals,
  structureOn,
  type DepartmentDto,
  type DesignationDto,
  type EmployeeDocumentDto,
  type EmployeeDto,
  type EmployeeListItemDto,
  type SalaryStructureDto,
  type addEmployeeDocumentBodySchema,
  type createDepartmentBodySchema,
  type createDesignationBodySchema,
  type createEmployeeBodySchema,
  type createSalaryStructureBodySchema,
  type employeeListQuerySchema,
  type updateDepartmentBodySchema,
  type updateDesignationBodySchema,
  type updateEmployeeBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, detachFromOwner, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { userRefs } from "../purchasing/common";
import * as repository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";

const DOCUMENT_OWNER = "employee_document";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function duplicateName(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) throw invalid("name", "This name is taken");
  throw error;
}

// Departments and designations ------------------------------------------------------------------

export async function listDepartments(
  status: "active" | "inactive" | "all",
): Promise<DepartmentDto[]> {
  const rows = await repository.listDepartments(db, status);
  return rows.map(({ department, employeeCount }) => ({
    id: department.id,
    name: department.name,
    isActive: department.isActive,
    employeeCount,
  }));
}

export async function createDepartment(
  context: AuthedContext,
  body: z.output<typeof createDepartmentBodySchema>,
): Promise<{ department: DepartmentDto; created: boolean }> {
  const existing = await repository.findDepartment(db, body.id);
  if (!existing) {
    await db
      .transaction(async (tx) => {
        await repository.insertDepartment(tx, body);
        await audit.record(tx, context, {
          action: "department.created",
          entityType: "department",
          entityId: body.id,
          branchId: null,
          after: body,
        });
      })
      .catch(duplicateName);
  }
  const department = (await listDepartments("all")).find((row) => row.id === body.id);
  if (!department) throw notFound("Department");
  return { department, created: !existing };
}

export async function updateDepartment(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateDepartmentBodySchema>,
): Promise<DepartmentDto> {
  const current = await repository.findDepartment(db, id);
  if (!current) throw notFound("Department");
  await db
    .transaction(async (tx) => {
      await repository.updateDepartment(tx, id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      });
      await audit.record(tx, context, {
        action: "department.updated",
        entityType: "department",
        entityId: id,
        branchId: null,
        before: { name: current.name, isActive: current.isActive },
        after: body,
      });
    })
    .catch(duplicateName);
  const department = (await listDepartments("all")).find((row) => row.id === id);
  if (!department) throw notFound("Department");
  return department;
}

export async function listDesignations(
  status: "active" | "inactive" | "all",
): Promise<DesignationDto[]> {
  const rows = await repository.listDesignations(db, status);
  return rows.map(({ designation, employeeCount }) => ({
    id: designation.id,
    name: designation.name,
    grade: designation.grade,
    isActive: designation.isActive,
    employeeCount,
  }));
}

export async function createDesignation(
  context: AuthedContext,
  body: z.output<typeof createDesignationBodySchema>,
): Promise<{ designation: DesignationDto; created: boolean }> {
  const existing = await repository.findDesignation(db, body.id);
  if (!existing) {
    await db
      .transaction(async (tx) => {
        await repository.insertDesignation(tx, body);
        await audit.record(tx, context, {
          action: "designation.created",
          entityType: "designation",
          entityId: body.id,
          branchId: null,
          after: body,
        });
      })
      .catch(duplicateName);
  }
  const designation = (await listDesignations("all")).find((row) => row.id === body.id);
  if (!designation) throw notFound("Designation");
  return { designation, created: !existing };
}

export async function updateDesignation(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateDesignationBodySchema>,
): Promise<DesignationDto> {
  const current = await repository.findDesignation(db, id);
  if (!current) throw notFound("Designation");
  await db
    .transaction(async (tx) => {
      await repository.updateDesignation(tx, id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.grade !== undefined ? { grade: body.grade } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      });
      await audit.record(tx, context, {
        action: "designation.updated",
        entityType: "designation",
        entityId: id,
        branchId: null,
        before: { name: current.name, grade: current.grade, isActive: current.isActive },
        after: body,
      });
    })
    .catch(duplicateName);
  const designation = (await listDesignations("all")).find((row) => row.id === id);
  if (!designation) throw notFound("Designation");
  return designation;
}

// Employees -------------------------------------------------------------------------------------

type StructureWithLines = Awaited<ReturnType<typeof repository.structuresOf>>[number];

function structureDto(
  row: StructureWithLines,
  user: (id: string | null) => { id: string; name: string } | null,
): SalaryStructureDto {
  return {
    id: row.id,
    effectiveFrom: row.effectiveFrom,
    components: row.components.map((line) => ({
      component: line.component,
      label: line.label,
      amountPaisa: line.amountPaisa,
    })),
    ...salaryTotals(row.components),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    createdBy: user(row.createdBy),
  };
}

async function listItems(
  database: DbOrTx,
  rows: readonly EmployeeRow[],
): Promise<EmployeeListItemDto[]> {
  const [branches, departments, designations, names] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.departmentsById(
      database,
      rows.map((row) => row.departmentId),
    ),
    repository.designationsById(
      database,
      rows.map((row) => row.designationId),
    ),
    repository.userNames(
      database,
      rows.map((row) => row.userId),
    ),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Employee");
    const department = row.departmentId ? departments.get(row.departmentId) : undefined;
    const designation = row.designationId ? designations.get(row.designationId) : undefined;
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      branch,
      department: department ? { id: department.id, name: department.name } : null,
      designation: designation
        ? { id: designation.id, name: designation.name, grade: designation.grade }
        : null,
      status: row.status,
      joinedOn: row.joinedOn,
      phone: row.phone,
      user: row.userId ? { id: row.userId, name: names.get(row.userId) ?? "" } : null,
    };
  });
}

async function toDto(context: AuthedContext, row: EmployeeRow): Promise<EmployeeDto> {
  const [item] = await listItems(db, [row]);
  if (!item) throw notFound("Employee");
  const full = context.actor.permissions.has("employee.manage");
  const show = (value: string | null) => (full ? value : maskTail(value));
  let currentSalary: SalaryStructureDto | null | undefined;
  if (context.actor.permissions.has("salary.view")) {
    const structures = await repository.structuresOf(db, [row.id]);
    const current = structureOn(structures, businessDateOf(new Date()));
    const user = await userRefs(db, current ? [current.createdBy] : []);
    currentSalary = current ? structureDto(current, user) : null;
  }
  return {
    ...item,
    gender: row.gender,
    dateOfBirth: row.dateOfBirth,
    email: row.email,
    nidNo: show(row.nidNo),
    address: row.address,
    emergencyContact: row.emergencyContact ?? null,
    leftOn: row.leftOn,
    separationType: row.separationType,
    paymentMethod: row.paymentMethod,
    bankName: row.bankName,
    bankAccountNo: show(row.bankAccountNo),
    mfsProvider: row.mfsProvider,
    mfsNumber: show(row.mfsNumber),
    tin: row.tin,
    ...(currentSalary !== undefined ? { currentSalary } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function loadVisible(context: AuthedContext, id: string): Promise<EmployeeRow> {
  const row = await repository.findEmployee(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Employee");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<EmployeeDto> {
  return toDto(context, await loadVisible(context, id));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof employeeListQuerySchema>,
): Promise<{ rows: EmployeeListItemDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listEmployees(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await listItems(db, result.rows), total: result.total };
}

/** Departments, designations and the staff account must exist and be in use. */
async function checkLinks(
  tx: Tx,
  body: {
    departmentId?: string | null | undefined;
    designationId?: string | null | undefined;
    userId?: string | null | undefined;
  },
  employeeId: string,
): Promise<void> {
  if (body.departmentId) {
    const department = await repository.findDepartment(tx, body.departmentId);
    if (!department?.isActive) throw invalid("departmentId", "Choose a department in use");
  }
  if (body.designationId) {
    const designation = await repository.findDesignation(tx, body.designationId);
    if (!designation?.isActive) throw invalid("designationId", "Choose a designation in use");
  }
  if (body.userId) {
    const names = await repository.userNames(tx, [body.userId]);
    if (!names.has(body.userId)) throw invalid("userId", "No such staff account");
    const other = await repository.employeeOfUser(tx, body.userId, employeeId);
    if (other) throw invalid("userId", `That account belongs to employee ${other.code}`);
  }
}

/** Personal data is not written to the audit log in full. */
function auditable(row: Partial<EmployeeRow>) {
  return {
    ...row,
    nidNo: row.nidNo === undefined ? undefined : maskTail(row.nidNo),
    bankAccountNo: row.bankAccountNo === undefined ? undefined : maskTail(row.bankAccountNo),
    mfsNumber: row.mfsNumber === undefined ? undefined : maskTail(row.mfsNumber),
  };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createEmployeeBodySchema>,
): Promise<{ employee: EmployeeDto; created: boolean }> {
  const existing = await repository.findEmployee(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId) || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different employee has this id");
    }
    return { employee: await toDto(context, existing), created: false };
  }
  assertBranchInScope(context, body.branchId);
  if (body.joinedOn > businessDateOf(new Date())) {
    throw invalid("joinedOn", "Add an employee on or after the day they join");
  }
  if (body.code && (await repository.isCodeTaken(db, body.code))) {
    throw invalid("code", "Another employee uses this code");
  }
  await db.transaction(async (tx) => {
    await checkLinks(tx, body, body.id);
    const code =
      body.code ??
      `E${String((await repository.lockAndReadMaxCodeNumber(tx)) + 1).padStart(5, "0")}`;
    const now = new Date();
    const { id, ...fields } = body;
    const row = {
      ...fields,
      id,
      code,
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    };
    await repository.insertEmployee(tx, row);
    await audit.record(tx, context, {
      action: "employee.created",
      entityType: "employee",
      entityId: id,
      branchId: body.branchId,
      after: auditable(row),
    });
  });
  return { employee: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateEmployeeBodySchema>,
): Promise<EmployeeDto> {
  await loadVisible(context, id);
  if (body.branchId) assertBranchInScope(context, body.branchId);
  await db.transaction(async (tx) => {
    const current = await repository.lockEmployee(tx, id);
    if (!current) throw notFound("Employee");
    if (
      body.ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
    ) {
      throw conflictError(CONFLICT_REASONS.STALE, "Someone else changed this employee. Reload.");
    }
    if (current.status === "separated") {
      throw invalid("status", "A separated employee's record is closed");
    }
    await checkLinks(tx, body, id);
    const changes = changesOf(body);
    const merged = { ...current, ...changes };
    if (
      (merged.paymentMethod === "bank" && !(merged.bankName && merged.bankAccountNo)) ||
      (merged.paymentMethod === "mfs" && !(merged.mfsProvider && merged.mfsNumber))
    ) {
      throw invalid(
        "paymentMethod",
        "A bank payment needs the bank and account; an MFS payment the provider and number",
      );
    }
    const updated = await repository.updateEmployee(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "employee.updated",
      entityType: "employee",
      entityId: id,
      branchId: updated.branchId,
      before: auditable(
        Object.fromEntries(
          Object.keys(changes).map((key) => [key, current[key as keyof EmployeeRow]]),
        ),
      ),
      after: auditable(changes),
    });
  });
  return get(context, id);
}

// Documents -------------------------------------------------------------------------------------

export async function documents(
  context: AuthedContext,
  employeeId: string,
): Promise<EmployeeDocumentDto[]> {
  await loadVisible(context, employeeId);
  const rows = await repository.documentsOf(db, employeeId);
  const user = await userRefs(
    db,
    rows.map(({ document }) => document.uploadedBy),
  );
  const today = businessDateOf(new Date());
  return rows.map(({ document, file }) => ({
    id: document.id,
    title: document.title,
    file: { id: file.id, name: file.name, mime: file.mime },
    expiresOn: document.expiresOn,
    expired: document.expiresOn !== null && document.expiresOn < today,
    uploadedAt: document.uploadedAt.toISOString(),
    uploadedBy: user(document.uploadedBy),
  }));
}

export async function addDocument(
  context: AuthedContext,
  employeeId: string,
  body: z.output<typeof addEmployeeDocumentBodySchema>,
): Promise<EmployeeDocumentDto[]> {
  const employee = await loadVisible(context, employeeId);
  const existing = await repository.findDocument(db, body.id);
  if (existing) {
    if (existing.employeeId !== employeeId) throw invalid("id", "This id is taken");
    return documents(context, employeeId);
  }
  await requireFreeFileFor(body.fileId, "employee_document", "fileId", {
    type: DOCUMENT_OWNER,
    id: body.id,
  });
  await db.transaction(async (tx) => {
    await repository.insertDocument(tx, {
      id: body.id,
      employeeId,
      title: body.title,
      fileId: body.fileId,
      expiresOn: body.expiresOn,
      uploadedBy: context.actor.id,
    });
    await attachToOwner(tx, body.fileId, DOCUMENT_OWNER, body.id);
    await audit.record(tx, context, {
      action: "employee_document.added",
      entityType: "employee",
      entityId: employeeId,
      branchId: employee.branchId,
      after: { documentId: body.id, title: body.title, expiresOn: body.expiresOn },
    });
  });
  return documents(context, employeeId);
}

export async function removeDocument(
  context: AuthedContext,
  employeeId: string,
  documentId: string,
): Promise<EmployeeDocumentDto[]> {
  const employee = await loadVisible(context, employeeId);
  const document = await repository.findDocument(db, documentId);
  if (!document || document.employeeId !== employeeId) throw notFound("Employee document");
  await db.transaction(async (tx) => {
    await repository.deleteDocument(tx, documentId);
    await detachFromOwner(tx, document.fileId, DOCUMENT_OWNER, documentId);
    await audit.record(tx, context, {
      action: "employee_document.removed",
      entityType: "employee",
      entityId: employeeId,
      branchId: employee.branchId,
      before: { documentId, title: document.title },
    });
  });
  return documents(context, employeeId);
}

// Salary structures -----------------------------------------------------------------------------

export async function structures(
  context: AuthedContext,
  employeeId: string,
): Promise<SalaryStructureDto[]> {
  await loadVisible(context, employeeId);
  const rows = await repository.structuresOf(db, [employeeId]);
  const user = await userRefs(
    db,
    rows.map((row) => row.createdBy),
  );
  return rows.map((row) => structureDto(row, user));
}

/**
 * A salary from a date. Structures are never edited: a raise is a new structure from its date.
 * Idempotent on `id`.
 */
export async function addStructure(
  context: AuthedContext,
  employeeId: string,
  body: z.output<typeof createSalaryStructureBodySchema>,
): Promise<SalaryStructureDto[]> {
  const employee = await loadVisible(context, employeeId);
  if (!context.actor.permissions.has("salary.manage")) throw forbidden();
  const existing = await repository.findStructure(db, body.id);
  if (existing) {
    if (existing.employeeId !== employeeId) throw invalid("id", "This id is taken");
    return structures(context, employeeId);
  }
  if (employee.status === "separated") {
    throw invalid("effectiveFrom", "A separated employee gets no new salary");
  }
  if (body.effectiveFrom < employee.joinedOn) {
    throw invalid("effectiveFrom", "Before the employee joined");
  }
  try {
    await db.transaction(async (tx) => {
      await repository.insertStructure(
        tx,
        {
          id: body.id,
          employeeId,
          effectiveFrom: body.effectiveFrom,
          note: body.note,
          createdBy: context.actor.id,
        },
        body.components.map((line) => ({ id: newId(), structureId: body.id, ...line })),
      );
      await audit.record(tx, context, {
        action: "salary_structure.created",
        entityType: "salary_structure",
        entityId: body.id,
        branchId: employee.branchId,
        // Amounts stay in the sealed structure only (06 §12a, D-232).
        after: {
          employeeId,
          effectiveFrom: body.effectiveFrom,
          components: body.components.map((line) => line.component),
        },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
      throw invalid("effectiveFrom", "The employee already has a salary from this date");
    }
    throw error;
  }
  return structures(context, employeeId);
}
