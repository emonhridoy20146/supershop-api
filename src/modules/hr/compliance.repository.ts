import { and, asc, desc, eq, inArray, isNull, lte, or, gt, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { employeeConsents, hrCaseEvents, hrCases, hrCommitteeMembers } from "../../db/schema";

export type ConsentRow = typeof employeeConsents.$inferSelect;
export type CaseRow = typeof hrCases.$inferSelect;
export type MemberRow = typeof hrCommitteeMembers.$inferSelect;

export function consentsOf(database: DbOrTx, employeeIds: readonly string[]) {
  if (employeeIds.length === 0) return Promise.resolve([] as ConsentRow[]);
  return database
    .select()
    .from(employeeConsents)
    .where(inArray(employeeConsents.employeeId, [...new Set(employeeIds)]))
    .orderBy(asc(employeeConsents.grantedOn));
}

export async function findConsent(database: DbOrTx, id: string) {
  const [row] = await database.select().from(employeeConsents).where(eq(employeeConsents.id, id));
  return row;
}

export async function lockConsent(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(employeeConsents)
    .where(eq(employeeConsents.id, id))
    .for("update");
  return row;
}

export async function insertConsent(tx: Tx, row: typeof employeeConsents.$inferInsert) {
  await tx.insert(employeeConsents).values(row);
}

export async function revokeConsent(tx: Tx, id: string, revokedOn: string) {
  await tx.update(employeeConsents).set({ revokedOn }).where(eq(employeeConsents.id, id));
}

/** Members serving on a day. */
export function membersOn(database: DbOrTx, date: string) {
  return database
    .select()
    .from(hrCommitteeMembers)
    .where(
      and(
        lte(hrCommitteeMembers.fromDate, date),
        or(isNull(hrCommitteeMembers.toDate), gt(hrCommitteeMembers.toDate, date)),
      ),
    )
    .orderBy(asc(hrCommitteeMembers.role), asc(hrCommitteeMembers.name));
}

export async function findMember(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(hrCommitteeMembers)
    .where(eq(hrCommitteeMembers.id, id));
  return row;
}

export async function insertMember(tx: Tx, row: typeof hrCommitteeMembers.$inferInsert) {
  await tx.insert(hrCommitteeMembers).values(row);
}

export async function endMember(tx: Tx, id: string, toDate: string) {
  await tx.update(hrCommitteeMembers).set({ toDate }).where(eq(hrCommitteeMembers.id, id));
}

export async function findCase(database: DbOrTx, id: string) {
  const [row] = await database.select().from(hrCases).where(eq(hrCases.id, id));
  return row;
}

export async function lockCase(tx: Tx, id: string) {
  const [row] = await tx.select().from(hrCases).where(eq(hrCases.id, id)).for("update");
  return row;
}

export async function nextCaseNumber(tx: Tx): Promise<string> {
  const result = await tx.execute<{ next: string }>(
    sql`select nextval('hr_case_number_seq')::text as next`,
  );
  return `HC-${(result.rows[0]?.next ?? "0").padStart(6, "0")}`;
}

export async function insertCase(tx: Tx, row: typeof hrCases.$inferInsert) {
  await tx.insert(hrCases).values(row);
}

export async function updateCase(
  tx: Tx,
  id: string,
  changes: Partial<typeof hrCases.$inferInsert>,
) {
  await tx
    .update(hrCases)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(hrCases.id, id));
}

export async function insertEvent(tx: Tx, row: typeof hrCaseEvents.$inferInsert) {
  await tx.insert(hrCaseEvents).values(row);
}

export function eventsOf(database: DbOrTx, caseIds: readonly string[]) {
  if (caseIds.length === 0) return Promise.resolve([] as (typeof hrCaseEvents.$inferSelect)[]);
  return database
    .select()
    .from(hrCaseEvents)
    .where(inArray(hrCaseEvents.caseId, [...caseIds]))
    .orderBy(asc(hrCaseEvents.at));
}

export async function listCases(
  database: DbOrTx,
  filter: { status?: CaseRow["status"] | undefined },
  order: "asc" | "desc",
  window: { limit: number; offset: number },
): Promise<{ rows: CaseRow[]; total: number }> {
  const where = filter.status ? eq(hrCases.status, filter.status) : undefined;
  const by = order === "asc" ? asc : desc;
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(hrCases)
      .where(where)
      .orderBy(by(hrCases.receivedOn), by(hrCases.number))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(hrCases)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
