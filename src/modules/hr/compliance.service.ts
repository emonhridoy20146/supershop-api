/**
 * HR compliance (task 6.E8, D-153).
 *
 * - HRM-14 / HRM-18: written consents per employee — night work between 10 pm and 6 am (needed
 *   for a woman to be rostered then; checked by the roster) and wages by bank or mobile wallet
 *   (needed for those payments; checked by payroll). A consent runs from its grant until it is
 *   withdrawn; the signed form can be attached.
 * - HRM-19: the harassment complaint committee (members over time, its make-up checked against
 *   the High Court guideline) and its confidential case register with an append-only log and the
 *   inquiry deadline (30 working days, 60 once extended). Only `hr.case.manage` holders see it.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  HR_CASE_INQUIRY_WORKING_DAYS,
  HR_CASE_NEXT,
  businessDateOf,
  committeeProblems,
  consentCovers,
  type CommitteeDto,
  type CommitteeMemberDto,
  type CommitteeRole,
  type ConsentKind,
  type EmployeeConsentDto,
  type HrCaseDto,
  type addCommitteeMemberBodySchema,
  type addHrCaseEventBodySchema,
  type createHrCaseBodySchema,
  type grantConsentBodySchema,
  type hrCaseListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, requireFreeFileFor } from "../files/files.service";
import { isBranchVisible } from "../inventory/scope";
import { userRefs } from "../purchasing/common";
import * as repository from "./compliance.repository";
import type { CaseRow, ConsentRow, MemberRow } from "./compliance.repository";
import * as hrRepository from "./hr.repository";
import { deadline } from "./payroll.service";
import * as timeRepository from "./time.repository";

const CONSENT_OWNER = "employee_consent";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function visibleEmployee(context: AuthedContext, id: string) {
  const row = await hrRepository.findEmployee(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Employee");
  return row;
}

// Consents --------------------------------------------------------------------------------------

async function consentDtos(rows: readonly ConsentRow[]): Promise<EmployeeConsentDto[]> {
  const users = await userRefs(
    db,
    rows.map((row) => row.recordedBy),
  );
  return rows.map((row) => ({
    id: row.id,
    employeeId: row.employeeId,
    kind: row.kind as ConsentKind,
    grantedOn: row.grantedOn,
    revokedOn: row.revokedOn,
    fileId: row.fileId,
    recordedBy: users(row.recordedBy),
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function consents(
  context: AuthedContext,
  employeeId: string,
): Promise<EmployeeConsentDto[]> {
  await visibleEmployee(context, employeeId);
  return consentDtos(await repository.consentsOf(db, [employeeId]));
}

export async function grantConsent(
  context: AuthedContext,
  employeeId: string,
  body: z.output<typeof grantConsentBodySchema>,
): Promise<{ consent: EmployeeConsentDto; created: boolean }> {
  const employee = await visibleEmployee(context, employeeId);
  const existing = await repository.findConsent(db, body.id);
  if (existing) {
    if (existing.employeeId !== employeeId || existing.kind !== body.kind) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different consent has this id");
    }
    const [dto] = await consentDtos([existing]);
    if (!dto) throw notFound("Consent");
    return { consent: dto, created: false };
  }
  const current = await repository.consentsOf(db, [employeeId]);
  if (current.some((row) => row.kind === body.kind && row.revokedOn === null)) {
    throw invalid("kind", "A consent of this kind is already in force; withdraw it first");
  }
  await db.transaction(async (tx) => {
    if (body.fileId) {
      await requireFreeFileFor(
        body.fileId,
        "employee_document",
        "fileId",
        { type: CONSENT_OWNER, id: body.id },
        tx,
      );
    }
    await repository.insertConsent(tx, {
      id: body.id,
      employeeId,
      kind: body.kind,
      grantedOn: body.grantedOn,
      fileId: body.fileId,
      recordedBy: context.actor.id,
    });
    if (body.fileId) await attachToOwner(tx, body.fileId, CONSENT_OWNER, body.id);
    await audit.record(tx, context, {
      action: "consent.granted",
      entityType: "employee_consent",
      entityId: body.id,
      branchId: employee.branchId,
      after: { employeeId, kind: body.kind, grantedOn: body.grantedOn },
    });
  });
  const row = await repository.findConsent(db, body.id);
  const [dto] = row ? await consentDtos([row]) : [];
  if (!dto) throw notFound("Consent");
  return { consent: dto, created: true };
}

export async function revokeConsent(
  context: AuthedContext,
  employeeId: string,
  consentId: string,
  revokedOn: string,
): Promise<EmployeeConsentDto> {
  const employee = await visibleEmployee(context, employeeId);
  await db.transaction(async (tx) => {
    const row = await repository.lockConsent(tx, consentId);
    if (!row || row.employeeId !== employeeId) throw notFound("Consent");
    if (row.revokedOn !== null) throw invalid("revokedOn", "This consent was already withdrawn");
    if (revokedOn < row.grantedOn) throw invalid("revokedOn", "Withdrawn before it was given");
    await repository.revokeConsent(tx, consentId, revokedOn);
    await audit.record(tx, context, {
      action: "consent.revoked",
      entityType: "employee_consent",
      entityId: consentId,
      branchId: employee.branchId,
      before: { revokedOn: null },
      after: { revokedOn },
    });
  });
  const row = await repository.findConsent(db, consentId);
  const [dto] = row ? await consentDtos([row]) : [];
  if (!dto) throw notFound("Consent");
  return dto;
}

/** Which of these employees lack a consent of the kind on the day. */
export async function lackingConsent(
  database: DbOrTx,
  employeeIds: readonly string[],
  kind: ConsentKind,
  date: string,
): Promise<string[]> {
  const rows = await repository.consentsOf(database, employeeIds);
  return [...new Set(employeeIds)].filter(
    (id) =>
      !consentCovers(
        rows.filter((row) => row.employeeId === id),
        kind,
        date,
      ),
  );
}

