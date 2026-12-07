/**
 * MKT-01 (task 7.6, D-168): membership tiers. A customer's tier comes from their spend (completed
 * sales less returns) over `loyalty.tierWindowMonths`; job `tier-evaluation` applies
 * `evaluateTier()` each night (upgrades at once, downgrades only when the tier runs out); `POST /tiers/evaluate` runs it now.
 * The tier feeds the pricing engine: its earn multiplier, and the promotions limited to it (tier
 * pricing).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addMonths,
  businessDateOf,
  businessDateStart,
  evaluateTier,
  paisa,
  subtractPaisa,
  type CustomerTierDto,
  type StoreAccountDto,
  type StoreTierDto,
  type TierDto,
  type createTierBodySchema,
  type setCustomerTierBodySchema,
  type tierBodySchema,
  type tierListQuerySchema,
} from "@supershop/shared";
import { asc, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { tiers } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import * as repository from "./tiers.repository";
import type { TierRow } from "./tiers.repository";

function tierDto(row: TierRow, members: Map<string, number>): TierDto {
  return {
    id: row.id,
    name: row.name,
    rank: row.rank,
    minSpendPaisa: row.minSpendPaisa,
    earnMultiplierBp: row.earnMultiplierBp,
    benefits: row.benefits,
    isActive: row.isActive,
    members: members.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function list(
  query: z.output<typeof tierListQuerySchema>,
): Promise<{ rows: TierDto[]; total: number }> {
  const where = query.active === "all" ? undefined : eq(tiers.isActive, query.active === "active");
  const by = query.sort.direction === "asc" ? asc : desc;
  const column = query.sort.field === "name" ? tiers.name : tiers.rank;
  const [{ rows, total }, members] = await Promise.all([
    repository.listTiers(db, where, [by(column)], pageWindow(query)),
    repository.memberCounts(db),
  ]);
  return { rows: rows.map((row) => tierDto(row, members)), total };
}

export async function get(id: string, database: DbOrTx = db): Promise<TierDto> {
  const row = await repository.findTier(database, id);
  if (!row) throw notFound("Tier");
  return tierDto(row, await repository.memberCounts(database));
}

/** Active tiers need distinct ranks and a minimum spend that rises with the rank. */
async function checkLadder(
  tx: Tx,
  id: string,
  body: z.output<typeof tierBodySchema>,
): Promise<void> {
  const others = (await repository.lockActiveTiers(tx)).filter((row) => row.id !== id);
  if (!body.isActive) return;
  const clash = others.find((row) => row.rank === body.rank);
  if (clash) {
    throw ruleError(
      BUSINESS_RULES.TIER_LADDER,
      `${clash.name} already has rank ${String(body.rank)}`,
      { tierId: clash.id },
    );
  }
  const wrong = others.find(
    (row) =>
      (row.rank < body.rank && row.minSpendPaisa >= body.minSpendPaisa) ||
      (row.rank > body.rank && row.minSpendPaisa <= body.minSpendPaisa),
  );
  if (wrong) {
    throw ruleError(
      BUSINESS_RULES.TIER_LADDER,
      `A higher tier needs a higher minimum spend (see ${wrong.name})`,
      { tierId: wrong.id },
    );
  }
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createTierBodySchema>,
): Promise<{ tier: TierDto; created: boolean }> {
  const { id, ...values } = body;
  const existing = await repository.findTier(db, id);
  if (existing) {
    if (existing.name !== values.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different tier has this id");
    }
    return { tier: tierDto(existing, await repository.memberCounts(db)), created: false };
  }
  await db.transaction(async (tx) => {
    await checkLadder(tx, id, values);
    await repository.insertTier(tx, {
      id,
      ...values,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "tier.created",
      entityType: "tier",
      entityId: id,
      branchId: null,
      after: values,
    });
  });
  return { tier: await get(id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof tierBodySchema>,
): Promise<TierDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockTier(tx, id);
    if (!row) throw notFound("Tier");
    await checkLadder(tx, id, body);
    await repository.updateTier(tx, id, {
      ...body,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "tier.updated",
      entityType: "tier",
      entityId: id,
      branchId: null,
      before: {
        name: row.name,
        rank: row.rank,
        minSpendPaisa: row.minSpendPaisa,
        earnMultiplierBp: row.earnMultiplierBp,
        benefits: row.benefits,
        isActive: row.isActive,
      },
      after: body,
    });
  });
  return get(id);
}

