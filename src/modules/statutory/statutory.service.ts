/**
 * ORG-14: statutory parameters by effective date. `statutoryValue(key, date)` is what every
 * feature reads (VAT thresholds, claim deadlines, TDS); the screens list each parameter with
 * the value in force, the next change entered and its history.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  STATUTORY_DEFINITIONS,
  STATUTORY_KEYS,
  statutoryValueOn,
  statutoryValueSchema,
  type StatutoryEntryDto,
  type StatutoryKey,
  type StatutoryParameterDto,
} from "@supershop/shared";
import { and, asc, eq, lte, desc } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { statutoryValues, users } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertPeriodOpen } from "../accounting/posting.service";

/** The value of a parameter in force on a business date. */
export async function statutoryValue(
  key: StatutoryKey,
  date: string,
  database: DbOrTx = db,
): Promise<number> {
  const [row] = await database
    .select({ value: statutoryValues.value })
    .from(statutoryValues)
    .where(and(eq(statutoryValues.key, key), lte(statutoryValues.effectiveFrom, date)))
    .orderBy(desc(statutoryValues.effectiveFrom))
    .limit(1);
  return row ? row.value : STATUTORY_DEFINITIONS[key].defaultValue;
}

async function entries() {
  return db
    .select({ row: statutoryValues, creatorName: users.name })
    .from(statutoryValues)
    .leftJoin(users, eq(users.id, statutoryValues.createdBy))
    .orderBy(asc(statutoryValues.key), asc(statutoryValues.effectiveFrom));
}

function entryDto(entry: Awaited<ReturnType<typeof entries>>[number]): StatutoryEntryDto {
  const { row } = entry;
  return {
    id: row.id,
    key: row.key as StatutoryKey,
    effectiveFrom: row.effectiveFrom,
    value: row.value,
    source: row.source,
    createdBy: row.createdBy ? { id: row.createdBy, name: entry.creatorName ?? "" } : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function list(): Promise<StatutoryParameterDto[]> {
  const today = businessDateOf(new Date());
  const all = (await entries()).map(entryDto);
  return STATUTORY_KEYS.map((key) => {
    const history = all.filter((entry) => entry.key === key);
    const inForce = history.filter((entry) => entry.effectiveFrom <= today).at(-1) ?? null;
    return {
      key,
      ...STATUTORY_DEFINITIONS[key],
      value: statutoryValueOn(key, today, history),
      effectiveFrom: inForce?.effectiveFrom ?? null,
      upcoming: history.find((entry) => entry.effectiveFrom > today) ?? null,
      history,
    };
  });
}

export async function add(
  context: AuthedContext,
  body: {
    readonly key: StatutoryKey;
    readonly effectiveFrom: string;
    readonly value: number;
    readonly source: string;
  },
): Promise<StatutoryParameterDto> {
  const parsed = statutoryValueSchema(STATUTORY_DEFINITIONS[body.key].kind).safeParse(body.value);
  if (!parsed.success) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "value", message: "This value is out of range for the parameter" },
    ]);
  }
  try {
    await db.transaction(async (tx) => {
      // A value back-dated into closed books would change figures already reported.
      await assertPeriodOpen(tx, body.effectiveFrom);
      const id = newId();
      await tx.insert(statutoryValues).values({ id, ...body, createdBy: context.actor.id });
      await audit.record(tx, context, {
        action: "statutory.value_added",
        entityType: "statutory_parameter",
        entityId: id,
        branchId: null,
        after: body,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "statutory_values_key_date_uq")) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        "This parameter already has a value from that date",
        {
          field: "effectiveFrom",
        },
      );
    }
    throw error;
  }
  const result = (await list()).find((parameter) => parameter.key === body.key);
  if (!result) throw notFound("Statutory parameter");
  return result;
}

/** Only a value not yet in force is removed (a mistyped future change). */
export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(statutoryValues)
      .where(eq(statutoryValues.id, id))
      .for("update");
    if (!row) throw notFound("Statutory value");
    if (row.effectiveFrom <= businessDateOf(new Date())) {
      throw ruleError(
        BUSINESS_RULES.STATUTORY_IN_FORCE,
        "This value is in force; enter a new value instead",
      );
    }
    await tx.delete(statutoryValues).where(eq(statutoryValues.id, id));
    await audit.record(tx, context, {
      action: "statutory.value_removed",
      entityType: "statutory_parameter",
      entityId: id,
      branchId: null,
      before: {
        key: row.key,
        effectiveFrom: row.effectiveFrom,
        value: row.value,
        source: row.source,
      },
    });
  });
}
