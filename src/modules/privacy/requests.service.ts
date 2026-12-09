/**
 * CUS-09 (task 8.E1, D-243): data subject requests. Staff take a request (or the customer asks
 * from their own account), check who is asking, then answer by the due date: a copy of the data
 * (the export), a correction made through the normal screens, erasure (CUS-10), or an objection
 * that withdraws marketing and profiling consent. Every step is audited.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  formatBDT,
  paisa,
  type DataRequestDto,
  type createDataRequestBodySchema,
  type dataRequestListQuerySchema,
  type ownDataRequestBodySchema,
  type verifyDataRequestBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { writeXlsx, type SheetSpec } from "../imports/tabular";
import { insertConsent } from "../messaging/consents.repository";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import { eraseWithin } from "./erasure.service";
import * as repository from "./requests.repository";
import type { DataRequestRow } from "./requests.repository";

type CreateBody = z.output<typeof createDataRequestBodySchema>;
type OwnBody = z.output<typeof ownDataRequestBodySchema>;
type VerifyBody = z.output<typeof verifyDataRequestBodySchema>;
type ListQuery = z.output<typeof dataRequestListQuerySchema>;

const MS_PER_DAY = 86_400_000;
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function privacyError(message: string): never {
  throw ruleError(BUSINESS_RULES.PRIVACY, message);
}

async function toDtos(rows: readonly DataRequestRow[], now: Date): Promise<DataRequestDto[]> {
  const [users, heads] = await Promise.all([
    userRefs(
      db,
      rows.flatMap((row) => [row.receivedBy, row.verifiedBy, row.closedBy]),
    ),
    repository.customerHeads(
      db,
      rows.map((row) => row.customerId),
    ),
  ]);
  return rows.map((row) => {
    const head = heads.get(row.customerId);
    if (!head) throw new Error("data request without its customer");
    const open = row.status === "received" || row.status === "verified";
    return {
      id: row.id,
      number: row.number,
      customer: { id: head.id, code: head.code, name: head.name },
      type: row.type,
      channel: row.channel,
      details: row.details,
      status: row.status,
      receivedAt: row.receivedAt.toISOString(),
      dueAt: row.dueAt.toISOString(),
      overdue: open && row.dueAt <= now,
      receivedBy: users(row.receivedBy),
      verifiedBy: users(row.verifiedBy),
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      verifyMethod: row.verifyMethod,
      verifyNote: row.verifyNote,
      closedBy: users(row.closedBy),
      closedAt: row.closedAt?.toISOString() ?? null,
      response: row.response,
      rejectedReason: row.rejectedReason,
    };
  });
}

async function toDto(row: DataRequestRow): Promise<DataRequestDto> {
  const [dto] = await toDtos([row], new Date());
  if (!dto) throw new Error("data request could not be read back");
  return dto;
}

export async function getRequest(id: string): Promise<DataRequestDto> {
  const row = await repository.findRequest(db, id);
  if (!row) throw notFound("Data request");
  return toDto(row);
}

export async function listRequests(
  query: ListQuery,
): Promise<{ rows: DataRequestDto[]; total: number }> {
  const { rows, total } = await repository.listRequests(
    db,
    { status: query.status, type: query.type, customerId: query.customerId },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await toDtos(rows, new Date()), total };
}

interface Intake {
  readonly id: string;
  readonly customerId: string;
  readonly type: CreateBody["type"];
  readonly channel: CreateBody["channel"];
  readonly details: string;
  readonly branchId: string | null;
  /** Set when the customer asked from their own signed-in account. */
  readonly selfService: boolean;
}

async function take(
  context: RequestContext,
  intake: Intake,
): Promise<{ request: DataRequestDto; created: boolean }> {
  const existing = await repository.findRequest(db, intake.id);
  if (existing) {
    if (existing.customerId !== intake.customerId || existing.type !== intake.type) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different request has this id");
    }
    return { request: await toDto(existing), created: false };
  }
  const head = (await repository.customerHeads(db, [intake.customerId])).get(intake.customerId);
  if (!head) throw notFound("Customer");
  const branchId = intake.branchId ?? (await repository.numberingBranchOf(db, intake.customerId));
  if (!branchId) privacyError("Choose the branch you are working in to take this request");
  const days = await getSetting("security.privacyRequestDays");
  const now = new Date();
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "data_request",
      businessDate: businessDateOf(now),
    });
    await repository.insertRequest(tx, {
      id: intake.id,
      number,
      branchId,
      customerId: intake.customerId,
      type: intake.type,
      channel: intake.channel,
      details: intake.details,
      receivedAt: now,
      dueAt: new Date(now.getTime() + days * MS_PER_DAY),
      receivedBy: intake.selfService ? null : (context.actor?.id ?? null),
      ...(intake.selfService
        ? {
            status: "verified" as const,
            verifiedAt: now,
            verifyMethod: "signed_in_account" as const,
          }
        : {}),
    });
    await audit.record(tx, context, {
      action: "data_request.received",
      entityType: "data_request",
      entityId: intake.id,
      branchId,
      after: { number, customerId: intake.customerId, type: intake.type, channel: intake.channel },
    });
  });
  return { request: await getRequest(intake.id), created: true };
}

/** Staff take a request at the counter, by phone, email or letter (`privacy.manage`). */
export async function createRequest(
  context: AuthedContext,
  body: CreateBody,
): Promise<{ request: DataRequestDto; created: boolean }> {
  return take(context, { ...body, branchId: context.branchId, selfService: false });
}

