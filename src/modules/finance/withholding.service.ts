/**
 * Withholding at source (FIN-08, FIN-18, D-142): VAT (VDS) and income tax (TDS) withheld from
 * supplier payments under rules, each with a certificate number (Mushak-6.6 for VDS), a deposit
 * due by the 15th of the next month, and deposits recorded against a treasury challan.
 * Switched on by the setting `purchasing.withholdingEnabled`.
 */
import {
  BUSINESS_RULES,
  addPaisa,
  businessDateOf,
  formatBDT,
  paisa,
  percentOf,
  withholdingDepositDue,
  withholdingRateBp,
  type SupplierPaymentMethod,
  type WithholdingAppliesTo,
  type WithholdingDto,
  type WithholdingRuleDto,
  type createWithholdingRuleBodySchema,
  type depositWithholdingsBodySchema,
  type updateWithholdingRuleBodySchema,
  type withholdingListQuerySchema,
  type withholdingRuleListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import { accountsByKey, ensureSystemAccounts } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import { payOut, usableAccount } from "../payments/cash-out";
import { supplierRefs } from "../purchasing/common";
import * as suppliersRepository from "../suppliers/suppliers.repository";
import { accountRefs } from "./assets.repository";
import * as repository from "./withholding.repository";
import type { WithholdingRow, WithholdingRuleRow } from "./withholding.repository";
import { sellerIdentity } from "../org/seller-identity";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

// Rules -----------------------------------------------------------------------------------------

async function ruleDtos(
  database: DbOrTx,
  rows: readonly WithholdingRuleRow[],
): Promise<WithholdingRuleDto[]> {
  const accounts = await accountRefs(
    database,
    rows.map((row) => row.payableAccountId),
  );
  return rows.map((row) => {
    const account = accounts.get(row.payableAccountId);
    if (!account) throw notFound("Withholding rule");
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      rateBp: row.rateBp,
      higherRateBp: row.higherRateBp,
      appliesTo: row.appliesTo as WithholdingAppliesTo,
      thresholdPaisa: row.thresholdPaisa,
      payableAccount: { id: account.id, code: account.code, name: account.name },
      validFrom: row.validFrom,
      validTo: row.validTo,
      isActive: row.isActive,
    };
  });
}

export async function listRules(
  _context: AuthedContext,
  query: z.output<typeof withholdingRuleListQuerySchema>,
): Promise<WithholdingRuleDto[]> {
  const rows = (await repository.listRules(db, query)).filter((row) =>
    query.supplierId ? appliesTo(row, query.supplierId) : true,
  );
  return ruleDtos(db, rows);
}

export async function getRule(_context: AuthedContext, id: string): Promise<WithholdingRuleDto> {
  const row = await repository.findRule(db, id);
  if (!row) throw notFound("Withholding rule");
  const [dto] = await ruleDtos(db, [row]);
  if (!dto) throw notFound("Withholding rule");
  return dto;
}

export async function createRule(
  context: AuthedContext,
  body: z.output<typeof createWithholdingRuleBodySchema>,
): Promise<{ rule: WithholdingRuleDto; created: boolean }> {
  const existing = await repository.findRule(db, body.id);
  if (existing) return { rule: await getRule(context, existing.id), created: false };
  await db.transaction(async (tx) => {
    let payableAccountId: string;
    if (body.payableAccountId === null) {
      await ensureSystemAccounts(tx);
      const key = body.type === "vds" ? "vds_payable" : "tds_payable";
      const account = (await accountsByKey(tx, [key])).get(key);
      if (!account) throw notFound("Account");
      payableAccountId = account.id;
    } else {
      const account = (await accountRefs(tx, [body.payableAccountId])).get(body.payableAccountId);
      if (!account || !account.isActive || account.type !== "liability") {
        throw invalid("payableAccountId", "Choose a liability account in use");
      }
      payableAccountId = account.id;
    }
    if (body.appliesTo.scope === "suppliers") {
      const found = await supplierRefs(tx, body.appliesTo.supplierIds);
      body.appliesTo.supplierIds.forEach((id, index) => {
        if (!found.has(id)) throw invalid(`appliesTo.supplierIds.${index}`, "No such supplier");
      });
    }
    await repository.insertRule(tx, {
      id: body.id,
      type: body.type,
      name: body.name,
      rateBp: body.rateBp,
      higherRateBp: body.higherRateBp,
      appliesTo: body.appliesTo,
      thresholdPaisa: body.thresholdPaisa,
      payableAccountId,
      validFrom: body.validFrom,
      validTo: body.validTo,
    });
    await audit.record(tx, context, {
      action: "withholding_rule.created",
      entityType: "withholding_rule",
      entityId: body.id,
      branchId: null,
      after: { ...body, payableAccountId },
    });
  });
  return { rule: await getRule(context, body.id), created: true };
}