// Committee -------------------------------------------------------------------------------------

function memberDto(row: MemberRow): CommitteeMemberDto {
  return {
    id: row.id,
    employeeId: row.employeeId,
    name: row.name,
    gender: row.gender,
    role: row.role as CommitteeRole,
    organisation: row.organisation,
    phone: row.phone,
    fromDate: row.fromDate,
    toDate: row.toDate,
  };
}

/** The committee serving on a day (default today), with its problems. */
export async function committee(date?: string): Promise<CommitteeDto> {
  const rows = await repository.membersOn(db, date ?? businessDateOf(new Date()));
  const members = rows.map(memberDto);
  return { members, problems: committeeProblems(members) };
}

export async function addMember(
  context: AuthedContext,
  body: z.output<typeof addCommitteeMemberBodySchema>,
): Promise<CommitteeDto> {
  if (await repository.findMember(db, body.id)) return committee();
  if (body.employeeId) {
    const employee = await hrRepository.findEmployee(db, body.employeeId);
    if (!employee || employee.status === "separated") {
      throw invalid("employeeId", "Choose a current employee");
    }
  }
  if (body.role === "chair") {
    const serving = await repository.membersOn(db, body.fromDate);
    if (serving.some((row) => row.role === "chair")) {
      throw invalid("role", "The committee has a chair; end that membership first");
    }
  }
  await db.transaction(async (tx) => {
    await repository.insertMember(tx, { ...body, createdBy: context.actor.id });
    await audit.record(tx, context, {
      action: "hr_committee.member_added",
      entityType: "hr_committee_member",
      entityId: body.id,
      branchId: null,
      after: { name: body.name, role: body.role, gender: body.gender, fromDate: body.fromDate },
    });
  });
  return committee();
}

export async function endMember(
  context: AuthedContext,
  id: string,
  toDate: string,
): Promise<CommitteeDto> {
  const row = await repository.findMember(db, id);
  if (!row) throw notFound("Committee member");
  if (row.toDate !== null) throw invalid("toDate", "This membership has ended");
  if (toDate < row.fromDate) throw invalid("toDate", "Ends before it began");
  await db.transaction(async (tx) => {
    await repository.endMember(tx, id, toDate);
    await audit.record(tx, context, {
      action: "hr_committee.member_ended",
      entityType: "hr_committee_member",
      entityId: id,
      branchId: null,
      before: { toDate: null },
      after: { toDate },
    });
  });
  return committee();
}

// Cases -----------------------------------------------------------------------------------------

