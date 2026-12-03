/**
 * Legal entities (ORG-13, D-146): the companies of one owner. Each has its own BIN, TIN and VAT
 * registration; every branch belongs to one. The main (default) entity is created with the
 * database and carries the business profile's identity, so only its label is edited here.
 * Managing entities needs access to every branch.
 */
import {
  CONFLICT_REASONS,
  type LegalEntityDto,
  type createLegalEntityBodySchema,
  type updateLegalEntityBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as businessRepository from "./business.repository";
import * as repository from "./legal-entities.repository";
import type { LegalEntityRow } from "./legal-entities.repository";
import { identityOf } from "./seller-identity";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function everyBranch(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Legal entities are managed by users with access to every branch");
  }
}

async function dtos(database: DbOrTx, rows: readonly LegalEntityRow[]): Promise<LegalEntityDto[]> {
  const [counts, profile] = await Promise.all([
    repository.branchCounts(database),
    businessRepository.findBusiness(database),
  ]);
  return rows.map((row) => {
    const identity = identityOf(row, profile);
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      legalName: identity.legalName,
      bin: identity.bin,
      tin: identity.tin,
      tradeLicenceNo: identity.tradeLicenceNo,
      address: identity.address,
      phone: identity.phone,
      vatRegistered: identity.vatRegistered,
      isDefault: row.isDefault,
      isActive: row.isActive,
      branchCount: counts.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/** Everyone who sees the organisation sees its entities (the names print on documents). */
export async function list(): Promise<LegalEntityDto[]> {
  return dtos(db, await repository.listEntities(db));
}

export async function get(id: string): Promise<LegalEntityDto> {
  const row = await repository.findEntity(db, id);
  if (!row) throw notFound("Legal entity");
  const [dto] = await dtos(db, [row]);
  if (!dto) throw notFound("Legal entity");
  return dto;
}

function uniqueFailure(error: unknown): AppError | null {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "legal_entities_code_uq")) {
    return invalid("code", "Another entity already uses this code");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "legal_entities_bin_uq")) {
    return invalid("bin", "Another entity already has this BIN");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "legal_entities_name_lower_uq")) {
    return invalid("name", "Another entity already has this name");
  }
  return null;
}

/** Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createLegalEntityBodySchema>,
): Promise<{ entity: LegalEntityDto; created: boolean }> {
  everyBranch(context);
  const existing = await repository.findEntity(db, body.id);
  if (existing) {
    if (existing.code !== body.code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different entity already has this id");
    }
    return { entity: await get(existing.id), created: false };
  }
  const profile = await businessRepository.findBusiness(db);
  if (body.bin && profile?.bin === body.bin) {
    throw invalid("bin", "This is the main entity's BIN");
  }
  if (body.vatRegistered && !body.bin) {
    throw invalid("bin", "A VAT-registered entity needs its BIN");
  }
  try {
    await db.transaction(async (tx) => {
      const row = await repository.insertEntity(tx, {
        ...body,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "legal_entity.created",
        entityType: "legal_entity",
        entityId: row.id,
        after: body,
      });
    });
  } catch (error) {
    throw uniqueFailure(error) ?? error;
  }
  return { entity: await get(body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateLegalEntityBodySchema>,
): Promise<LegalEntityDto> {
  everyBranch(context);
  const { ifUnmodifiedSince, ...given } = body;
  // Only the fields sent (exactOptionalPropertyTypes: no undefined values).
  const changes = Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== undefined),
  ) as Partial<Omit<LegalEntityRow, "id" | "code" | "isDefault">>;
  try {
    await db.transaction(async (tx) => {
      const current = await repository.lockEntity(tx, id);
      if (!current) throw notFound("Legal entity");
      if (ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
        throw conflictError(
          CONFLICT_REASONS.STALE,
          "Someone else changed this entity. Reload and try again.",
        );
      }
      if (current.isDefault) {
        const identityFields = Object.keys(changes).filter((key) => key !== "name");
        const [field] = identityFields;
        if (field) {
          throw invalid(
            field,
            field === "isActive"
              ? "The main entity stays active"
              : "The main entity's identity is the business profile; change it there",
          );
        }
      }
      const vatRegistered = changes.vatRegistered ?? current.vatRegistered;
      const bin = changes.bin !== undefined ? changes.bin : current.bin;
      if (!current.isDefault && vatRegistered && !bin) {
        throw invalid("bin", "A VAT-registered entity needs its BIN");
      }
      if (changes.isActive === false && current.isActive) {
        const active = (await repository.branchCounts(tx, true)).get(id) ?? 0;
        if (active > 0) {
          throw invalid(
            "isActive",
            `Move or deactivate the entity's ${active} active branch${active === 1 ? "" : "es"} first`,
          );
        }
      }
      const updated = await repository.updateEntity(tx, id, {
        ...changes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "legal_entity.updated",
        entityType: "legal_entity",
        entityId: id,
        before: Object.fromEntries(
          Object.keys(changes).map((key) => [key, current[key as keyof LegalEntityRow]]),
        ),
        after: Object.fromEntries(
          Object.keys(changes).map((key) => [key, updated[key as keyof LegalEntityRow]]),
        ),
      });
    });
  } catch (error) {
    throw uniqueFailure(error) ?? error;
  }
  return get(id);
}

/**
 * The entity a new branch joins: the one named (it must be active), else the main entity —
 * undefined when it does not exist yet, so the database trigger creates and assigns it.
 */
export async function entityForBranch(
  database: DbOrTx,
  legalEntityId: string | undefined,
): Promise<string | undefined> {
  if (!legalEntityId) return (await repository.defaultEntity(database))?.id;
  const row = await repository.findEntity(database, legalEntityId);
  if (!row || !row.isActive) {
    throw invalid("legalEntityId", "Choose an active legal entity");
  }
  return row.id;
}