/** The signed-in customer asks from the app or online account; their sign-in checks identity. */
export async function createOwnRequest(
  context: AuthedContext,
  customerId: string,
  body: OwnBody,
): Promise<{ request: DataRequestDto; created: boolean }> {
  return take(context, { ...body, customerId, branchId: null, selfService: true });
}

export async function ownRequests(customerId: string): Promise<DataRequestDto[]> {
  return toDtos(await repository.requestsOfCustomer(db, customerId), new Date());
}

/** Runs one step on an open request under a row lock. */
async function step(
  context: AuthedContext,
  id: string,
  run: (tx: Tx, row: DataRequestRow) => Promise<void>,
): Promise<DataRequestDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockRequest(tx, id);
    if (!row) throw notFound("Data request");
    if (row.status === "fulfilled" || row.status === "rejected") {
      privacyError("This request is closed");
    }
    await run(tx, row);
  });
  return getRequest(id);
}

export async function verifyRequest(
  context: AuthedContext,
  id: string,
  body: VerifyBody,
): Promise<DataRequestDto> {
  return step(context, id, async (tx, row) => {
    if (row.verifiedAt) privacyError("The identity was checked already");
    await repository.updateRequest(tx, id, {
      status: "verified",
      verifiedBy: context.actor.id,
      verifiedAt: new Date(),
      verifyMethod: body.method,
      verifyNote: body.note,
    });
    await audit.record(tx, context, {
      action: "data_request.verified",
      entityType: "data_request",
      entityId: id,
      branchId: row.branchId,
      after: { method: body.method },
    });
  });
}

async function withdrawMarketing(tx: Tx, context: AuthedContext, row: DataRequestRow) {
  const withdraw = (purpose: "marketing" | "profiling") =>
    insertConsent(tx, {
      id: newId(),
      customerId: row.customerId,
      purpose,
      channel: null,
      action: "withdraw",
      source: "staff",
      note: `Objection ${row.number}`,
      recordedBy: context.actor.id,
    });
  // One after the other: both rows go through the transaction's one connection.
  await withdraw("marketing");
  await withdraw("profiling");
}

/** Answers a checked request: erasure and objection take effect here, in the same transaction. */
export async function fulfilRequest(
  context: AuthedContext,
  id: string,
  response: string,
): Promise<DataRequestDto> {
  return step(context, id, async (tx, row) => {
    if (!row.verifiedAt) privacyError("Check who is asking before answering the request");
    const now = new Date();
    if (row.type === "erasure") {
      await eraseWithin(tx, context, row.customerId, {
        reason: `Erasure request ${row.number}`,
        requestId: row.id,
        at: now,
      });
    }
    if (row.type === "objection") await withdrawMarketing(tx, context, row);
    await repository.updateRequest(tx, id, {
      status: "fulfilled",
      closedBy: context.actor.id,
      closedAt: now,
      response,
    });
    await audit.record(tx, context, {
      action: "data_request.fulfilled",
      entityType: "data_request",
      entityId: id,
      branchId: row.branchId,
      after: { type: row.type, response },
    });
  });
}

export async function rejectRequest(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<DataRequestDto> {
  return step(context, id, async (tx, row) => {
    await repository.updateRequest(tx, id, {
      status: "rejected",
      closedBy: context.actor.id,
      closedAt: new Date(),
      rejectedReason: reason,
    });
    await audit.record(tx, context, {
      action: "data_request.rejected",
      entityType: "data_request",
      entityId: id,
      branchId: row.branchId,
      reason,
    });
  });
}

/**
 * The copy of the customer's data for an access request: personal data by the data map,
 * consents, purchases, and who receives the data. Only once the identity is checked.
 */
export async function exportRequest(
  context: RequestContext,
  id: string,
  customerId?: string,
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  const row = await repository.findRequest(db, id);
  if (!row || (customerId !== undefined && row.customerId !== customerId)) {
    throw notFound("Data request");
  }
  if (row.type !== "access") privacyError("Only a request for a copy has an export");
  if (!row.verifiedAt) privacyError("Check who is asking before giving out a copy");
  const [values, consents, purchases, recipients] = await Promise.all([
    repository.personalValues(db, row.customerId),
    repository.consentsOf(db, row.customerId),
    repository.purchasesOf(db, row.customerId),
    repository.customerRecipients(db),
  ]);
  const sheets: SheetSpec[] = [
    {
      name: "About",
      header: ["Item", "Value"],
      rows: [
        ["Request", row.number],
        ["Made", new Date().toISOString()],
        ["What this is", "Every record of your personal data the shop holds, and who receives it"],
      ],
    },
    {
      name: "Personal data",
      header: ["Where", "Item", "Value"],
      rows: values.map((value) => [value.table, value.label, value.value]),
    },
    {
      name: "Consents",
      header: ["Purpose", "Channel", "Given or withdrawn", "How", "When"],
      rows: consents.map((c) => [c.purpose, c.channel, c.action, c.source, c.at]),
    },
    {
      name: "Purchases",
      header: ["Invoice", "Date", "Branch", "Total"],
      rows: purchases.map((p) => [
        p.invoiceNo,
        p.businessDate,
        p.branch,
        formatBDT(paisa(p.totalPaisa)),
      ]),
    },
    {
      name: "Recipients",
      header: ["Activity", "Who receives the data", "Sent abroad"],
      rows: recipients.map((r) => [r.activity, r.recipients, r.abroad]),
    },
  ];
  const bytes = await writeXlsx(sheets);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "data_request.exported",
      entityType: "data_request",
      entityId: id,
      branchId: row.branchId,
      after: { rows: values.length, purchases: purchases.length },
    }),
  );
  return { fileName: `${row.number}.xlsx`, contentType: XLSX, bytes };
}
