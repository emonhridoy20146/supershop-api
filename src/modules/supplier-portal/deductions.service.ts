/**
 * Supplier portal, part 2 of task 6.E7 (D-152): deductions and charges (SUP-09), the supplier's
 * answers to claims raised against it, and withholding certificates (SUP-10). Reads run inside
 * `asSupplier()` (RLS) with the supplier also filtered explicitly.
 */
import {
  CLAIM_DEDUCTION_CATEGORY,
  DEDUCTION_CATEGORIES,
  TERM_DEDUCTION_CATEGORY,
  addPaisa,
  paisa,
  subtractPaisa,
  type DeductionCategory,
  type PortalCertificateDto,
  type PortalClaimDto,
  type PortalDeductionLineDto,
  type PortalDeductionsDto,
  type acceptClaimBodySchema,
  type complianceRequestListQuerySchema,
  type createComplianceRequestBodySchema,
  type portalCertificateListQuerySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "../../db/client";
import { notFound } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as withholding from "../finance/withholding.service";
import * as trade from "../procurement/trade.service";
import * as compliance from "../suppliers/compliance.service";
import { supplierIdOf } from "./portal.service";
import { asSupplier } from "./scope";

const asNumber = (value: string | number | null): number => Number(value ?? 0);

function category(termType: string | null, claimType: string | null): DeductionCategory {
  if (termType) return TERM_DEDUCTION_CATEGORY[termType] ?? "other";
  if (claimType) return CLAIM_DEDUCTION_CATEGORY[claimType] ?? "other";
  return "other";
}

type ClaimRow = {
  id: string;
  number: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  type: string;
  status: "raised" | "accepted" | "rejected" | "settled";
  amount_paisa: string;
  accepted_paisa: string | null;
  description: string;
  ref_type: string | null;
  ref_id: string | null;
  raised_at: Date;
  decided_at: Date | null;
};

function claimDto(row: ClaimRow): PortalClaimDto {
  return {
    id: row.id,
    number: row.number,
    branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
    type: row.type,
    category: category(null, row.type),
    status: row.status,
    amountPaisa: asNumber(row.amount_paisa),
    acceptedPaisa: row.accepted_paisa === null ? null : asNumber(row.accepted_paisa),
    description: row.description,
    refType: row.ref_type,
    refId: row.ref_id,
    raisedAt: new Date(row.raised_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
  };
}

async function claimsOf(tx: Tx, supplierId: string, where: ReturnType<typeof sql>) {
  const result = await tx.execute<ClaimRow>(sql`
    select c.id, c.number, c.branch_id, b.code as branch_code, b.name as branch_name,
      c.type::text as type, c.status::text as status, c.amount_paisa::text,
      c.accepted_paisa::text, c.description, c.ref_type, c.ref_id, c.raised_at, c.decided_at
    from supplier_claims c join branches b on b.id = c.branch_id
    where c.supplier_id = ${supplierId} and ${where}
    order by c.raised_at desc`);
  return result.rows.map(claimDto);
}

/** SUP-09: what was deducted from the supplier in a period, what is accrued, what is claimed. */
export async function deductions(
  context: AuthedContext,
  range: { from: string; to: string },
): Promise<PortalDeductionsDto> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, async (tx) => {
    const notes = await tx.execute<{
      id: string;
      number: string;
      business_date: string;
      branch_id: string;
      branch_code: string;
      branch_name: string;
      reason: string;
      amount_paisa: string;
      term_type: string | null;
      term_name: string | null;
      claim_type: string | null;
      claim_number: string | null;
    }>(sql`
      select d.id, d.number, d.business_date::text, d.branch_id, b.code as branch_code,
        b.name as branch_name, d.reason, d.amount_paisa::text,
        t.type::text as term_type, t.name as term_name,
        c.type::text as claim_type, c.number as claim_number
      from debit_notes d
      join branches b on b.id = d.branch_id
      left join rebate_accruals a on a.id = d.rebate_accrual_id
      left join supplier_terms t on t.id = a.term_id
      left join supplier_claims c on c.id = d.claim_id
      where d.supplier_id = ${supplierId}
        and d.business_date between ${range.from}::date and ${range.to}::date
      order by d.business_date, d.number`);
    const returns = await tx.execute<{
      id: string;
      number: string;
      business_date: string;
      branch_id: string;
      branch_code: string;
      branch_name: string;
      reason: string;
      total_paisa: string;
    }>(sql`
      select pr.id, pr.number, pr.business_date::text, pr.branch_id, b.code as branch_code,
        b.name as branch_name, pr.reason::text as reason, pr.total_paisa::text
      from purchase_returns pr join branches b on b.id = pr.branch_id
      where pr.supplier_id = ${supplierId} and pr.status = 'posted'
        and pr.business_date between ${range.from}::date and ${range.to}::date
      order by pr.business_date, pr.number`);
    const lines: PortalDeductionLineDto[] = [
      ...notes.rows.map((row) => ({
        kind: "debit_note" as const,
        id: row.id,
        number: row.number,
        businessDate: row.business_date,
        branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
        category: category(row.term_type, row.claim_type),
        description: row.term_name
          ? `${row.term_name}: ${row.reason}`
          : row.claim_number
            ? `Claim ${row.claim_number}: ${row.reason}`
            : row.reason,
        amountPaisa: asNumber(row.amount_paisa),
      })),
      ...returns.rows.map((row) => ({
        kind: "purchase_return" as const,
        id: row.id,
        number: row.number,
        businessDate: row.business_date,
        branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
        category: "goods_returned" as const,
        description: `Goods returned (${row.reason.replace("_", " ")})`,
        amountPaisa: asNumber(row.total_paisa),
      })),
    ].sort((a, b) => a.businessDate.localeCompare(b.businessDate));
    const totals = {} as Record<DeductionCategory, number>;
    for (const key of DEDUCTION_CATEGORIES) {
      totals[key] = addPaisa(
        paisa(0),
        ...lines.filter((line) => line.category === key).map((line) => paisa(line.amountPaisa)),
      );
    }
    const accruals = await tx.execute<{
      id: string;
      term_name: string;
      term_type: string;
      period_from: string;
      period_to: string;
      amount_paisa: string;
      settled_paisa: string;
    }>(sql`
      select a.id, t.name as term_name, t.type::text as term_type, a.period_from::text,
        a.period_to::text, a.amount_paisa::text, a.settled_paisa::text
      from rebate_accruals a join supplier_terms t on t.id = a.term_id
      where a.supplier_id = ${supplierId} and a.settled_paisa < a.amount_paisa
      order by a.period_from`);
    return {
      from: range.from,
      to: range.to,
      lines,
      totals,
      totalPaisa: addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa))),
      pendingAccruals: accruals.rows.map((row) => ({
        id: row.id,
        termName: row.term_name,
        category: category(row.term_type, null),
        periodFrom: row.period_from,
        periodTo: row.period_to,
        amountPaisa: asNumber(row.amount_paisa),
        settledPaisa: asNumber(row.settled_paisa),
        openPaisa: subtractPaisa(
          paisa(asNumber(row.amount_paisa)),
          paisa(asNumber(row.settled_paisa)),
        ),
      })),
      openClaims: await claimsOf(tx, supplierId, sql`c.status in ('raised', 'accepted')`),
    };
  });
}