async function caseDtos(database: DbOrTx, rows: readonly CaseRow[]): Promise<HrCaseDto[]> {
  if (rows.length === 0) return [];
  const [events, people] = await Promise.all([
    repository.eventsOf(
      database,
      rows.map((row) => row.id),
    ),
    timeRepository.employeesByIds(
      database,
      rows.flatMap((row) =>
        [row.complainantEmployeeId, row.respondentEmployeeId].filter(
          (id): id is string => id !== null,
        ),
      ),
    ),
  ]);
  const users = await userRefs(
    database,
    events.map((event) => event.by),
  );
  const nameOf = (id: string | null) => people.find((row) => row.id === id)?.name ?? null;
  const today = businessDateOf(new Date());
  return rows.map((row) => {
    const dueOn = row.dueOn ?? row.receivedOn;
    const open = row.status === "received" || row.status === "investigating";
    return {
      id: row.id,
      number: row.number,
      receivedOn: row.receivedOn,
      complainant: {
        employeeId: row.complainantEmployeeId,
        name: nameOf(row.complainantEmployeeId) ?? row.complainantName ?? "",
      },
      respondent: {
        employeeId: row.respondentEmployeeId,
        name: nameOf(row.respondentEmployeeId) ?? row.respondentName,
      },
      summary: row.summary,
      status: row.status,
      outcome: row.outcome,
      closedOn: row.closedOn,
      dueOn,
      extended: row.extended,
      overdue: open && dueOn < today,
      events: events
        .filter((event) => event.caseId === row.id)
        .map((event) => ({
          id: event.id,
          note: event.note,
          at: event.at.toISOString(),
          by: users(event.by),
        })),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function getCase(id: string): Promise<HrCaseDto> {
  const row = await repository.findCase(db, id);
  if (!row) throw notFound("Case");
  const [dto] = await caseDtos(db, [row]);
  if (!dto) throw notFound("Case");
  return dto;
}

export async function listCases(
  query: z.output<typeof hrCaseListQuerySchema>,
): Promise<{ rows: HrCaseDto[]; total: number }> {
  const { rows, total } = await repository.listCases(
    db,
    { status: query.status },
    query.sort.direction,
    pageWindow(query),
  );
  return { rows: await caseDtos(db, rows), total };
}

export async function openCase(
  context: AuthedContext,
  body: z.output<typeof createHrCaseBodySchema>,
): Promise<{ hrCase: HrCaseDto; created: boolean }> {
  if (await repository.findCase(db, body.id)) {
    return { hrCase: await getCase(body.id), created: false };
  }
  for (const [path, id] of [
    ["complainantEmployeeId", body.complainantEmployeeId],
    ["respondentEmployeeId", body.respondentEmployeeId],
  ] as const) {
    if (id && !(await hrRepository.findEmployee(db, id))) throw invalid(path, "Choose an employee");
  }
  const dueOn = await deadline(db, body.receivedOn, HR_CASE_INQUIRY_WORKING_DAYS);
  await db.transaction(async (tx) => {
    const number = await repository.nextCaseNumber(tx);
    await repository.insertCase(tx, {
      id: body.id,
      number,
      receivedOn: body.receivedOn,
      complainantEmployeeId: body.complainantEmployeeId,
      complainantName: body.complainantName,
      respondentEmployeeId: body.respondentEmployeeId,
      respondentName: body.respondentName,
      summary: body.summary,
      dueOn,
      createdBy: context.actor.id,
    });
    await repository.insertEvent(tx, {
      id: newId(),
      caseId: body.id,
      note: "Complaint received",
      by: context.actor.id,
    });
    // The audit keeps no names or summary: the case register is confidential.
    await audit.record(tx, context, {
      action: "hr_case.opened",
      entityType: "hr_case",
      entityId: body.id,
      branchId: null,
      after: { number, receivedOn: body.receivedOn },
    });
  });
  return { hrCase: await getCase(body.id), created: true };
}

/** Logs a step; may move the case on, extend the inquiry once, or close it with the outcome. */
export async function addEvent(
  context: AuthedContext,
  id: string,
  body: z.output<typeof addHrCaseEventBodySchema>,
): Promise<HrCaseDto> {
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const row = await repository.lockCase(tx, id);
    if (!row) throw notFound("Case");
    const closed = row.status === "resolved" || row.status === "dismissed";
    if (closed) {
      throw ruleError(BUSINESS_RULES.HR_CASE_STATE, "The case is closed", { status: row.status });
    }
    if (
      body.status &&
      body.status !== row.status &&
      !HR_CASE_NEXT[row.status].includes(body.status)
    ) {
      throw ruleError(
        BUSINESS_RULES.HR_CASE_STATE,
        `A ${row.status} case cannot become ${body.status}`,
        {
          status: row.status,
        },
      );
    }
    if (body.extend && row.extended) {
      throw ruleError(BUSINESS_RULES.HR_CASE_STATE, "The inquiry was extended already", {
        status: row.status,
      });
    }
    const changes: Parameters<typeof repository.updateCase>[2] = {};
    if (body.status && body.status !== row.status) changes.status = body.status;
    if (body.status === "resolved" || body.status === "dismissed") {
      changes.outcome = body.outcome;
      changes.closedOn = today;
    }
    if (body.extend) {
      changes.extended = true;
      changes.dueOn = await deadline(tx, row.receivedOn, HR_CASE_INQUIRY_WORKING_DAYS * 2);
    }
    if (Object.keys(changes).length > 0) await repository.updateCase(tx, id, changes);
    await repository.insertEvent(tx, {
      id: newId(),
      caseId: id,
      note: body.note,
      by: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "hr_case.updated",
      entityType: "hr_case",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: changes.status ?? row.status, extended: changes.extended ?? row.extended },
    });
  });
  return getCase(id);
}