/** Rates and scope are fixed once set (they are on certificates); a new rule replaces one. */
export async function updateRule(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateWithholdingRuleBodySchema>,
): Promise<WithholdingRuleDto> {
  const current = await repository.findRule(db, id);
  if (!current) throw notFound("Withholding rule");
  if (body.validTo && body.validTo < current.validFrom) {
    throw invalid("validTo", "Ends before it starts");
  }
  await db.transaction(async (tx) => {
    await repository.updateRule(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.validTo !== undefined ? { validTo: body.validTo } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    await audit.record(tx, context, {
      action: "withholding_rule.updated",
      entityType: "withholding_rule",
      entityId: id,
      branchId: null,
      before: { name: current.name, validTo: current.validTo, isActive: current.isActive },
      after: body,
    });
  });
  return getRule(context, id);
}

function appliesTo(rule: WithholdingRuleRow, supplierId: string): boolean {
  const scope = rule.appliesTo as WithholdingAppliesTo;
  return scope.scope === "all_suppliers" || scope.supplierIds.includes(supplierId);
}

// At payment ------------------------------------------------------------------------------------

export interface PlannedWithholding {
  readonly rule: WithholdingRuleRow;
  readonly rateBp: number;
  readonly amountPaisa: number;
}

/**
 * The withholdings a supplier payment takes, checked: switched on, each rule in force on the
 * day, for this supplier, at most one per type, the payment at or above the threshold.
 */
export async function planForPayment(
  tx: Tx,
  input: {
    readonly ruleIds: readonly string[];
    readonly supplierId: string;
    readonly branchId: string;
    readonly method: SupplierPaymentMethod;
    readonly amountPaisa: number;
    readonly businessDate: string;
  },
): Promise<PlannedWithholding[]> {
  if (input.ruleIds.length === 0) return [];
  if (!(await getSetting("purchasing.withholdingEnabled", undefined, tx))) {
    throw ruleError(
      BUSINESS_RULES.WITHHOLDING_NOT_APPLICABLE,
      "Withholding at source is switched off for this business",
      { field: "withholdingRuleIds" },
    );
  }
  const supplier = await suppliersRepository.findSupplier(tx, input.supplierId);
  if (!supplier) throw notFound("Supplier");
  const rules = await repository.rulesById(tx, input.ruleIds);
  const supplierHasPsr =
    supplier.psrValidUntil !== null && supplier.psrValidUntil >= input.businessDate;
  const psrMissing = await getSetting("purchasing.psrMissing", input.branchId, tx);
  const types = new Set<string>();
  return input.ruleIds.map((id, index) => {
    const rule = rules.find((row) => row.id === id);
    const refuse = (message: string): never => {
      throw ruleError(BUSINESS_RULES.WITHHOLDING_NOT_APPLICABLE, message, {
        field: `withholdingRuleIds.${index}`,
      });
    };
    if (!rule || !rule.isActive) return refuse("That withholding rule is not in use");
    if (
      rule.validFrom > input.businessDate ||
      (rule.validTo !== null && rule.validTo < input.businessDate)
    ) {
      return refuse(`${rule.name} is not in force on ${input.businessDate}`);
    }
    if (!appliesTo(rule, supplier.id))
      return refuse(`${rule.name} does not apply to ${supplier.name}`);
    if (types.has(rule.type)) return refuse(`Only one ${rule.type.toUpperCase()} rule per payment`);
    types.add(rule.type);
    if (input.amountPaisa < rule.thresholdPaisa) {
      return refuse(`${rule.name} starts at ${formatBDT(paisa(rule.thresholdPaisa))}`);
    }
    // FIN-18 (D-159, Q-FIN18): a TDS payment to a supplier without a PSR may be refused outright.
    if (rule.type === "tds" && !supplierHasPsr && psrMissing === "block") {
      throw ruleError(
        BUSINESS_RULES.PSR_REQUIRED,
        `${supplier.name} has no proof of return submission (PSR) covering ${input.businessDate}; record it on the supplier first`,
        { field: `withholdingRuleIds.${index}`, supplierId: supplier.id },
      );
    }
    const rateBp = withholdingRateBp(rule, {
      supplierHasBin: Boolean(supplier.bin),
      supplierHasTin: Boolean(supplier.tin),
      viaBank: input.method !== "cash",
      // FIN-18: TDS needs a PSR covering the payment date, else the higher rate applies.
      supplierHasPsr,
    });
    return { rule, rateBp, amountPaisa: percentOf(paisa(input.amountPaisa), rateBp) };
  });
}

/** Records the planned withholdings of a payment, each with its certificate number. */
export async function recordForPayment(
  tx: Tx,
  context: RequestContext & { readonly actor: { readonly id: string } },
  payment: {
    readonly id: string;
    readonly supplierId: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly amountPaisa: number;
  },
  planned: readonly PlannedWithholding[],
): Promise<void> {
  for (const line of planned) {
    const certificateNo = await issueNumber(tx, {
      branchId: payment.branchId,
      docType: line.rule.type === "vds" ? "vds_certificate" : "tds_certificate",
      businessDate: payment.businessDate,
    });
    await repository.insertWithholding(tx, {
      id: newId(),
      type: line.rule.type,
      ruleId: line.rule.id,
      supplierId: payment.supplierId,
      supplierPaymentId: payment.id,
      branchId: payment.branchId,
      businessDate: payment.businessDate,
      basePaisa: payment.amountPaisa,
      rateBp: line.rateBp,
      amountPaisa: line.amountPaisa,
      certificateNo,
      depositDueOn: withholdingDepositDue(payment.businessDate),
      createdBy: context.actor.id,
    });
  }
}

/** A payment's withheld total, and whether any of it has been deposited. */
export async function ofPayment(database: DbOrTx, paymentId: string) {
  const rows = await repository.ofPayment(database, paymentId);
  return {
    rows,
    withheldPaisa: addPaisa(paisa(0), ...rows.map((row) => paisa(row.amountPaisa))),
    deposited: rows.some((row) => row.depositedOn !== null),
  };
}

// Listing, deposits, certificates ---------------------------------------------------------------

async function dtos(database: DbOrTx, rows: readonly WithholdingRow[]): Promise<WithholdingDto[]> {
  const today = businessDateOf(new Date());
  const [rules, suppliers, branches, payments] = await Promise.all([
    repository.rulesById(
      database,
      rows.map((row) => row.ruleId),
    ),
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.paymentNumbers(
      database,
      rows.map((row) => row.supplierPaymentId),
    ),
  ]);
  return rows.map((row) => {
    const rule = rules.find((candidate) => candidate.id === row.ruleId);
    const supplier = suppliers.get(row.supplierId);
    const branch = branches.get(row.branchId);
    if (!rule || !supplier || !branch) throw notFound("Withholding");
    const paymentNumber = row.supplierPaymentId ? payments.get(row.supplierPaymentId) : undefined;
    return {
      id: row.id,
      type: row.type,
      rule: { id: rule.id, name: rule.name },
      supplier,
      branch,
      supplierPayment:
        row.supplierPaymentId && paymentNumber
          ? { id: row.supplierPaymentId, number: paymentNumber }
          : null,
      businessDate: row.businessDate,
      basePaisa: row.basePaisa,
      rateBp: row.rateBp,
      amountPaisa: row.amountPaisa,
      certificateNo: row.certificateNo,
      depositDueOn: row.depositDueOn,
      depositedOn: row.depositedOn,
      challanNo: row.challanNo,
      overdue: row.depositedOn === null && row.voidedAt === null && row.depositDueOn < today,
      voided: row.voidedAt !== null,
    };
  });
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof withholdingListQuerySchema>,
): Promise<{ rows: WithholdingDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listWithholdings(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

async function loadVisible(context: AuthedContext, id: string): Promise<WithholdingRow> {
  const row = await repository.findWithholding(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Withholding");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<WithholdingDto> {
  const [dto] = await dtos(db, [await loadVisible(context, id)]);
  if (!dto) throw notFound("Withholding");
  return dto;
}

/** Records one treasury deposit (challan) for withholdings of one type, paid from a bank. */
export async function deposit(
  context: AuthedContext,
  body: z.output<typeof depositWithholdingsBodySchema>,
): Promise<WithholdingDto[]> {
  const today = businessDateOf(new Date());
  const depositedOn = body.depositedOn ?? today;
  if (depositedOn > today) throw invalid("depositedOn", "It cannot be dated in the future");
  await db.transaction(async (tx) => {
    const rows = await repository.lockMany(tx, body.withholdingIds);
    if (rows.length !== new Set(body.withholdingIds).size) throw notFound("Withholding");
    const first = rows[0];
    if (!first) throw notFound("Withholding");
    for (const row of rows) {
      assertBranchInScope(context, row.branchId);
      if (row.voidedAt) throw invalid("withholdingIds", "A voided withholding is not deposited");
      if (row.depositedOn) {
        throw invalid("withholdingIds", `${row.certificateNo ?? "One"} is already deposited`);
      }
      if (row.type !== first.type || row.branchId !== first.branchId) {
        throw invalid("withholdingIds", "One challan covers one type at one branch");
      }
      if (row.businessDate > depositedOn) {
        throw invalid("depositedOn", "Before one of the deductions");
      }
    }
    const account = await usableAccount(tx, body.cashAccountId, first.branchId, {
      allowTill: false,
    });
    const total = addPaisa(paisa(0), ...rows.map((row) => paisa(row.amountPaisa)));
    await payOut(tx, {
      account,
      branchId: first.branchId,
      amountPaisa: total,
      actorId: context.actor.id,
      refType: "withholding_deposit",
      refId: first.id,
      reason: `${first.type.toUpperCase()} deposit, challan ${body.challanNo}`,
    });
    const rules = await repository.rulesById(
      tx,
      rows.map((row) => row.ruleId),
    );
    const byAccount = new Map<string, number>();
    for (const row of rows) {
      const rule = rules.find((candidate) => candidate.id === row.ruleId);
      if (!rule) throw notFound("Withholding rule");
      byAccount.set(
        rule.payableAccountId,
        addPaisa(paisa(byAccount.get(rule.payableAccountId) ?? 0), paisa(row.amountPaisa)),
      );
    }
    await posting.post(tx, context, {
      sourceType: "withholding_deposit",
      sourceId: newId(),
      businessDate: depositedOn,
      branchId: first.branchId,
      memo: `${first.type.toUpperCase()} deposit, challan ${body.challanNo}`,
      lines: [
        ...[...byAccount].map(([id, amount]) => ({ account: { id }, debitPaisa: amount })),
        { account: { id: account.ledgerAccountId }, creditPaisa: total },
      ],
    });
    await repository.markDeposited(tx, body.withholdingIds, {
      depositedOn,
      challanNo: body.challanNo,
    });
    await audit.record(tx, context, {
      action: "withholding.deposited",
      entityType: "withholding",
      entityId: first.id,
      branchId: first.branchId,
      after: { ...body, depositedOn, totalPaisa: total },
    });
  });
  const rows = await repository.byIds(db, body.withholdingIds);
  return dtos(db, rows);
}

/** The deduction certificate (Mushak-6.6 for VDS) as a PDF. */
export async function certificatePdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  return certificatePdfOf(await get(context, id));
}

/** SUP-10: a supplier's own certificate (the caller has checked it is theirs). */
export async function supplierCertificatePdf(
  supplierId: string,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  const row = await repository.findWithholding(db, id);
  if (!row || row.supplierId !== supplierId) throw notFound("Certificate");
  const [dto] = await dtos(db, [row]);
  if (!dto) throw notFound("Certificate");
  return certificatePdfOf(dto);
}

async function certificatePdfOf(dto: WithholdingDto): Promise<{ bytes: Buffer; fileName: string }> {
  // ORG-13: the withholding entity is the legal entity of the paying branch.
  const identity = await sellerIdentity(db, dto.branch.id);
  const business = {
    name: identity.legalName ?? identity.name,
    bin: identity.bin,
    address: identity.address,
  };
  if (dto.voided) throw invalid("id", "A voided withholding has no certificate");
  const supplier = await suppliersRepository.findSupplier(db, dto.supplier.id);
  const vds = dto.type === "vds";
  const title = vds ? "Mushak-6.6 · VAT deduction certificate" : "Tax deduction certificate";
  const layout = new PdfLayout(title, business.name);
  layout.header({
    businessName: business.name,
    businessLines: [business.bin ? `BIN ${business.bin}` : null, business.address],
    title,
    subtitleLines: [`No. ${dto.certificateNo ?? ""}`, `Date ${dto.businessDate}`],
  });
  layout.blocks([
    {
      label: "Deducted by (withholding entity)",
      lines: [business.name, business.bin ? `BIN ${business.bin}` : null, dto.branch.name],
    },
    {
      label: "Deducted from (supplier)",
      lines: [
        dto.supplier.name,
        supplier?.bin ? `BIN ${supplier.bin}` : null,
        supplier?.tin ? `TIN ${supplier.tin}` : null,
      ],
    },
  ]);
  layout.pairs([
    ["Payment", dto.supplierPayment?.number ?? "—"],
    ["Amount paid (base)", formatBDT(paisa(dto.basePaisa))],
    ["Rate", `${(dto.rateBp / 100).toFixed(2)} %`],
    [vds ? "VAT deducted" : "Tax deducted", formatBDT(paisa(dto.amountPaisa))],
    ["Deposit due by", dto.depositDueOn],
    [
      "Deposited on / challan",
      dto.depositedOn ? `${dto.depositedOn} · ${dto.challanNo ?? ""}` : "Not yet",
    ],
  ]);
  layout.signatures(["Authorised signature"]);
  const bytes = await layout.finish(`${title} · ${dto.certificateNo ?? ""}`);
  return { bytes, fileName: `${dto.certificateNo ?? "certificate"}.pdf` };
}