export async function claims(context: AuthedContext): Promise<PortalClaimDto[]> {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => claimsOf(tx, supplierId, sql`true`));
}

async function myClaim(context: AuthedContext, supplierId: string, id: string) {
  const [row] = await asSupplier(supplierId, (tx) => claimsOf(tx, supplierId, sql`c.id = ${id}`));
  if (!row) throw notFound("Claim");
  return row;
}

/** The supplier accepts a claim raised against it (perhaps for less) or rejects it. */
export async function decideClaim(
  context: AuthedContext,
  id: string,
  decision: { accept: z.output<typeof acceptClaimBodySchema> } | { reject: string },
): Promise<PortalClaimDto> {
  const supplierId = await supplierIdOf(context);
  await myClaim(context, supplierId, id);
  await trade.decideClaim(context, id, decision, supplierId);
  return myClaim(context, supplierId, id);
}

// SUP-10 ------------------------------------------------------------------------------------------

export async function certificates(
  context: AuthedContext,
  query: z.output<typeof portalCertificateListQuerySchema>,
): Promise<{ rows: PortalCertificateDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  const { limit, offset } = pageWindow(query);
  return asSupplier(supplierId, async (tx) => {
    const result = await tx.execute<{
      id: string;
      type: "vds" | "tds";
      certificate_no: string | null;
      business_date: string;
      payment_number: string | null;
      base_paisa: string;
      rate_bp: number;
      amount_paisa: string;
      deposited_on: string | null;
      challan_no: string | null;
      total: number;
    }>(sql`
      select w.id, w.type::text as type, w.certificate_no, w.business_date::text,
        sp.number as payment_number, w.base_paisa::text, w.rate_bp, w.amount_paisa::text,
        w.deposited_on::text, w.challan_no, count(*) over ()::int as total
      from withholdings w left join supplier_payments sp on sp.id = w.supplier_payment_id
      where w.supplier_id = ${supplierId} and w.voided_at is null
        ${query.type ? sql`and w.type = ${query.type}` : sql``}
        ${query.from ? sql`and w.business_date >= ${query.from}::date` : sql``}
        ${query.to ? sql`and w.business_date <= ${query.to}::date` : sql``}
      order by w.business_date ${query.sort.direction === "asc" ? sql`asc` : sql`desc`},
        w.certificate_no
      limit ${limit} offset ${offset}`);
    return {
      rows: result.rows.map((row) => ({
        id: row.id,
        type: row.type,
        certificateNo: row.certificate_no,
        businessDate: row.business_date,
        paymentNumber: row.payment_number,
        basePaisa: asNumber(row.base_paisa),
        rateBp: row.rate_bp,
        amountPaisa: asNumber(row.amount_paisa),
        depositedOn: row.deposited_on,
        challanNo: row.challan_no,
      })),
      total: result.rows[0]?.total ?? 0,
    };
  });
}

