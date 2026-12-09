/**
 * CUS-14 (task 8.E1, D-243): the register of processing activities and the personal-data breach
 * workflow. The register keeps every version (append-only); a breach moves open → assessed →
 * contained → closed, and cannot close while a notice its risk needs is missing.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  PROCESSING_REGISTER_KEEP_YEARS,
  breachNoticesFor,
  businessDateOf,
  type BreachEventKind,
  type BreachIncidentDto,
  type BreachRisk,
  type DataSubjectKind,
  type LawfulBasis,
  type PersonalDataClass,
  type ProcessingActivityDto,
  type ProcessingActivityVersionDto,
  type assessBreachBodySchema,
  type breachListQuerySchema,
  type closeBreachBodySchema,
  type createProcessingActivityBodySchema,
  type notifyAuthorityBodySchema,
  type notifySubjectsBodySchema,
  type processingActivityListQuerySchema,
  type reportBreachBodySchema,
  type reviseProcessingActivityBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import * as repository from "./governance.repository";
import type { ActivityRow, BreachRow } from "./governance.repository";

type CreateActivity = z.output<typeof createProcessingActivityBodySchema>;
type ReviseActivity = z.output<typeof reviseProcessingActivityBodySchema>;
type ActivityQuery = z.output<typeof processingActivityListQuerySchema>;
type ReportBreach = z.output<typeof reportBreachBodySchema>;
type AssessBreach = z.output<typeof assessBreachBodySchema>;
type NotifyAuthority = z.output<typeof notifyAuthorityBodySchema>;
type NotifySubjects = z.output<typeof notifySubjectsBodySchema>;
type CloseBreach = z.output<typeof closeBreachBodySchema>;
type BreachQuery = z.output<typeof breachListQuerySchema>;

const MS_PER_HOUR = 3_600_000;
/** Owners hear about a breach whose authority notice falls due within this many hours. */
const DEADLINE_WARNING_HOURS = 12;
const PRIVACY_ROLE = "owner";

function privacyError(message: string): never {
  throw ruleError(BUSINESS_RULES.PRIVACY, message);
}

/* ---------- Processing register ---------- */

async function activityDtos(rows: readonly ActivityRow[]): Promise<ProcessingActivityDto[]> {
  const users = await userRefs(
    db,
    rows.flatMap((row) => [row.ownerId, row.recordedBy]),
  );
  return rows.map((row) => {
    const owner = users(row.ownerId);
    const recordedBy = users(row.recordedBy);
    if (!owner || !recordedBy) throw new Error("processing activity without its people");
    const keepUntil = new Date(row.recordedAt);
    keepUntil.setUTCFullYear(keepUntil.getUTCFullYear() + PROCESSING_REGISTER_KEEP_YEARS);
    const version: ProcessingActivityVersionDto = {
      activityId: row.activityId,
      version: row.version,
      name: row.name,
      purpose: row.purpose,
      lawfulBasis: row.lawfulBasis,
      subjects: row.subjects as DataSubjectKind[],
      dataClasses: row.dataClasses as PersonalDataClass[],
      recipients: row.recipients,
      transfersAbroad: row.transfersAbroad,
      retention: row.retention,
      securityMeasures: row.securityMeasures,
      owner,
      changeNote: row.changeNote,
      retiredReason: row.retiredReason,
      recordedBy,
      recordedAt: row.recordedAt.toISOString(),
    };
    return {
      ...version,
      status: row.retiredReason === null ? "current" : "retired",
      keepUntil: row.retiredReason === null ? null : keepUntil.toISOString(),
    };
  });
}

export async function listActivities(
  query: ActivityQuery,
): Promise<{ rows: ProcessingActivityDto[]; total: number }> {
  const { rows, total } = await repository.listActivities(
    db,
    { status: query.status, subject: query.subject, dataClass: query.dataClass },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await activityDtos(rows), total };
}

export async function getActivity(
  activityId: string,
): Promise<{ activity: ProcessingActivityDto; versions: ProcessingActivityDto[] }> {
  const versions = await repository.versionsOf(db, activityId);
  const [latest] = versions;
  if (!latest) throw notFound("Processing activity");
  const dtos = await activityDtos(versions);
  const [activity] = dtos;
  if (!activity) throw notFound("Processing activity");
  return { activity, versions: dtos };
}

function versionValues(body: CreateActivity | ReviseActivity, lawfulBasis: LawfulBasis) {
  return {
    name: body.name,
    purpose: body.purpose,
    lawfulBasis,
    subjects: [...body.subjects],
    dataClasses: [...body.dataClasses],
    recipients: [...body.recipients],
    transfersAbroad: body.transfersAbroad,
    retention: body.retention,
    securityMeasures: body.securityMeasures,
    ownerId: body.ownerId,
  };
}

