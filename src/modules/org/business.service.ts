import { CONFLICT_REASONS, type BusinessDto, type BusinessUpdateBody } from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, fileRef, requireFileFor } from "../files/files.service";
import * as businessRepository from "./business.repository";
import type { BusinessRow } from "./business.repository";

async function toDto(row: BusinessRow): Promise<BusinessDto> {
  return {
    id: row.id,
    name: row.name,
    legalName: row.legalName,
    logo: await fileRef(row.logoFileId),
    address: row.address,
    phone: row.phone,
    email: row.email,
    website: row.website,
    bin: row.bin,
    tin: row.tin,
    tradeLicenceNo: row.tradeLicenceNo,
    dbid: row.dbid,
    vatRegistered: row.vatRegistered,
    defaultVatRateBp: row.defaultVatRateBp,
    pricesIncludeVat: true,
    fiscalYearStartMonth: row.fiscalYearStartMonth,
    periodLockDate: row.periodLockDate,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function load(): Promise<BusinessRow> {
  const row = await businessRepository.findBusiness(db);
  if (!row) throw notFound("Business profile");
  return row;
}

/** Name and logo for the app shell (part of /auth/me, so every signed-in user has it). */
export async function summary(): Promise<{ name: string; logoUrl: string | null }> {
  const row = await businessRepository.findBusiness(db);
  if (!row) return { name: "SuperShop", logoUrl: null };
  const logo = await fileRef(row.logoFileId);
  return { name: row.name, logoUrl: logo?.url ?? null };
}

export async function get(): Promise<BusinessDto> {
  return toDto(await load());
}

/** Business profile and tax settings (ORG-01, ORG-05). Every change is audited with before/after. */
export async function update(
  context: AuthedContext,
  body: Omit<BusinessUpdateBody, "ifUnmodifiedSince"> & { ifUnmodifiedSince?: string | undefined },
): Promise<BusinessDto> {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can change the business profile");
  }
  const current = await load();
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed the business profile. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  if (changes.logoFileId) await requireFileFor(changes.logoFileId, "business_logo", "logoFileId");

  const keys = Object.keys(changes) as (keyof typeof changes)[];
  const before = Object.fromEntries(keys.map((key) => [key, current[key]]));
  const updated = await db.transaction(async (tx) => {
    const row = await businessRepository.updateBusiness(tx, current.id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    if (changes.logoFileId) await attachToOwner(tx, changes.logoFileId, "business", current.id);
    await audit.record(tx, context, {
      action: "business.updated",
      entityType: "business",
      entityId: current.id,
      before,
      after: Object.fromEntries(keys.map((key) => [key, row[key]])),
    });
    return row;
  });
  return toDto(updated);
}
