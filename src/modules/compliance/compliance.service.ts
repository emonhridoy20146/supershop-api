/**
 * Compliance calendar module (task 6.E9, D-155).
 *
 * - CMP-01 licences of the company (legal entity) or a site (branch, warehouse, dark store), with
 *   number, authority, dates and scans. Renewing records the new licence against the old one,
 *   which leaves the register and has its renewal task closed.
 * - CMP-02 the daily `compliance-renewals` job opens a renewal task `renewalLeadDays` before a
 *   licence expires (30 days for a scale) and tells the owner, accountants and the site's managers,
 *   again once it has expired; the dashboard shows sites operating on expired permits.
 * - CMP-03 weighing scales per site with their verification history (append-only).
 * - CMP-04 inspections and visits with findings, corrective actions, a follow-up date and any
 *   fine; paying a fine posts Dr Fines and penalties (6800) / Cr the cash or bank account.
 * - CMP-05 the filing calendar: VAT returns per legal entity and quarterly withholding returns
 *   (marked filed by hand), VDS/TDS and salary-tax deposits (known from the books).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  FILING_KIND_LABELS,
  addBusinessDays,
  addPaisa,
  businessDateOf,
  expiryState,
  filingStatus,
  fiscalQuarterOf,
  paisa,
  periodBounds,
  vatReturnDueDate,
  withholdingDepositDue,
  type BranchRefDto,
  type ComplianceDashboardDto,
  type ComplianceTaskDto,
  type ExpiryState,
  type FilingCalendarItemDto,
  type InspectionDto,
  type LicenceDto,
  type ScaleDto,
  type createInspectionBodySchema,
  type createLicenceBodySchema,
  type createScaleBodySchema,
  type complianceTaskListQuerySchema,
  type inspectionListQuerySchema,
  type licenceListQuerySchema,
  type payFineBodySchema,
  type recordFilingBodySchema,
  type scaleListQuerySchema,
  type updateComplianceTaskBodySchema,
  type verifyScaleBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { complianceTasks, inspections, licences, weighingScales } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { attachToOwner, requireFreeFileFor } from "../files/files.service";
import * as hrTaxRepository from "../hr/statutory-pay.repository";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import * as entitiesRepository from "../org/legal-entities.repository";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import * as repository from "./compliance.repository";
import type { InspectionRow, LicenceRow, ScaleRow, TaskRow } from "./compliance.repository";

const SCALE_LEAD_DAYS = 30;
const OWNER = { licence: "licence", scale: "weighing_scale", inspection: "inspection" } as const;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function stateError(message: string, details?: Record<string, unknown>): AppError {
  return ruleError(BUSINESS_RULES.COMPLIANCE_STATE, message, details);
}

function today(): string {
  return businessDateOf(new Date());
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function scopeOf(context: AuthedContext): "all" | string[] {
  const scope = context.actor.branchIds;
  return scope === "all" ? "all" : [...scope];
}

/** The legal entities whose company-level licences a caller sees (those of their branches). */
async function visibleEntityIds(context: AuthedContext): Promise<string[]> {
  const scope = scopeOf(context);
  if (scope === "all") return (await repository.activeEntities(db)).map((row) => row.id);
  return [...new Set((await entitiesRepository.entityOfBranches(db, scope)).values())];
}

async function attachFiles(
  tx: Tx,
  fileIds: readonly string[],
  owner: { type: string; id: string },
): Promise<void> {
  for (const [index, fileId] of fileIds.entries()) {
    await requireFreeFileFor(fileId, "document_attachment", `fileIds.${index}`, owner, tx);
    await attachToOwner(tx, fileId, owner.type, owner.id);
  }
}

// Licences (CMP-01) -----------------------------------------------------------------------------

