/**
 * FRN-05 (D-222): the investor portal. An investor's portal user sees only the investor's own
 * record, agreements, store gross margin, approved settlements, charges and account — read only.
 * The investor comes from the session, never from the request, and every read runs as the
 * `supershop_investor_portal` role with row-level security, so a query that forgot its filter
 * still returns nothing of another investor's.
 */
import {
  type InvestorChargeDto,
  type investorChargeListQuerySchema,
  type InvestorLedgerDto,
  type investorLedgerQuerySchema,
  type InvestorPortalOverviewDto,
  type InvestorSettlementDetailDto,
  type InvestorSettlementDto,
  type investorSettlementListQuerySchema,
  type InvestorStoreDto,
  type InvestorStorePnlDto,
  type investorStorePnlQuerySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { forbidden, notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import { findUser } from "../auth/auth.repository";
import { chargeDto, investorDto, ledgerOf, storeDto, storePnlOf, today } from "./investors.service";
import * as repository from "./investors.repository";
import { detailOf, settlementDto, statementPdf } from "./settlements.service";
import * as settlementsRepository from "./settlements.repository";

/** The NOLOGIN role of migration 0160 whose RLS policies show one investor's rows. */
export const INVESTOR_PORTAL_ROLE = "supershop_investor_portal";
const ALL_LISTED = 1000;

/**
 * Runs `work` in a read-only transaction as the investor-portal role with `app.investor_id`
 * set; both settings are `LOCAL` and end with the transaction.
 */
export function asInvestor<T>(investorId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`set local role ${INVESTOR_PORTAL_ROLE}`));
      await tx.execute(sql`select set_config('app.investor_id', ${investorId}, true)`);
      return work(tx);
    },
    { accessMode: "read only" },
  );
}

export async function investorIdOf(context: AuthedContext): Promise<string> {
  if (context.actor.type !== "investor") throw forbidden("This is the investor portal");
  const user = await findUser(db, context.actor.id);
  if (!user?.investorId) throw forbidden("This account is not linked to an investor");
  const investor = await repository.findInvestorRow(db, user.investorId);
  if (!investor?.isActive) throw forbidden("This investor account is closed");
  return investor.id;
}

async function inScope<T>(
  context: AuthedContext,
  work: (tx: Tx, investorId: string) => Promise<T>,
): Promise<T> {
  const investorId = await investorIdOf(context);
  return asInvestor(investorId, (tx) => work(tx, investorId));
}

export function overview(context: AuthedContext): Promise<InvestorPortalOverviewDto> {
  return inScope(context, async (tx, investorId) => {
    const day = today();
    const row = await repository.findInvestor(tx, investorId, day);
    if (!row) throw notFound("Investor");
    const stores = await repository.listStores(
      tx,
      { branchIds: "all", investorId, today: day },
      { sort: { field: "startsOn", direction: "desc" }, limit: ALL_LISTED, offset: 0 },
    );
    return {
      investor: investorDto(row),
      stores: stores.rows.map((store) => storeDto(store, day)),
    };
  });
}

async function ownStore(tx: Tx, investorId: string, id: string): Promise<InvestorStoreDto> {
  const row = await repository.findStore(tx, id);
  if (!row || String(row.investor_id) !== investorId) throw notFound("Store");
  return storeDto(row, today());
}

export function store(context: AuthedContext, id: string): Promise<InvestorStoreDto> {
  return inScope(context, (tx, investorId) => ownStore(tx, investorId, id));
}

export function storePnl(
  context: AuthedContext,
  id: string,
  query: z.output<typeof investorStorePnlQuerySchema>,
): Promise<InvestorStorePnlDto> {
  return inScope(context, async (tx, investorId) =>
    storePnlOf(tx, await ownStore(tx, investorId, id), query),
  );
}

export function settlements(
  context: AuthedContext,
  query: z.output<typeof investorSettlementListQuerySchema>,
): Promise<{ rows: InvestorSettlementDto[]; total: number }> {
  return inScope(context, async (tx, investorId) => {
    const { rows, total } = await settlementsRepository.listSettlements(
      tx,
      {
        branchIds: "all",
        investorId,
        investorStoreId: query.investorStoreId,
        status: query.status,
      },
      { sort: query.sort, ...pageWindow(query) },
    );
    return { rows: rows.map(settlementDto), total };
  });
}

export function settlement(
  context: AuthedContext,
  id: string,
): Promise<InvestorSettlementDetailDto> {
  return inScope(context, async (tx, investorId) => {
    const row = await settlementsRepository.findSettlement(tx, id);
    if (!row || String(row.investor_id) !== investorId) throw notFound("Settlement");
    return detailOf(tx, row);
  });
}

export async function settlementPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  return statementPdf(await settlement(context, id));
}

export function charges(
  context: AuthedContext,
  query: z.output<typeof investorChargeListQuerySchema>,
): Promise<{ rows: InvestorChargeDto[]; total: number }> {
  return inScope(context, async (tx, investorId) => {
    const { rows, total } = await repository.listCharges(
      tx,
      {
        branchIds: "all",
        investorId,
        investorStoreId: query.investorStoreId,
        kind: query.kind,
        from: query.from,
        to: query.to,
        voided: query.voided === undefined ? undefined : query.voided === "true",
      },
      { sort: query.sort, ...pageWindow(query) },
    );
    return { rows: rows.map(chargeDto), total };
  });
}

export function ledger(
  context: AuthedContext,
  query: z.output<typeof investorLedgerQuerySchema>,
): Promise<InvestorLedgerDto> {
  return inScope(context, async (tx, investorId) => {
    const investor = await repository.findInvestorRow(tx, investorId);
    if (!investor) throw notFound("Investor");
    return ledgerOf(tx, investor, query);
  });
}