// Evaluation -------------------------------------------------------------------------------------

async function windowStart(today: string): Promise<{ fromDate: string; fromInstant: Date }> {
  const months = await getSetting("loyalty.tierWindowMonths", undefined, db);
  const fromDate = addMonths(today, -months);
  return { fromDate, fromInstant: businessDateStart(fromDate) };
}

async function applyDecision(
  tx: Tx,
  context: RequestContext,
  customerId: string,
  spendPaisa: number,
  today: string,
  validityMonths: number,
  ladder: readonly TierRow[],
): Promise<boolean> {
  const current = await repository.lockCustomerTier(tx, customerId);
  const decision = evaluateTier(
    ladder,
    spendPaisa,
    current ? { tierId: current.tierId, validUntil: current.validUntil } : null,
    today,
    validityMonths,
  );
  if (!decision.change) {
    if (current && current.qualifyingSpendPaisa !== spendPaisa) {
      await repository.touchCustomerTier(tx, customerId, spendPaisa);
    }
    return false;
  }
  if (decision.tierId && decision.validUntil) {
    const since = current?.tierId === decision.tierId ? current.since : today;
    await repository.upsertCustomerTier(tx, {
      customerId,
      tierId: decision.tierId,
      since,
      validUntil: decision.validUntil,
      qualifyingSpendPaisa: spendPaisa,
    });
  } else if (current) {
    await repository.deleteCustomerTier(tx, customerId);
  }
  await repository.insertHistory(tx, {
    id: newId(),
    customerId,
    fromTierId: current?.tierId ?? null,
    toTierId: decision.tierId,
    reason: decision.change,
    spendPaisa,
    createdBy: context.actor?.id ?? null,
  });
  await audit.record(tx, context, {
    action: "customer_tier.changed",
    entityType: "customer_tier",
    entityId: customerId,
    branchId: null,
    before: { tierId: current?.tierId ?? null, validUntil: current?.validUntil ?? null },
    after: {
      tierId: decision.tierId,
      validUntil: decision.validUntil,
      reason: decision.change,
      spendPaisa,
    },
  });
  return true;
}

/** Job `tier-evaluation` and `POST /tiers/evaluate`: every customer with spend or a tier. */
export async function evaluateAll(
  now = new Date(),
  context: RequestContext = systemContext(`job:tier-evaluation:${newId()}`),
): Promise<{ evaluated: number; changed: number }> {
  const ladder = await repository.allTiers(db);
  if (ladder.length === 0) return { evaluated: 0, changed: 0 };
  const today = businessDateOf(now);
  const { fromDate, fromInstant } = await windowStart(today);
  const validityMonths = await getSetting("loyalty.tierValidityMonths", undefined, db);
  const spend = await repository.spendSince(db, fromDate, fromInstant);
  let changed = 0;
  for (const [customerId, spendPaisa] of spend) {
    const done = await db.transaction((tx) =>
      applyDecision(tx, context, customerId, spendPaisa, today, validityMonths, ladder),
    );
    if (done) changed += 1;
  }
  return { evaluated: spend.size, changed };
}

// One customer -----------------------------------------------------------------------------------

export async function customerTier(customerId: string): Promise<CustomerTierDto> {
  if (!(await repository.customerExists(db, customerId))) throw notFound("Customer");
  const [ladder, current, history] = await Promise.all([
    repository.allTiers(db),
    repository.findCustomerTier(db, customerId),
    repository.historyOf(db, customerId, 50),
  ]);
  const byId = new Map(ladder.map((row) => [row.id, row]));
  const { fromDate, fromInstant } = await windowStart(businessDateOf(new Date()));
  const spendPaisa =
    (await repository.spendSince(db, fromDate, fromInstant, customerId)).get(customerId) ?? 0;
  const held = current ? byId.get(current.tierId) : undefined;
  const next = ladder.find(
    (row) => row.isActive && row.rank > (held?.rank ?? 0) && row.minSpendPaisa > spendPaisa,
  );
  const ref = (id: string | null) => {
    const row = id ? byId.get(id) : undefined;
    return row ? { id: row.id, name: row.name } : null;
  };
  return {
    customerId,
    tier: held ? { id: held.id, name: held.name, rank: held.rank } : null,
    since: current?.since ?? null,
    validUntil: current?.validUntil ?? null,
    qualifyingSpendPaisa: spendPaisa,
    next: next
      ? {
          id: next.id,
          name: next.name,
          spendNeededPaisa: subtractPaisa(paisa(next.minSpendPaisa), paisa(spendPaisa)),
        }
      : null,
    history: history.map((row) => ({
      from: ref(row.fromTierId),
      to: ref(row.toTierId),
      reason: row.reason,
      spendPaisa: row.spendPaisa,
      note: row.note,
      at: row.createdAt.toISOString(),
    })),
  };
}