/** Adds an activity (version 1); idempotent on `id`. */
export async function recordActivity(
  context: AuthedContext,
  body: CreateActivity,
): Promise<{ activity: ProcessingActivityDto; created: boolean }> {
  const created = await db.transaction(async (tx) => {
    await repository.lockActivity(tx, body.id);
    if (await repository.latestVersion(tx, body.id)) return false;
    await repository.insertVersion(tx, {
      id: newId(),
      activityId: body.id,
      version: 1,
      ...versionValues(body, body.lawfulBasis),
      recordedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "processing_activity.recorded",
      entityType: "processing_activity",
      entityId: body.id,
      branchId: null,
      after: { ...body },
    });
    return true;
  });
  return { activity: (await getActivity(body.id)).activity, created };
}

async function nextVersion(tx: Tx, activityId: string, seen: number): Promise<ActivityRow> {
  await repository.lockActivity(tx, activityId);
  const latest = await repository.latestVersion(tx, activityId);
  if (!latest) throw notFound("Processing activity");
  if (latest.version !== seen) {
    throw conflictError(CONFLICT_REASONS.STALE, "Someone changed this activity; reload it");
  }
  if (latest.retiredReason !== null) privacyError("This activity was retired");
  return latest;
}

export async function reviseActivity(
  context: AuthedContext,
  activityId: string,
  body: ReviseActivity,
): Promise<ProcessingActivityDto> {
  await db.transaction(async (tx) => {
    const latest = await nextVersion(tx, activityId, body.version);
    await repository.insertVersion(tx, {
      id: newId(),
      activityId,
      version: latest.version + 1,
      ...versionValues(body, body.lawfulBasis),
      changeNote: body.changeNote,
      recordedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "processing_activity.revised",
      entityType: "processing_activity",
      entityId: activityId,
      branchId: null,
      after: { ...body, version: latest.version + 1 },
    });
  });
  return (await getActivity(activityId)).activity;
}

export async function retireActivity(
  context: AuthedContext,
  activityId: string,
  body: { version: number; reason: string },
): Promise<ProcessingActivityDto> {
  await db.transaction(async (tx) => {
    const latest = await nextVersion(tx, activityId, body.version);
    await repository.insertVersion(tx, {
      ...latest,
      id: newId(),
      version: latest.version + 1,
      changeNote: null,
      retiredReason: body.reason,
      recordedBy: context.actor.id,
      recordedAt: undefined,
    });
    await audit.record(tx, context, {
      action: "processing_activity.retired",
      entityType: "processing_activity",
      entityId: activityId,
      branchId: null,
      reason: body.reason,
    });
  });
  return (await getActivity(activityId)).activity;
}

/* ---------- Breaches ---------- */

function scopeOf(context: AuthedContext): readonly string[] | null {
  const scope = context.actor.branchIds;
  return scope === "all" ? null : [...scope];
}

function assertBreachVisible(context: AuthedContext, row: BreachRow): void {
  const scope = scopeOf(context);
  if (scope !== null && row.branchId !== null && !scope.includes(row.branchId)) {
    throw notFound("Breach");
  }
}