async function licenceDtos(database: DbOrTx, rows: readonly LicenceRow[]): Promise<LicenceDto[]> {
  const day = today();
  const [entities, branches, tasks] = await Promise.all([
    repository.entityNames(
      database,
      rows.flatMap((row) => (row.legalEntityId ? [row.legalEntityId] : [])),
    ),
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    repository.openTasksOf(
      database,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => {
    const entity = entities.find((candidate) => candidate.id === row.legalEntityId);
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      number: row.number,
      authority: row.authority,
      legalEntity: entity ? { id: entity.id, name: entity.name } : null,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      issuedOn: row.issuedOn,
      expiresOn: row.expiresOn,
      renewalLeadDays: row.renewalLeadDays,
      state: expiryState(row.expiresOn, day, row.renewalLeadDays),
      daysToExpiry: row.expiresOn ? daysBetween(day, row.expiresOn) : null,
      fileIds: row.fileIds,
      note: row.note,
      isActive: row.isActive,
      renewsLicenceId: row.renewsLicenceId,
      renewedById: row.renewedById,
      openTaskId: tasks.find((task) => task.subjectId === row.id)?.id ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function visibleLicence(context: AuthedContext, id: string): Promise<LicenceRow> {
  const row = await repository.findLicence(db, id);
  if (!row) throw notFound("Licence");
  if (row.branchId && !isBranchVisible(context, row.branchId)) throw notFound("Licence");
  if (row.legalEntityId && !(await visibleEntityIds(context)).includes(row.legalEntityId)) {
    throw notFound("Licence");
  }
  return row;
}

export async function getLicence(context: AuthedContext, id: string): Promise<LicenceDto> {
  const [dto] = await licenceDtos(db, [await visibleLicence(context, id)]);
  if (!dto) throw notFound("Licence");
  return dto;
}

/** The day by which a state holds: expired before today, expiring within the lead days. */
function stateFilter(
  column: typeof licences.expiresOn | typeof weighingScales.expiresOn,
  state: ExpiryState,
  lead: SQL,
): SQL | undefined {
  const day = today();
  switch (state) {
    case "no_expiry":
      return isNull(column);
    case "expired":
      return sql`${column} < ${day}::date`;
    case "expiring":
      return sql`${column} >= ${day}::date and ${column} <= ${day}::date + ${lead}`;
    case "valid":
      return sql`${column} > ${day}::date + ${lead}`;
  }
}

export async function listLicences(
  context: AuthedContext,
  query: z.output<typeof licenceListQuerySchema>,
): Promise<{ rows: LicenceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    repository.licenceScope(scopeOf(context), await visibleEntityIds(context)),
    query.active === "all" ? undefined : eq(licences.isActive, query.active === "true"),
    query.kind ? eq(licences.kind, query.kind) : undefined,
    query.branchId ? eq(licences.branchId, query.branchId) : undefined,
    query.legalEntityId ? eq(licences.legalEntityId, query.legalEntityId) : undefined,
    query.state
      ? stateFilter(licences.expiresOn, query.state, sql`${licences.renewalLeadDays}`)
      : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const order =
    query.sort.field === "kind"
      ? [by(licences.kind), asc(licences.title)]
      : [
          sql`${licences.expiresOn} ${query.sort.direction === "asc" ? sql`asc` : sql`desc`} nulls last`,
        ];
  const { rows, total } = await repository.listLicences(db, where, order, pageWindow(query));
  return { rows: await licenceDtos(db, rows), total };
}

export async function recordLicence(
  context: AuthedContext,
  body: z.output<typeof createLicenceBodySchema>,
): Promise<{ licence: LicenceDto; created: boolean }> {
  const existing = await repository.findLicence(db, body.id);
  if (existing) {
    if (existing.number !== body.number || existing.kind !== body.kind) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different licence has this id");
    }
    return { licence: await getLicence(context, existing.id), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  if (body.legalEntityId) {
    if (!(await visibleEntityIds(context)).includes(body.legalEntityId)) {
      throw invalid("legalEntityId", "Choose one of your companies");
    }
  }
  await db.transaction(async (tx) => {
    if (body.renewsLicenceId) {
      const old = await repository.lockLicence(tx, body.renewsLicenceId);
      if (
        !old ||
        old.kind !== body.kind ||
        old.branchId !== body.branchId ||
        old.legalEntityId !== body.legalEntityId
      ) {
        throw invalid("renewsLicenceId", "Choose a licence of the same kind for the same site");
      }
      if (!old.isActive) throw stateError("That licence was renewed or retired already");
      await repository.updateLicence(tx, old.id, { isActive: false, renewedById: body.id });
      await repository.closeTasksOf(tx, old.id, context.actor.id);
    }
    await repository.insertLicence(tx, {
      id: body.id,
      kind: body.kind,
      title: body.title,
      number: body.number,
      authority: body.authority,
      legalEntityId: body.legalEntityId,
      branchId: body.branchId,
      issuedOn: body.issuedOn,
      expiresOn: body.expiresOn,
      renewalLeadDays: body.renewalLeadDays,
      fileIds: body.fileIds,
      note: body.note,
      renewsLicenceId: body.renewsLicenceId,
      createdBy: context.actor.id,
    });
    await attachFiles(tx, body.fileIds, { type: OWNER.licence, id: body.id });
    await audit.record(tx, context, {
      action: "licence.recorded",
      entityType: "licence",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  return { licence: await getLicence(context, body.id), created: true };
}

export async function deactivateLicence(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<LicenceDto> {
  const row = await visibleLicence(context, id);
  if (!row.isActive) throw stateError("This licence is off the register already");
  await db.transaction(async (tx) => {
    await repository.updateLicence(tx, id, { isActive: false });
    await repository.closeTasksOf(tx, id, context.actor.id);
    await audit.record(tx, context, {
      action: "licence.deactivated",
      entityType: "licence",
      entityId: id,
      branchId: row.branchId,
      before: { isActive: true },
      after: { isActive: false },
      reason,
    });
  });
  return getLicence(context, id);
}

// Scales (CMP-03) -------------------------------------------------------------------------------

async function scaleDtos(database: DbOrTx, rows: readonly ScaleRow[]): Promise<ScaleDto[]> {
  const day = today();
  const [branches, history, tasks] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.verificationsOf(
      database,
      rows.map((row) => row.id),
    ),
    repository.openTasksOf(
      database,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Scale");
    return {
      id: row.id,
      branch,
      serialNo: row.serialNo,
      make: row.make,
      model: row.model,
      capacityMilli: row.capacityMilli,
      location: row.location,
      verificationNo: row.verificationNo,
      verifiedOn: row.verifiedOn,
      expiresOn: row.expiresOn,
      state: expiryState(row.expiresOn, day, SCALE_LEAD_DAYS),
      daysToExpiry: daysBetween(day, row.expiresOn),
      isActive: row.isActive,
      note: row.note,
      verifications: history
        .filter((item) => item.scaleId === row.id)
        .map((item) => ({
          verificationNo: item.verificationNo,
          verifiedOn: item.verifiedOn,
          expiresOn: item.expiresOn,
          fileIds: item.fileIds,
          recordedAt: item.recordedAt.toISOString(),
        })),
      openTaskId: tasks.find((task) => task.subjectId === row.id)?.id ?? null,
    };
  });
}

async function visibleScale(context: AuthedContext, id: string): Promise<ScaleRow> {
  const row = await repository.findScale(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Scale");
  return row;
}

export async function getScale(context: AuthedContext, id: string): Promise<ScaleDto> {
  const [dto] = await scaleDtos(db, [await visibleScale(context, id)]);
  if (!dto) throw notFound("Scale");
  return dto;
}

export async function listScales(
  context: AuthedContext,
  query: z.output<typeof scaleListQuerySchema>,
): Promise<{ rows: ScaleDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = scopeOf(context);
  const where = and(
    scope === "all"
      ? undefined
      : scope.length
        ? inArray(weighingScales.branchId, scope)
        : sql`false`,
    query.active === "all" ? undefined : eq(weighingScales.isActive, query.active === "true"),
    query.branchId ? eq(weighingScales.branchId, query.branchId) : undefined,
    query.state
      ? stateFilter(weighingScales.expiresOn, query.state, sql`${SCALE_LEAD_DAYS}`)
      : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const order =
    query.sort.field === "serialNo"
      ? [by(weighingScales.serialNo)]
      : [by(weighingScales.expiresOn)];
  const { rows, total } = await repository.listScales(db, where, order, pageWindow(query));
  return { rows: await scaleDtos(db, rows), total };
}

export async function registerScale(
  context: AuthedContext,
  body: z.output<typeof createScaleBodySchema>,
): Promise<{ scale: ScaleDto; created: boolean }> {
  const existing = await repository.findScale(db, body.id);
  if (existing) {
    if (existing.serialNo !== body.serialNo) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different scale has this id");
    }
    return { scale: await getScale(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  if (await repository.findScaleBySerial(db, body.serialNo)) {
    throw invalid("serialNo", "A scale with this serial number is registered");
  }
  if (body.expiresOn <= body.verifiedOn)
    throw invalid("expiresOn", "Expires before it was verified");
  await db.transaction(async (tx) => {
    await repository.insertScale(tx, {
      id: body.id,
      branchId: body.branchId,
      serialNo: body.serialNo,
      make: body.make,
      model: body.model,
      capacityMilli: body.capacityMilli,
      location: body.location,
      verificationNo: body.verificationNo,
      verifiedOn: body.verifiedOn,
      expiresOn: body.expiresOn,
      note: body.note,
      createdBy: context.actor.id,
    });
    await repository.insertVerification(tx, {
      id: newId(),
      scaleId: body.id,
      verificationNo: body.verificationNo,
      verifiedOn: body.verifiedOn,
      expiresOn: body.expiresOn,
      fileIds: body.fileIds,
      recordedBy: context.actor.id,
    });
    await attachFiles(tx, body.fileIds, { type: OWNER.scale, id: body.id });
    await audit.record(tx, context, {
      action: "scale.recorded",
      entityType: "scale",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  return { scale: await getScale(context, body.id), created: true };
}

export async function verifyScale(
  context: AuthedContext,
  id: string,
  body: z.output<typeof verifyScaleBodySchema>,
): Promise<ScaleDto> {
  const scale = await visibleScale(context, id);
  if (!scale.isActive) throw stateError("This scale is out of use");
  await db.transaction(async (tx) => {
    const locked = await repository.lockScale(tx, id);
    if (!locked) throw notFound("Scale");
    if (body.verifiedOn < locked.verifiedOn) {
      throw invalid("verifiedOn", "A newer verification is recorded");
    }
    await repository.updateScale(tx, id, {
      verificationNo: body.verificationNo,
      verifiedOn: body.verifiedOn,
      expiresOn: body.expiresOn,
    });
    await repository.insertVerification(tx, {
      id: newId(),
      scaleId: id,
      verificationNo: body.verificationNo,
      verifiedOn: body.verifiedOn,
      expiresOn: body.expiresOn,
      fileIds: body.fileIds,
      recordedBy: context.actor.id,
    });
    await attachFiles(tx, body.fileIds, { type: OWNER.scale, id: `${id}` });
    await repository.closeTasksOf(tx, id, context.actor.id);
    await audit.record(tx, context, {
      action: "scale.verified",
      entityType: "scale",
      entityId: id,
      branchId: scale.branchId,
      before: { verificationNo: locked.verificationNo, expiresOn: locked.expiresOn },
      after: { ...body },
    });
  });
  return getScale(context, id);
}

export async function deactivateScale(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<ScaleDto> {
  const scale = await visibleScale(context, id);
  if (!scale.isActive) throw stateError("This scale is out of use already");
  await db.transaction(async (tx) => {
    await repository.updateScale(tx, id, { isActive: false });
    await repository.closeTasksOf(tx, id, context.actor.id);
    await audit.record(tx, context, {
      action: "scale.deactivated",
      entityType: "scale",
      entityId: id,
      branchId: scale.branchId,
      before: { isActive: true },
      after: { isActive: false },
      reason,
    });
  });
  return getScale(context, id);
}

// Renewal tasks (CMP-02) ------------------------------------------------------------------------

async function taskDtos(database: DbOrTx, rows: readonly TaskRow[]): Promise<ComplianceTaskDto[]> {
  const day = today();
  const [branches, users] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    userRefs(
      database,
      rows.map((row) => row.assigneeUserId),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    subjectType: row.subjectType as ComplianceTaskDto["subjectType"],
    subjectId: row.subjectId,
    title: row.title,
    branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
    dueOn: row.dueOn,
    status: row.status,
    overdue: row.status === "open" && row.dueOn < day,
    assignee: users(row.assigneeUserId),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
  }));
}

export async function listTasks(
  context: AuthedContext,
  query: z.output<typeof complianceTaskListQuerySchema>,
): Promise<{ rows: ComplianceTaskDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    repository.taskScope(scopeOf(context)),
    query.status ? eq(complianceTasks.status, query.status) : undefined,
    query.branchId ? eq(complianceTasks.branchId, query.branchId) : undefined,
    query.mine === "true" ? eq(complianceTasks.assigneeUserId, context.actor.id) : undefined,
  );
  const { rows, total } = await repository.listTasks(
    db,
    where,
    query.sort.direction,
    pageWindow(query),
  );
  return { rows: await taskDtos(db, rows), total };
}

export async function updateTask(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateComplianceTaskBodySchema>,
): Promise<ComplianceTaskDto> {
  const row = await repository.findTask(db, id);
  if (!row || (row.branchId && !isBranchVisible(context, row.branchId))) throw notFound("Task");
  if (row.status !== "open" && body.status === undefined) {
    throw stateError("The task is closed");
  }
  await db.transaction(async (tx) => {
    const closing = body.status && body.status !== "open" && row.status === "open";
    await repository.updateTask(tx, id, {
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.assigneeUserId !== undefined ? { assigneeUserId: body.assigneeUserId } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(closing ? { closedAt: new Date(), closedBy: context.actor.id } : {}),
      ...(body.status === "open" ? { closedAt: null, closedBy: null } : {}),
    });
    await audit.record(tx, context, {
      action: "compliance_task.updated",
      entityType: "compliance_task",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status, assigneeUserId: row.assigneeUserId },
      after: { ...body },
    });
  });
  const updated = await repository.findTask(db, id);
  const [dto] = updated ? await taskDtos(db, [updated]) : [];
  if (!dto) throw notFound("Task");
  return dto;
}

/** Daily: opens renewal tasks and announces licences and scales nearing or past expiry. */
export async function runRenewals(
  _context: RequestContext,
): Promise<{ opened: number; notified: number }> {
  const day = today();
  let opened = 0;
  let notified = 0;
  const subjects: {
    type: "licence" | "scale";
    id: string;
    title: string;
    branchId: string | null;
    expiresOn: string;
    lead: number;
  }[] = [
    ...(await repository.activeLicencesWithExpiry(db)).flatMap((row) =>
      row.expiresOn
        ? [
            {
              type: "licence" as const,
              id: row.id,
              title: `Renew ${row.title} (${row.number})`,
              branchId: row.branchId,
              expiresOn: row.expiresOn,
              lead: row.renewalLeadDays,
            },
          ]
        : [],
    ),
    ...(await repository.activeScales(db)).map((row) => ({
      type: "scale" as const,
      id: row.id,
      title: `Re-verify scale ${row.serialNo}`,
      branchId: row.branchId,
      expiresOn: row.expiresOn,
      lead: SCALE_LEAD_DAYS,
    })),
  ];
  for (const subject of subjects) {
    const state = expiryState(subject.expiresOn, day, subject.lead);
    if (state !== "expiring" && state !== "expired") continue;
    const created = await repository.openTask(db, {
      id: newId(),
      subjectType: subject.type,
      subjectId: subject.id,
      title: subject.title,
      branchId: subject.branchId,
      dueOn: subject.expiresOn,
    });
    if (created) opened += 1;
    for (const roleKey of ["owner", "accountant", "manager"]) {
      const sent = await notify(db, {
        audience: { roleKey },
        branchId: subject.branchId,
        type: `compliance.${state}`,
        title:
          state === "expired"
            ? `${subject.title}: expired on ${subject.expiresOn}`
            : `${subject.title}: expires on ${subject.expiresOn}`,
        link:
          subject.type === "licence"
            ? `/compliance/licences/${subject.id}`
            : `/compliance/scales/${subject.id}`,
        data: { subjectType: subject.type, subjectId: subject.id, expiresOn: subject.expiresOn },
        key: `${subject.id}:${subject.expiresOn}:${state}`,
      });
      if (sent) notified += 1;
    }
  }
  return { opened, notified };
}

// Inspections and fines (CMP-04) ----------------------------------------------------------------

async function inspectionDtos(
  database: DbOrTx,
  rows: readonly InspectionRow[],
): Promise<InspectionDto[]> {
  const [branches, users] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Inspection");
    return {
      id: row.id,
      branch,
      visitedOn: row.visitedOn,
      authority: row.authority,
      officerName: row.officerName,
      caseNo: row.caseNo,
      findings: row.findings,
      outcome: row.outcome,
      finePaisa: row.finePaisa,
      fine:
        row.finePaidOn && row.fineReference && row.fineCashAccountId && row.fineJournalEntryId
          ? {
              paidOn: row.finePaidOn,
              reference: row.fineReference,
              cashAccountId: row.fineCashAccountId,
              journalEntryId: row.fineJournalEntryId,
            }
          : null,
      correctiveActions: row.correctiveActions,
      followUpOn: row.followUpOn,
      followUpClosedOn: row.followUpClosedOn,
      followUpNote: row.followUpNote,
      fileIds: row.fileIds,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
    };
  });
}

async function visibleInspection(context: AuthedContext, id: string): Promise<InspectionRow> {
  const row = await repository.findInspection(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Inspection");
  return row;
}

export async function getInspection(context: AuthedContext, id: string): Promise<InspectionDto> {
  const [dto] = await inspectionDtos(db, [await visibleInspection(context, id)]);
  if (!dto) throw notFound("Inspection");
  return dto;
}

export async function listInspections(
  context: AuthedContext,
  query: z.output<typeof inspectionListQuerySchema>,
): Promise<{ rows: InspectionDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = scopeOf(context);
  const where = and(
    scope === "all" ? undefined : scope.length ? inArray(inspections.branchId, scope) : sql`false`,
    query.branchId ? eq(inspections.branchId, query.branchId) : undefined,
    query.authority ? eq(inspections.authority, query.authority) : undefined,
    query.outcome ? eq(inspections.outcome, query.outcome) : undefined,
    query.unpaid === "true"
      ? and(sql`${inspections.finePaisa} > 0`, isNull(inspections.finePaidOn))
      : undefined,
  );
  const { rows, total } = await repository.listInspections(
    db,
    where,
    query.sort.direction,
    pageWindow(query),
  );
  return { rows: await inspectionDtos(db, rows), total };
}

export async function recordInspection(
  context: AuthedContext,
  body: z.output<typeof createInspectionBodySchema>,
): Promise<{ inspection: InspectionDto; created: boolean }> {
  const existing = await repository.findInspection(db, body.id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.visitedOn !== body.visitedOn) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different inspection has this id");
    }
    return { inspection: await getInspection(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  if (body.visitedOn > today()) throw invalid("visitedOn", "A visit cannot be in the future");
  await db.transaction(async (tx) => {
    await repository.insertInspection(tx, {
      id: body.id,
      branchId: body.branchId,
      visitedOn: body.visitedOn,
      authority: body.authority,
      officerName: body.officerName,
      caseNo: body.caseNo,
      findings: body.findings,
      outcome: body.outcome,
      finePaisa: body.finePaisa,
      correctiveActions: body.correctiveActions,
      followUpOn: body.followUpOn,
      fileIds: body.fileIds,
      createdBy: context.actor.id,
    });
    await attachFiles(tx, body.fileIds, { type: OWNER.inspection, id: body.id });
    await audit.record(tx, context, {
      action: "inspection.recorded",
      entityType: "inspection",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  return { inspection: await getInspection(context, body.id), created: true };
}

/** Pays a fine from a cash or bank account of the site: Dr Fines and penalties / Cr the account. */
export async function payFine(
  context: AuthedContext,
  id: string,
  body: z.output<typeof payFineBodySchema>,
): Promise<InspectionDto> {
  const inspection = await visibleInspection(context, id);
  if (inspection.finePaymentId === body.id) return getInspection(context, id);
  if (body.paidOn > today()) throw invalid("paidOn", "A payment cannot be dated in the future");
  if (body.paidOn < inspection.visitedOn) throw invalid("paidOn", "Paid before the visit");
  await db.transaction(async (tx) => {
    const row = await repository.lockInspection(tx, id);
    if (!row) throw notFound("Inspection");
    if (row.finePaisa <= 0) throw stateError("This visit carried no fine");
    if (row.finePaidOn !== null) throw stateError("The fine is paid already");
    const account = await usableAccount(tx, body.cashAccountId, row.branchId, { allowTill: false });
    await payOut(tx, {
      account,
      branchId: row.branchId,
      amountPaisa: row.finePaisa,
      actorId: context.actor.id,
      refType: "inspection_fine",
      refId: body.id,
      reason: `Fine, ${row.authority.replace("_", " ")} ${row.caseNo ?? ""}`.trim(),
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "inspection_fine",
      sourceId: body.id,
      businessDate: body.paidOn,
      branchId: row.branchId,
      memo: `Fine paid (${body.reference})`,
      lines: [
        { account: "fines_penalties", debitPaisa: row.finePaisa },
        { account: { id: account.ledgerAccountId }, creditPaisa: row.finePaisa },
      ],
    });
    await repository.updateInspection(tx, id, {
      finePaymentId: body.id,
      finePaidOn: body.paidOn,
      fineReference: body.reference,
      fineCashAccountId: account.id,
      fineJournalEntryId: journalEntryId,
    });
    await audit.record(tx, context, {
      action: "inspection.fine_paid",
      entityType: "inspection",
      entityId: id,
      branchId: row.branchId,
      after: { ...body, amountPaisa: row.finePaisa },
    });
  });
  return getInspection(context, id);
}

export async function closeFollowUp(
  context: AuthedContext,
  id: string,
  note: string,
): Promise<InspectionDto> {
  const row = await visibleInspection(context, id);
  if (row.followUpOn === null) throw stateError("This visit has no follow-up");
  if (row.followUpClosedOn !== null) throw stateError("The follow-up is closed");
  await db.transaction(async (tx) => {
    await repository.updateInspection(tx, id, { followUpClosedOn: today(), followUpNote: note });
    await audit.record(tx, context, {
      action: "inspection.follow_up_closed",
      entityType: "inspection",
      entityId: id,
      branchId: row.branchId,
      after: { note },
    });
  });
  return getInspection(context, id);
}

// Filing calendar (CMP-05) ----------------------------------------------------------------------

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (;;) {
    const period = `${year}-${String(month).padStart(2, "0")}`;
    if (period > end) break;
    out.push(period);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return out;
}

function monthShift(period: string, by: number): string {
  const date = new Date(
    Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)) - 1 + by, 1),
  );
  return date.toISOString().slice(0, 7);
}

/** The deadlines falling between two days, each with its state. */
export async function calendar(
  context: AuthedContext,
  range: { from: string; to: string },
): Promise<FilingCalendarItemDto[]> {
  if (context.actor.branchIds !== "all") {
    throw new AppError("FORBIDDEN", "The filing calendar is business-wide: you need every branch");
  }
  if (range.to < range.from) throw invalid("to", "The end is before the start");
  const day = today();
  // Periods whose deadline can fall in the range: the month before the range to its last month.
  const periods = monthsBetween(`${monthShift(range.from.slice(0, 7), -4)}-01`, range.to);
  const first = periods[0] ?? range.from.slice(0, 7);
  const last = periods.at(-1) ?? range.to.slice(0, 7);
  const [vatDueDay, tdsDueDay, entities, filings, withheld, salaryTax, salaryDeposits] =
    await Promise.all([
      statutoryValue("vat.returnDueDay", range.to),
      statutoryValue("tds.returnDueDay", range.to),
      repository.activeEntities(db),
      repository.filingsBetween(db),
      repository.withholdingMonths(db, periodBounds(first).from, periodBounds(last).to),
      hrTaxRepository.taxByPeriod(db, first, last),
      hrTaxRepository.depositsBetween(db, first, last),
    ]);
  const defaultEntity = entities.find((row) => row.isDefault);
  const items: FilingCalendarItemDto[] = [];
  const push = (item: Omit<FilingCalendarItemDto, "status">) => {
    if (item.dueOn < range.from || item.dueOn > range.to) return;
    items.push({ ...item, status: filingStatus(item.dueOn, item.doneOn, day) });
  };
  for (const period of periods) {
    // VAT return per VAT-registered entity (the main entity's registration is the business's).
    for (const entity of entities) {
      if (!entity.isDefault && !entity.vatRegistered) continue;
      const filed = filings.find(
        (row) =>
          row.kind === "vat_return" &&
          row.period === period &&
          (row.legalEntityId ?? defaultEntity?.id) === entity.id,
      );
      push({
        kind: "vat_return",
        period,
        legalEntity: { id: entity.id, name: entity.name },
        dueOn: vatReturnDueDate(period, vatDueDay),
        doneOn: filed?.filedOn ?? null,
        reference: filed?.reference ?? null,
        outstandingPaisa: null,
      });
    }
    // VDS and TDS deposits: by the 15th of the next month.
    for (const type of ["vds", "tds"] as const) {
      const month = withheld.find((row) => row.type === type && row.period === period);
      if (!month || month.withheldPaisa === 0) continue;
      push({
        kind: type === "vds" ? "vds_deposit" : "tds_deposit",
        period,
        legalEntity: null,
        dueOn: withholdingDepositDue(periodBounds(period).to),
        doneOn: month.outstandingPaisa === 0 ? month.lastDeposit : null,
        reference: null,
        outstandingPaisa: month.outstandingPaisa,
      });
    }
    const tax = salaryTax.find((row) => row.period === period);
    if (tax && tax.withheldPaisa > 0) {
      const deposit = salaryDeposits.find((row) => row.period === period);
      push({
        kind: "salary_tax_deposit",
        period,
        legalEntity: null,
        dueOn: withholdingDepositDue(periodBounds(period).to),
        doneOn: deposit?.depositedOn ?? null,
        reference: deposit?.challanNo ?? null,
        outstandingPaisa: deposit ? 0 : tax.withheldPaisa,
      });
    }
    // Quarterly withholding return: after a fiscal quarter's last month (Sep, Dec, Mar, Jun).
    if (["09", "12", "03", "06"].includes(period.slice(5, 7))) {
      const quarter = fiscalQuarterOf(period);
      const filed = filings.find(
        (row) => row.kind === "tds_quarterly_return" && row.period === quarter,
      );
      push({
        kind: "tds_quarterly_return",
        period: quarter,
        legalEntity: null,
        dueOn: vatReturnDueDate(period, tdsDueDay),
        doneOn: filed?.filedOn ?? null,
        reference: filed?.reference ?? null,
        outstandingPaisa: null,
      });
    }
  }
  return items.sort(
    (a, b) =>
      a.dueOn.localeCompare(b.dueOn) ||
      FILING_KIND_LABELS[a.kind].localeCompare(FILING_KIND_LABELS[b.kind]),
  );
}

export async function recordFiling(
  context: AuthedContext,
  body: z.output<typeof recordFilingBodySchema>,
): Promise<{ id: string; created: boolean }> {
  if (context.actor.branchIds !== "all") {
    throw new AppError("FORBIDDEN", "Filings are business-wide: you need every branch");
  }
  if (await repository.findFiling(db, body.id)) return { id: body.id, created: false };
  if (body.filedOn > today()) throw invalid("filedOn", "A filing cannot be dated in the future");
  const entity =
    body.kind === "vat_return"
      ? (body.legalEntityId ?? (await entitiesRepository.defaultEntity(db))?.id ?? null)
      : null;
  try {
    await db.transaction(async (tx) => {
      await repository.insertFiling(tx, {
        id: body.id,
        kind: body.kind,
        period: body.period,
        legalEntityId: entity,
        filedOn: body.filedOn,
        reference: body.reference,
        note: body.note,
        createdBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "filing.recorded",
        entityType: "filing",
        entityId: body.id,
        branchId: null,
        after: { ...body, legalEntityId: entity },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "compliance_filings_uq")) {
      throw stateError(
        `That ${FILING_KIND_LABELS[body.kind]} for ${body.period} is recorded already`,
      );
    }
    throw error;
  }
  return { id: body.id, created: true };
}

// Dashboard (CMP-02) ----------------------------------------------------------------------------

export async function dashboard(context: AuthedContext): Promise<ComplianceDashboardDto> {
  const day = today();
  const scope = scopeOf(context);
  const entityIds = await visibleEntityIds(context);
  const [licenceRows, scaleRows, taskRows, inspectionRows] = await Promise.all([
    repository.listLicences(
      db,
      and(
        repository.licenceScope(scope, entityIds),
        eq(licences.isActive, true),
        isNotNull(licences.expiresOn),
      ),
      [asc(licences.expiresOn)],
      null,
    ),
    repository.listScales(
      db,
      and(
        scope === "all"
          ? undefined
          : scope.length
            ? inArray(weighingScales.branchId, scope)
            : sql`false`,
        eq(weighingScales.isActive, true),
      ),
      [asc(weighingScales.expiresOn)],
      null,
    ),
    repository.listTasks(
      db,
      and(repository.taskScope(scope), eq(complianceTasks.status, "open")),
      "asc",
      { limit: 10_000, offset: 0 },
    ),
    repository.listInspections(
      db,
      scope === "all"
        ? undefined
        : scope.length
          ? inArray(inspections.branchId, scope)
          : sql`false`,
      "desc",
      null,
    ),
  ]);
  const expiredLicences = licenceRows.rows.filter(
    (row) => row.expiresOn !== null && row.expiresOn < day,
  );
  const expiredScales = scaleRows.rows.filter((row) => row.expiresOn < day);
  const siteIds = [
    ...new Set([
      ...expiredLicences.flatMap((row) => (row.branchId ? [row.branchId] : [])),
      ...expiredScales.map((row) => row.branchId),
    ]),
  ];
  const branches = await branchRefs(db, siteIds);
  const expiredSites = siteIds.flatMap((branchId) => {
    const branch: BranchRefDto | undefined = branches.get(branchId);
    if (!branch) return [];
    return [
      {
        branch,
        licences: expiredLicences
          .filter((row) => row.branchId === branchId)
          .map((row) => ({ id: row.id, title: row.title, expiresOn: row.expiresOn ?? "" })),
        scales: expiredScales
          .filter((row) => row.branchId === branchId)
          .map((row) => ({ id: row.id, serialNo: row.serialNo, expiresOn: row.expiresOn })),
      },
    ];
  });
  const unpaid = inspectionRows.rows.filter((row) => row.finePaisa > 0 && row.finePaidOn === null);
  let overdueFilings = 0;
  if (scope === "all") {
    const year = (await calendar(context, { from: addBusinessDays(day, -365), to: day })).filter(
      (item) => item.status === "overdue",
    );
    overdueFilings = year.length;
  }
  return {
    expiredSites,
    counts: {
      licencesExpired: expiredLicences.length,
      licencesExpiring: licenceRows.rows.filter(
        (row) => expiryState(row.expiresOn, day, row.renewalLeadDays) === "expiring",
      ).length,
      scalesExpired: expiredScales.length,
      scalesExpiring: scaleRows.rows.filter(
        (row) => expiryState(row.expiresOn, day, SCALE_LEAD_DAYS) === "expiring",
      ).length,
      openTasks: taskRows.rows.length,
      overdueTasks: taskRows.rows.filter((row) => row.dueOn < day).length,
      unpaidFines: unpaid.length,
      unpaidFinesPaisa: addPaisa(paisa(0), ...unpaid.map((row) => paisa(row.finePaisa))),
      followUpsDue: inspectionRows.rows.filter(
        (row) => row.followUpOn !== null && row.followUpClosedOn === null && row.followUpOn <= day,
      ).length,
      overdueFilings,
    },
  };
}
