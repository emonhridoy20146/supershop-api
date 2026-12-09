import type { EmployeeStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  departments,
  designations,
  employeeDocuments,
  employees,
  files,
  salaryComponents,
  salaryStructures,
  users,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import {
  openComponent,
  openEmployee,
  sealComponent,
  sealEmployee,
  type EmployeeInsert,
  type SalaryComponentInsert,
} from "./sensitive";

export type DepartmentRow = typeof departments.$inferSelect;
export type DesignationRow = typeof designations.$inferSelect;
export type { EmployeeRow } from "./sensitive";
export type SalaryStructureRow = typeof salaryStructures.$inferSelect;

// Departments and designations ------------------------------------------------------------------

export function listDepartments(database: DbOrTx, status: "active" | "inactive" | "all") {
  return database
    .select({
      department: departments,
      employeeCount: sql<number>`(select count(*)::int from employees e where e.department_id = departments.id and e.status <> 'separated')`,
    })
    .from(departments)
    .where(status === "all" ? undefined : eq(departments.isActive, status === "active"))
    .orderBy(asc(departments.name));
}

export async function findDepartment(database: DbOrTx, id: string) {
  const [row] = await database.select().from(departments).where(eq(departments.id, id));
  return row;
}

export async function insertDepartment(tx: Tx, row: typeof departments.$inferInsert) {
  await tx.insert(departments).values(row);
}

export async function updateDepartment(
  tx: Tx,
  id: string,
  changes: Partial<typeof departments.$inferInsert>,
) {
  await tx.update(departments).set(changes).where(eq(departments.id, id));
}

export function listDesignations(database: DbOrTx, status: "active" | "inactive" | "all") {
  return database
    .select({
      designation: designations,
      employeeCount: sql<number>`(select count(*)::int from employees e where e.designation_id = designations.id and e.status <> 'separated')`,
    })
    .from(designations)
    .where(status === "all" ? undefined : eq(designations.isActive, status === "active"))
    .orderBy(asc(designations.name));
}

export async function findDesignation(database: DbOrTx, id: string) {
  const [row] = await database.select().from(designations).where(eq(designations.id, id));
  return row;
}

export async function insertDesignation(tx: Tx, row: typeof designations.$inferInsert) {
  await tx.insert(designations).values(row);
}

export async function updateDesignation(
  tx: Tx,
  id: string,
  changes: Partial<typeof designations.$inferInsert>,
) {
  await tx.update(designations).set(changes).where(eq(designations.id, id));
}

// Employees -------------------------------------------------------------------------------------

export async function findEmployee(database: DbOrTx, id: string) {
  const [row] = await database.select().from(employees).where(eq(employees.id, id));
  return row && openEmployee(row);
}

export async function lockEmployee(tx: Tx, id: string) {
  const [row] = await tx.select().from(employees).where(eq(employees.id, id)).for("update");
  return row && openEmployee(row);
}

export async function isCodeTaken(database: DbOrTx, code: string, exceptId?: string) {
  const [row] = await database
    .select({ id: employees.id })
    .from(employees)
    .where(and(eq(employees.code, code), exceptId ? ne(employees.id, exceptId) : undefined));
  return row !== undefined;
}

/** The highest generated code number (`E00012` → 12) under the code lock. */
export async function lockAndReadMaxCodeNumber(tx: Tx): Promise<number> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('employees.code', 0))`);
  const [row] = await tx
    .select({
      max: sql<number>`coalesce(max(substring(${employees.code} from 2)::bigint), 0)`.mapWith(
        Number,
      ),
    })
    .from(employees)
    .where(sql`${employees.code} ~ '^E[0-9]{5,11}$'`);
  return row?.max ?? 0;
}

/** Another employee already linked to this staff account. */
export async function employeeOfUser(database: DbOrTx, userId: string, exceptId?: string) {
  const [row] = await database
    .select({ id: employees.id, code: employees.code })
    .from(employees)
    .where(and(eq(employees.userId, userId), exceptId ? ne(employees.id, exceptId) : undefined));
  return row;
}

export async function insertEmployee(tx: Tx, row: EmployeeInsert) {
  await tx.insert(employees).values(sealEmployee(row));
}

export async function updateEmployee(tx: Tx, id: string, changes: Partial<EmployeeInsert>) {
  const [row] = await tx
    .update(employees)
    .set(sealEmployee(changes))
    .where(eq(employees.id, id))
    .returning();
  if (!row) throw new Error("employee update returned nothing");
  return openEmployee(row);
}

export async function listEmployees(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    departmentId?: string | undefined;
    designationId?: string | undefined;
    status: EmployeeStatus | "current" | "all";
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "joinedOn"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(employees.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(employees.branchId, filters.branchId));
  if (filters.departmentId) conditions.push(eq(employees.departmentId, filters.departmentId));
  if (filters.designationId) conditions.push(eq(employees.designationId, filters.designationId));
  if (filters.status === "current") conditions.push(ne(employees.status, "separated"));
  else if (filters.status !== "all") conditions.push(eq(employees.status, filters.status));
  if (filters.q) {
    const like = `%${filters.q}%`;
    conditions.push(
      sql`(${employees.code} ilike ${like} or ${employees.name} ilike ${like} or ${employees.phone} ilike ${like})`,
    );
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "name"
      ? employees.name
      : page.sort.field === "joinedOn"
        ? employees.joinedOn
        : employees.code;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(employees)
      .where(where)
      .orderBy(direction(column), asc(employees.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(employees).where(where),
  ]);
  return { rows: rows.map(openEmployee), total: total?.n ?? 0 };
}

export async function userNames(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row.name]));
}

export async function departmentsById(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, DepartmentRow>();
  const rows = await database.select().from(departments).where(inArray(departments.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function designationsById(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, DesignationRow>();
  const rows = await database.select().from(designations).where(inArray(designations.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

// Documents -------------------------------------------------------------------------------------

export function documentsOf(database: DbOrTx, employeeId: string) {
  return database
    .select({
      document: employeeDocuments,
      file: { id: files.id, name: files.originalName, mime: files.mime },
    })
    .from(employeeDocuments)
    .innerJoin(files, eq(files.id, employeeDocuments.fileId))
    .where(eq(employeeDocuments.employeeId, employeeId))
    .orderBy(desc(employeeDocuments.uploadedAt));
}

export async function findDocument(database: DbOrTx, id: string) {
  const [row] = await database.select().from(employeeDocuments).where(eq(employeeDocuments.id, id));
  return row;
}

export async function insertDocument(tx: Tx, row: typeof employeeDocuments.$inferInsert) {
  await tx.insert(employeeDocuments).values(row);
}

export async function deleteDocument(tx: Tx, id: string) {
  await tx.delete(employeeDocuments).where(eq(employeeDocuments.id, id));
}

// Salary structures -----------------------------------------------------------------------------

export async function structuresOf(database: DbOrTx, employeeIds: readonly string[]) {
  if (employeeIds.length === 0) return [];
  const rows = await database
    .select()
    .from(salaryStructures)
    .where(inArray(salaryStructures.employeeId, [...employeeIds]))
    .orderBy(desc(salaryStructures.effectiveFrom));
  const components =
    rows.length === 0
      ? []
      : await database
          .select()
          .from(salaryComponents)
          .where(
            inArray(
              salaryComponents.structureId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(salaryComponents.structureId), asc(salaryComponents.id));
  const opened = components.map(openComponent);
  return rows.map((row) => ({
    ...row,
    components: opened.filter((line) => line.structureId === row.id),
  }));
}

export async function findStructure(database: DbOrTx, id: string) {
  const [row] = await database.select().from(salaryStructures).where(eq(salaryStructures.id, id));
  return row;
}

export async function insertStructure(
  tx: Tx,
  row: typeof salaryStructures.$inferInsert,
  components: SalaryComponentInsert[],
) {
  await tx.insert(salaryStructures).values(row);
  await tx.insert(salaryComponents).values(components.map(sealComponent));
}