async function breachDtos(rows: readonly BreachRow[], now: Date): Promise<BreachIncidentDto[]> {
  const events = await repository.eventsOf(
    db,
    rows.map((row) => row.id),
  );
  const [users, branches] = await Promise.all([
    userRefs(db, [...rows.map((row) => row.reportedBy), ...events.map((event) => event.by)]),
    branchRefs(
      db,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
  ]);
  return rows.map((row) => {
    const reportedBy = users(row.reportedBy);
    if (!reportedBy) throw new Error("breach without its reporter");
    const notices = breachNoticesFor(row.risk);
    const owesAuthority = (row.risk === null || notices.authority) && !row.authorityNotifiedAt;
    return {
      id: row.id,
      number: row.number,
      title: row.title,
      description: row.description,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      status: row.status,
      risk: row.risk,
      dataClasses: row.dataClasses as PersonalDataClass[],
      subjectsAffected: row.subjectsAffected,
      detectedAt: row.detectedAt.toISOString(),
      reportedBy,
      authorityDueAt: row.authorityDueAt.toISOString(),
      authorityNoticeRequired: notices.authority,
      subjectsNoticeRequired: notices.subjects,
      authorityNotifiedAt: row.authorityNotifiedAt?.toISOString() ?? null,
      authorityReference: row.authorityReference,
      subjectsNotifiedAt: row.subjectsNotifiedAt?.toISOString() ?? null,
      subjectsNoticeMethod: row.subjectsNoticeMethod,
      subjectsNotified: row.subjectsNotified,
      overdue: row.status !== "closed" && owesAuthority && row.authorityDueAt <= now,
      closedAt: row.closedAt?.toISOString() ?? null,
      lessons: row.lessons,
      events: events
        .filter((event) => event.incidentId === row.id)
        .flatMap((event) => {
          const by = users(event.by);
          return by
            ? [
                {
                  kind: event.kind as BreachEventKind,
                  note: event.note,
                  by,
                  at: event.at.toISOString(),
                },
              ]
            : [];
        }),
    };
  });
}

async function breachDto(row: BreachRow): Promise<BreachIncidentDto> {
  const [dto] = await breachDtos([row], new Date());
  if (!dto) throw new Error("breach could not be read back");
  return dto;
}

export async function getBreach(context: AuthedContext, id: string): Promise<BreachIncidentDto> {
  const row = await repository.findBreach(db, id);
  if (!row) throw notFound("Breach");
  assertBreachVisible(context, row);
  return breachDto(row);
}

export async function listBreaches(
  context: AuthedContext,
  query: BreachQuery,
): Promise<{ rows: BreachIncidentDto[]; total: number }> {
  const { rows, total } = await repository.listBreaches(
    db,
    { status: query.status, risk: query.risk, branchIds: scopeOf(context) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await breachDtos(rows, new Date()), total };
}

async function addEvent(
  tx: Tx,
  context: AuthedContext,
  incidentId: string,
  kind: BreachEventKind,
  note: string | null,
): Promise<void> {
  await repository.insertEvent(tx, { id: newId(), incidentId, kind, note, by: context.actor.id });
}

/** Anyone with `breach.report` reports a suspected breach; owners are told at once. */
export async function reportBreach(
  context: AuthedContext,
  body: ReportBreach,
): Promise<{ breach: BreachIncidentDto; created: boolean }> {
  const existing = await repository.findBreach(db, body.id);
  if (existing) {
    if (existing.reportedBy !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different breach has this id");
    }
    return { breach: await breachDto(existing), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  const numberBranch = body.branchId ?? context.branchId;
  if (!numberBranch) privacyError("Choose the branch you are working in to report a breach");
  const detectedAt = new Date(body.detectedAt);
  if (detectedAt.getTime() > Date.now()) privacyError("A breach cannot be found in the future");
  const hours = await getSetting("security.breachAuthorityHours");
  const authorityDueAt = new Date(detectedAt.getTime() + hours * MS_PER_HOUR);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId: numberBranch,
      docType: "breach_incident",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertBreach(tx, {
      id: body.id,
      number,
      branchId: body.branchId,
      title: body.title,
      description: body.description,
      dataClasses: [...body.dataClasses],
      detectedAt,
      reportedBy: context.actor.id,
      authorityDueAt,
    });
    await addEvent(tx, context, body.id, "reported", body.description);
    await notify(tx, {
      audience: { roleKey: PRIVACY_ROLE },
      branchId: null,
      type: "privacy.breach_reported",
      title: `Personal-data breach reported: ${number}`,
      body: `${body.title}. The authority must be told by ${authorityDueAt.toISOString()} if the risk is medium or high.`,
      link: `/privacy/breaches/${body.id}`,
      data: { breachId: body.id },
    });
    await audit.record(tx, context, {
      action: "breach.reported",
      entityType: "breach_incident",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body, number, authorityDueAt: authorityDueAt.toISOString() },
    });
  });
  return { breach: await getBreach(context, body.id), created: true };
}

/** Runs one step on a breach under a row lock, with its event and audit row. */
async function step(
  context: AuthedContext,
  id: string,
  run: (
    tx: Tx,
    row: BreachRow,
  ) => Promise<{ kind: BreachEventKind; note: string | null; after: object }>,
): Promise<BreachIncidentDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockBreach(tx, id);
    if (!row) throw notFound("Breach");
    assertBreachVisible(context, row);
    if (row.status === "closed") privacyError("This breach is closed");
    const { kind, note, after } = await run(tx, row);
    await addEvent(tx, context, id, kind, note);
    await audit.record(tx, context, {
      action: `breach.${kind === "note" ? "noted" : kind}`,
      entityType: "breach_incident",
      entityId: id,
      branchId: row.branchId,
      after: { ...after },
    });
  });
  return getBreach(context, id);
}