export async function setCustomerTier(
  context: AuthedContext,
  customerId: string,
  body: z.output<typeof setCustomerTierBodySchema>,
): Promise<CustomerTierDto> {
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    if (!(await repository.customerExists(tx, customerId))) throw notFound("Customer");
    if (body.tierId) {
      const tier = await repository.findTier(tx, body.tierId);
      if (!tier?.isActive) throw notFound("Tier");
      if (body.validUntil < today) {
        throw ruleError(BUSINESS_RULES.TIER_LADDER, "The tier must last until today or later", {
          validUntil: body.validUntil,
        });
      }
    }
    const current = await repository.lockCustomerTier(tx, customerId);
    if (body.tierId) {
      await repository.upsertCustomerTier(tx, {
        customerId,
        tierId: body.tierId,
        since: today,
        validUntil: body.validUntil,
      });
    } else if (current) {
      await repository.deleteCustomerTier(tx, customerId);
    }
    await repository.insertHistory(tx, {
      id: newId(),
      customerId,
      fromTierId: current?.tierId ?? null,
      toTierId: body.tierId,
      reason: "manual",
      note: body.reason,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer_tier.changed",
      entityType: "customer_tier",
      entityId: customerId,
      branchId: null,
      before: { tierId: current?.tierId ?? null, validUntil: current?.validUntil ?? null },
      after: { tierId: body.tierId, validUntil: body.validUntil, reason: "manual" },
      reason: body.reason,
    });
  });
  return customerTier(customerId);
}

/** Pricing: the customer's tier now (for `PricingCustomer.tierId` / `earnMultiplierBp`). */
export function activeTierOf(
  database: DbOrTx,
  customerId: string,
  now = new Date(),
): Promise<{ tierId: string; earnMultiplierBp: number } | null> {
  return repository.activeTierOf(database, customerId, businessDateOf(now));
}

// The shop (MKT-01, web 7.19) ------------------------------------------------------------------

/** Active tiers by rank, for the shop's membership page. */
export async function storeTiers(): Promise<StoreTierDto[]> {
  const ladder = await repository.allTiers(db);
  return ladder
    .filter((row) => row.isActive)
    .sort((left, right) => left.rank - right.rank)
    .map((row) => ({
      name: row.name,
      rank: row.rank,
      minSpendPaisa: row.minSpendPaisa,
      earnMultiplierBp: row.earnMultiplierBp,
      benefits: row.benefits,
    }));
}

/** The customer's membership as the shop shows it (`StoreAccountDto.membership`). */
export async function storeMembership(
  customerId: string,
): Promise<NonNullable<StoreAccountDto["membership"]>> {
  const [ladder, evaluated, windowMonths] = await Promise.all([
    repository.allTiers(db),
    customerTier(customerId),
    getSetting("loyalty.tierWindowMonths", undefined, db),
  ]);
  const byId = new Map(ladder.map((row) => [row.id, row]));
  const held = evaluated.tier ? byId.get(evaluated.tier.id) : undefined;
  const next = evaluated.next ? byId.get(evaluated.next.id) : undefined;
  return {
    enabled: ladder.some((row) => row.isActive),
    tier: held
      ? { name: held.name, earnMultiplierBp: held.earnMultiplierBp, benefits: held.benefits }
      : null,
    since: evaluated.since,
    validUntil: evaluated.validUntil,
    qualifyingSpendPaisa: evaluated.qualifyingSpendPaisa,
    windowMonths,
    next:
      next && evaluated.next
        ? {
            name: next.name,
            spendNeededPaisa: evaluated.next.spendNeededPaisa,
            earnMultiplierBp: next.earnMultiplierBp,
            benefits: next.benefits,
          }
        : null,
  };
}