export async function certificatePdf(context: AuthedContext, id: string) {
  const supplierId = await supplierIdOf(context);
  const own = await asSupplier(supplierId, async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`
      select id from withholdings where id = ${id} and supplier_id = ${supplierId}
        and voided_at is null`);
    return result.rows.length > 0;
  });
  if (!own) throw notFound("Certificate");
  return withholding.supplierCertificatePdf(supplierId, id);
}

// SUP-14 ------------------------------------------------------------------------------------------

export async function complianceProfile(context: AuthedContext) {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) => compliance.profileIn(tx, supplierId));
}

export async function complianceRequests(
  context: AuthedContext,
  query: z.output<typeof complianceRequestListQuerySchema>,
) {
  const supplierId = await supplierIdOf(context);
  return asSupplier(supplierId, (tx) =>
    compliance.listRequestsIn(tx, { ...query, supplierId }, null),
  );
}

async function myRequest(supplierId: string, id: string) {
  return asSupplier(supplierId, async (tx) => {
    const row = await compliance.findRequest(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("Compliance update");
    const [dto] = await compliance.requestDtos(tx, [row], null);
    if (!dto) throw notFound("Compliance update");
    return dto;
  });
}

export async function requestComplianceUpdate(
  context: AuthedContext,
  body: z.output<typeof createComplianceRequestBodySchema>,
) {
  const supplierId = await supplierIdOf(context);
  const { id, created } = await compliance.createRequest(context, supplierId, body);
  return { request: await myRequest(supplierId, id), created };
}

export async function withdrawComplianceUpdate(context: AuthedContext, id: string) {
  const supplierId = await supplierIdOf(context);
  await compliance.withdrawRequest(context, supplierId, id);
  return myRequest(supplierId, id);
}
