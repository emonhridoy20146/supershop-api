/**
 * NTF-06 (D-212): the do-not-call list. Numbers on it get no promotional SMS or WhatsApp
 * message from any part of the system. Staff add one number, or import a list (the national
 * registry); taking a number off keeps the entry with who and why. Every change is audited.
 */
import {
  CONFLICT_REASONS,
  isBdMobile,
  maskPhone,
  normalizeBdPhone,
  type addDoNotCallBodySchema,
  type DoNotCallEntryDto,
  type DoNotCallImportResultDto,
  type doNotCallListQuerySchema,
  type importDoNotCallBodySchema,
} from "@supershop/shared";
import { inArray } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { users } from "../../db/schema";
import { conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as repository from "./do-not-call.repository";
import type { DoNotCallRow } from "./do-not-call.repository";

type UserRefs = ReadonlyMap<string, { id: string; name: string }>;

async function userRefs(database: DbOrTx, rows: readonly DoNotCallRow[]): Promise<UserRefs> {
  const ids = [
    ...new Set(rows.flatMap((row) => [row.addedBy, row.removedBy]).filter((id) => id !== null)),
  ];
  if (ids.length === 0) return new Map();
  const found = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, ids));
  return new Map(found.map((user) => [user.id, user]));
}

function toDto(row: DoNotCallRow, refs: UserRefs, showPhone: boolean): DoNotCallEntryDto {
  return {
    id: row.id,
    phone: showPhone ? row.phone : maskPhone(row.phone),
    source: row.source,
    reason: row.reason,
    addedAt: row.addedAt.toISOString(),
    addedBy: row.addedBy ? (refs.get(row.addedBy) ?? null) : null,
    removedAt: row.removedAt?.toISOString() ?? null,
    removedBy: row.removedBy ? (refs.get(row.removedBy) ?? null) : null,
    removeReason: row.removeReason,
  };
}

const managesList = (context: AuthedContext) => context.actor.permissions.has("sms.dnc.manage");

async function entryDto(context: AuthedContext, row: DoNotCallRow): Promise<DoNotCallEntryDto> {
  return toDto(row, await userRefs(db, [row]), managesList(context));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof doNotCallListQuerySchema>,
): Promise<{ rows: DoNotCallEntryDto[]; total: number }> {
  // Digits only, so "017-1234" finds 0171234…: https://regex101.com/?regex=%5CD&testString=017-1234
  const digits = query.q?.replace(/\D/g, "") ?? "";
  const { rows, total } = await repository.listEntries(db, {
    status: query.status,
    source: query.source,
    phone: digits.length > 0 ? digits : null,
    sort: query.sort,
    ...pageWindow(query),
  });
  const refs = await userRefs(db, rows);
  return { rows: rows.map((row) => toDto(row, refs, managesList(context))), total };
}

/** Puts one number on the list. Idempotent on `id`; a number already listed is a conflict. */
export async function add(
  context: AuthedContext,
  body: z.output<typeof addDoNotCallBodySchema>,
): Promise<{ entry: DoNotCallEntryDto; created: boolean }> {
  const phone = normalizeBdPhone(body.phone) ?? body.phone;
  const existing = await repository.findEntry(db, body.id);
  if (existing) {
    if (existing.phone !== phone) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another number");
    }
    return { entry: await entryDto(context, existing), created: false };
  }
  const listed = await repository.activeEntry(db, phone);
  if (listed) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This number is already on the list", {
      id: listed.id,
    });
  }
  await db.transaction(async (tx) => {
    const added = await repository.insertEntry(tx, {
      id: body.id,
      phone,
      source: body.source,
      reason: body.reason,
      addedBy: context.actor.id,
    });
    if (!added) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This number is already on the list");
    }
    await audit.record(tx, context, {
      action: "do_not_call.added",
      entityType: "do_not_call",
      entityId: body.id,
      branchId: null,
      after: { phone: maskPhone(phone), source: body.source, reason: body.reason },
    });
  });
  const row = await repository.findEntry(db, body.id);
  if (!row) throw notFound("Do-not-call entry");
  return { entry: await entryDto(context, row), created: true };
}

/** Adds every valid number not listed yet; reports the rest. One audit row for the import. */
export async function importList(
  context: AuthedContext,
  body: z.output<typeof importDoNotCallBodySchema>,
): Promise<DoNotCallImportResultDto> {
  const read = body.phones.map((value, index) => ({
    line: index + 1,
    value,
    phone: normalizeBdPhone(value),
  }));
  const invalid = read
    .filter((entry) => !entry.phone || !isBdMobile(entry.phone))
    .map(({ line, value }) => ({ line, value }));
  const valid = [
    ...new Set(
      read.flatMap((entry) => (entry.phone && isBdMobile(entry.phone) ? [entry.phone] : [])),
    ),
  ];
  const added = await db.transaction(async (tx) => {
    const count = await valid.reduce<Promise<number>>(async (previous, phone) => {
      const sum = await previous;
      const inserted = await repository.insertEntry(tx, {
        id: newId(),
        phone,
        source: body.source,
        reason: body.reason,
        addedBy: context.actor.id,
      });
      return sum + (inserted ? 1 : 0);
    }, Promise.resolve(0));
    await audit.record(tx, context, {
      action: "do_not_call.imported",
      entityType: "do_not_call",
      entityId: null,
      branchId: null,
      after: { source: body.source, added: count, numbers: valid.length, invalid: invalid.length },
    });
    return count;
  });
  return { added, alreadyListed: valid.length - added, invalid };
}

/** Takes a number off the list; the entry stays, with who removed it and why. */
export async function remove(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<DoNotCallEntryDto> {
  const row = await db.transaction(async (tx) => {
    const current = await repository.findEntry(tx, id);
    if (!current) throw notFound("Do-not-call entry");
    if (current.removedAt) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This number is already off the list");
    }
    const removed = await repository.removeEntry(tx, id, {
      removedBy: context.actor.id,
      removeReason: reason,
      removedAt: new Date(),
    });
    if (!removed) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This number is already off the list");
    }
    await audit.record(tx, context, {
      action: "do_not_call.removed",
      entityType: "do_not_call",
      entityId: id,
      branchId: null,
      before: { phone: maskPhone(current.phone), source: current.source },
      reason,
    });
    return removed;
  });
  return entryDto(context, row);
}
