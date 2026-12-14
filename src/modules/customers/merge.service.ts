/**
 * CUS-06: finding duplicate customers and merging one into another. Documents are never edited:
 * the source keeps its past bills and ledgers, is switched off and points at the customer it was
 * merged into. What it holds moves through the ledgers — its loyalty points (keeping the earliest
 * expiry) and its store credit. A source that still owes on credit is refused: the balance and
 * its open bills are collected or settled first. Its phone and email move to the target when the
 * target has none.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  maskPhone,
  type CustomerDuplicateDto,
  type CustomerMergeSideDto,
} from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { creditAccounts, customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { num, rowsOf } from "../reports/report-kit";
import * as pointsService from "./points.service";
import * as storeCreditService from "./store-credit.service";
import { openPhone, sealPhone } from "./sealed";

const SIDE = sql`
  c.id, c.code, c.name, c.phone_enc, c.email, c.created_at,
  coalesce(cp.balance, 0)::int as points, coalesce(sc.balance_paisa, 0)::text as store_credit,
  ca.balance_paisa::text as credit_balance`;

function maskedPhone(sealed: string | null): string | null {
  const phone = openPhone(sealed);
  return phone === null ? null : maskPhone(phone);
}

function sideOf(row: Record<string, unknown>, prefix = ""): CustomerMergeSideDto {
  const get = (key: string) => row[`${prefix}${key}`];
  return {
    id: String(get("id")),
    code: String(get("code")),
    name: String(get("name")),
    phone: openPhone(get("phone_enc") === null ? null : String(get("phone_enc"))),
    email: get("email") === null ? null : String(get("email")),
    createdAt: new Date(String(get("created_at"))).toISOString(),
    points: num(get("points")),
    storeCreditPaisa: num(get("store_credit")),
    creditBalancePaisa: get("credit_balance") === null ? null : num(get("credit_balance")),
  };
}

/** Active customers whose names are alike (pg_trgm) or that share an email address. */
export async function duplicates(query: {
  minSimilarity: number;
}): Promise<CustomerDuplicateDto[]> {
  const threshold = query.minSimilarity / 100;
  const pairs = await rowsOf(
    db,
    sql`
    select a.id as a_id, b.id as b_id,
      case when a.name_given and b.name_given
        then round(similarity(lower(a.name), lower(b.name)) * 100)::int else 0 end as score,
      (a.name_given and b.name_given and lower(a.name) = lower(b.name)) as same_name,
      (a.email is not null and lower(a.email) = lower(b.email)) as same_email
    from customers a
    join customers b on a.id < b.id
      -- D-276: a customer without a name shows a masked number, which is not a name to match.
      and ((a.name_given and b.name_given and similarity(lower(a.name), lower(b.name)) >= ${threshold})
        or (a.email is not null and lower(a.email) = lower(b.email)))
    where a.is_active and b.is_active and a.merged_into_id is null and b.merged_into_id is null
    order by score desc, a.id
    limit 200`,
  );
  if (pairs.length === 0) return [];
  const ids = [...new Set(pairs.flatMap((pair) => [String(pair.a_id), String(pair.b_id)]))];
  const sides = await rowsOf(
    db,
    sql`
    select ${SIDE}
    from customers c
    left join customer_points cp on cp.customer_id = c.id
    left join customer_store_credit sc on sc.customer_id = c.id
    left join credit_accounts ca on ca.customer_id = c.id
    where c.id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
  const byId = new Map(sides.map((row) => [String(row.id), sideOf(row)]));
  return pairs.flatMap((pair) => {
    const a = byId.get(String(pair.a_id));
    const b = byId.get(String(pair.b_id));
    if (!a || !b) return [];
    const reasons: CustomerDuplicateDto["reasons"][number][] = [];
    if (pair.same_name) reasons.push("same_name");
    else if (num(pair.score) >= query.minSimilarity) reasons.push("similar_name");
    if (pair.same_email) reasons.push("same_email");
    return [
      {
        customers: [a, b] as const,
        score: pair.same_email ? Math.max(num(pair.score), 90) : num(pair.score),
        reasons,
      },
    ];
  });
}

export async function merge(
  context: AuthedContext,
  targetId: string,
  body: { readonly sourceId: string; readonly reason: string },
): Promise<{
  targetId: string;
  sourceId: string;
  pointsMoved: number;
  storeCreditMovedPaisa: number;
}> {
  if (targetId === body.sourceId) {
    throw ruleError(BUSINESS_RULES.CUSTOMER_MERGE_BLOCKED, "Choose two different customers");
  }
  return db.transaction(async (tx) => {
    // Both rows locked in id order.
    const locked = await rowsOf(
      tx,
      sql`
      select id, name, phone_enc, phone_hash, phone_tail, email, is_active, merged_into_id from customers
      where id in (${targetId}::uuid, ${body.sourceId}::uuid) order by id for update`,
    );
    const target = locked.find((row) => row.id === targetId);
    const source = locked.find((row) => row.id === body.sourceId);
    if (!target || !source) throw notFound("Customer");
    if (target.merged_into_id !== null || source.merged_into_id !== null) {
      throw ruleError(
        BUSINESS_RULES.CUSTOMER_MERGE_BLOCKED,
        "One of these customers was merged already",
      );
    }
    const [credit] = await tx
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, body.sourceId))
      .for("update");
    const [open] = await rowsOf(
      tx,
      sql`
      select count(*)::int as n from credit_invoices where customer_id = ${body.sourceId}::uuid and status = 'open'`,
    );
    if ((credit && credit.balancePaisa !== 0) || num(open?.n) > 0) {
      throw ruleError(
        BUSINESS_RULES.CUSTOMER_MERGE_BLOCKED,
        "This customer still owes on credit: collect or settle it before merging",
        { creditBalancePaisa: credit?.balancePaisa ?? 0 },
      );
    }
    const mergeId = newId();
    const today = businessDateOf(new Date());
    const ref = { refType: "customer_merge", refId: mergeId };
    const note = `Merged ${String(source.name)} into ${String(target.name)}`;

    const [points] = await rowsOf(
      tx,
      sql`select coalesce(balance, 0)::int as balance from customer_points where customer_id = ${body.sourceId}::uuid`,
    );
    const pointsMoved = num(points?.balance);
    if (pointsMoved > 0) {
      const [lot] = await rowsOf(
        tx,
        sql`
        select min(expires_on)::text as expires from points_ledger
        where customer_id = ${body.sourceId}::uuid and points > 0 and expires_on >= ${today}::date`,
      );
      await pointsService.post(tx, {
        customerId: body.sourceId,
        branchId: null,
        type: "adjust",
        points: -pointsMoved,
        businessDate: today,
        ...ref,
        note,
        createdBy: context.actor.id,
      });
      await pointsService.post(tx, {
        customerId: targetId,
        branchId: null,
        type: "adjust",
        points: pointsMoved,
        businessDate: today,
        ...ref,
        note,
        createdBy: context.actor.id,
        expiresOn: lot?.expires === null || lot?.expires === undefined ? null : String(lot.expires),
      });
    }
    const [store] = await rowsOf(
      tx,
      sql`select coalesce(balance_paisa, 0)::text as balance from customer_store_credit where customer_id = ${body.sourceId}::uuid`,
    );
    const storeCreditMovedPaisa = num(store?.balance);
    if (storeCreditMovedPaisa > 0) {
      await storeCreditService.post(tx, {
        customerId: body.sourceId,
        branchId: null,
        type: "adjust",
        amountPaisa: -storeCreditMovedPaisa,
        businessDate: today,
        ...ref,
        note,
        createdBy: context.actor.id,
      });
      await storeCreditService.post(tx, {
        customerId: targetId,
        branchId: null,
        type: "adjust",
        amountPaisa: storeCreditMovedPaisa,
        businessDate: today,
        ...ref,
        note,
        createdBy: context.actor.id,
      });
    }
    if (credit) {
      await tx
        .update(creditAccounts)
        .set({
          status: "blocked",
          statusReason: note,
          updatedAt: new Date(),
          updatedBy: context.actor.id,
        })
        .where(eq(creditAccounts.customerId, body.sourceId));
    }
    const now = new Date();
    // CUS-12 (D-244): the number moves sealed, with its blind indexes.
    const phoneFrom = target.phone_enc === null ? source : target;
    const moveContact = {
      phoneEnc: phoneFrom.phone_enc as string | null,
      phoneHash: phoneFrom.phone_hash as string | null,
      phoneTail: phoneFrom.phone_tail as string | null,
      email:
        target.email === null ? (source.email as string | null) : (target.email as string | null),
    };
    await tx
      .update(customers)
      .set({
        isActive: false,
        mergedIntoId: targetId,
        mergedAt: now,
        mergedBy: context.actor.id,
        ...sealPhone(null),
        updatedAt: now,
        updatedBy: context.actor.id,
      })
      .where(eq(customers.id, body.sourceId));
    await tx
      .update(customers)
      .set({ ...moveContact, updatedAt: now, updatedBy: context.actor.id })
      .where(eq(customers.id, targetId));
    await audit.record(tx, context, {
      action: "customer.merged",
      entityType: "customer",
      entityId: targetId,
      branchId: null,
      before: { sourceId: body.sourceId, sourceName: source.name },
      after: {
        mergeId,
        pointsMoved,
        storeCreditMovedPaisa,
        phone: maskedPhone(moveContact.phoneEnc),
        email: moveContact.email,
      },
      reason: body.reason,
    });
    return { targetId, sourceId: body.sourceId, pointsMoved, storeCreditMovedPaisa };
  });
}