export async function assessBreach(
  context: AuthedContext,
  id: string,
  body: AssessBreach,
): Promise<BreachIncidentDto> {
  return step(context, id, async (tx, row) => {
    await repository.updateBreach(tx, id, {
      risk: body.risk,
      dataClasses: [...body.dataClasses],
      subjectsAffected: body.subjectsAffected,
      status: row.status === "open" ? "assessed" : row.status,
    });
    return { kind: "assessed", note: body.note, after: body };
  });
}

function needsRisk(row: BreachRow): BreachRisk {
  if (row.risk === null) privacyError("Assess the breach first");
  return row.risk;
}

export async function notifyAuthority(
  context: AuthedContext,
  id: string,
  body: NotifyAuthority,
): Promise<BreachIncidentDto> {
  return step(context, id, async (tx, row) => {
    needsRisk(row);
    if (row.authorityNotifiedAt) privacyError("The authority notice is recorded already");
    const at = new Date(body.notifiedAt);
    if (at < row.detectedAt || at.getTime() > Date.now()) {
      privacyError("The notice time must be between the breach being found and now");
    }
    await repository.updateBreach(tx, id, {
      authorityNotifiedAt: at,
      authorityReference: body.reference,
    });
    return { kind: "authority_notified", note: body.note, after: body };
  });
}

export async function notifySubjects(
  context: AuthedContext,
  id: string,
  body: NotifySubjects,
): Promise<BreachIncidentDto> {
  return step(context, id, async (tx, row) => {
    needsRisk(row);
    if (row.subjectsNotifiedAt)
      privacyError("The notice to the people affected is recorded already");
    const at = new Date(body.notifiedAt);
    if (at < row.detectedAt || at.getTime() > Date.now()) {
      privacyError("The notice time must be between the breach being found and now");
    }
    await repository.updateBreach(tx, id, {
      subjectsNotifiedAt: at,
      subjectsNoticeMethod: body.method,
      subjectsNotified: body.subjectsNotified,
    });
    return { kind: "subjects_notified", note: body.note, after: body };
  });
}

export async function containBreach(
  context: AuthedContext,
  id: string,
  note: string,
): Promise<BreachIncidentDto> {
  return step(context, id, async (tx, row) => {
    needsRisk(row);
    if (row.status === "contained") privacyError("This breach is contained already");
    await repository.updateBreach(tx, id, { status: "contained" });
    return { kind: "contained", note, after: { note } };
  });
}

export async function noteBreach(
  context: AuthedContext,
  id: string,
  note: string,
): Promise<BreachIncidentDto> {
  return step(context, id, async () => ({ kind: "note", note, after: { note } }));
}

/** Closes a contained breach once every notice its risk needs is recorded. */
export async function closeBreach(
  context: AuthedContext,
  id: string,
  body: CloseBreach,
): Promise<BreachIncidentDto> {
  return step(context, id, async (tx, row) => {
    const notices = breachNoticesFor(needsRisk(row));
    if (row.status !== "contained") privacyError("Record the breach as contained first");
    if (notices.authority && !row.authorityNotifiedAt) {
      privacyError("This risk needs the authority told before the breach closes");
    }
    if (notices.subjects && !row.subjectsNotifiedAt) {
      privacyError("This risk needs the people affected told before the breach closes");
    }
    await repository.updateBreach(tx, id, {
      status: "closed",
      closedAt: new Date(),
      lessons: body.lessons,
    });
    return { kind: "closed", note: body.lessons, after: body };
  });
}

/** Job `breach-deadlines`: owners hear about authority notices due within 12 hours or late. */
export async function warnBreachDeadlines(now = new Date()): Promise<{ warned: number }> {
  const due = await repository.breachesDueBefore(
    db,
    new Date(now.getTime() + DEADLINE_WARNING_HOURS * MS_PER_HOUR),
  );
  const sent = await Promise.all(
    due.map((row) =>
      notify(db, {
        audience: { roleKey: PRIVACY_ROLE },
        branchId: null,
        type: "privacy.breach_deadline",
        title: `${row.authorityDueAt <= now ? "Late" : "Due soon"}: tell the authority about ${row.number}`,
        body: `The notice for "${row.title}" is due by ${row.authorityDueAt.toISOString()}.`,
        link: `/privacy/breaches/${row.id}`,
        data: { breachId: row.id },
        key: `${row.id}:${row.authorityDueAt <= now ? "late" : "soon"}`,
      }),
    ),
  );
  return { warned: sent.filter(Boolean).length };
}
