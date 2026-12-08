/**
 * Suppliers (PUR-01, PAY-10): company-wide master data with payout accounts. What is owed to a
 * supplier lives in the supplier ledger; this module only asks the ledger service to post the
 * opening balance.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  paisa,
  subtractPaisa,
  type addSupplierAccountBodySchema,
  type createSupplierBodySchema,
  type SupplierAccountDto,
  type SupplierAccountInput,
  type SupplierDto,
  type SupplierListItemDto,
  type supplierListQuerySchema,
  type updateSupplierAccountBodySchema,
  type updateSupplierBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import {
  AppError,
  conflictError,
  duplicateError,
  forbidden,
  notFound,
  ruleError,
} from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import * as consignment from "../procurement/consignment.repository";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as ledgerRepository from "./supplier-ledger.repository";
import * as supplierLedger from "./supplier-ledger.service";
import * as suppliersRepository from "./suppliers.repository";
import type { SupplierAccountRow, SupplierRow } from "./suppliers.repository";

type CreateSupplierInput = z.output<typeof createSupplierBodySchema>;
type UpdateSupplierInput = z.output<typeof updateSupplierBodySchema>;
type SupplierListInput = z.output<typeof supplierListQuerySchema>;
type AddAccountInput = z.output<typeof addSupplierAccountBodySchema>;
type UpdateAccountInput = z.output<typeof updateSupplierAccountBodySchema>;

/** The balance is shown only to people who may see supplier payments and ledgers. */
function seesBalance(context: AuthedContext): boolean {
  return context.actor.permissions.has("supplier_payment.view");
}

function toListItem(row: SupplierRow, balancePaisa: number | undefined): SupplierListItemDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    contactPerson: row.contactPerson,
    phone: row.phone,
    paymentTermsDays: row.paymentTermsDays,
    isActive: row.isActive,
    isConsignment: row.isConsignment,
    ...(balancePaisa !== undefined ? { balancePaisa } : {}),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAccountDto(row: SupplierAccountRow): SupplierAccountDto {
  return {
    id: row.id,
    type: row.type,
    provider: row.provider,
    accountName: row.accountName,
    accountNo: row.accountNo,
    branchName: row.branchName,
    routingNo: row.routingNo,
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

function toDto(
  row: SupplierRow,
  accounts: readonly SupplierAccountRow[],
  balancePaisa: number | undefined,
): SupplierDto {
  return {
    ...toListItem(row, balancePaisa),
    legalName: row.legalName,
    email: row.email,
    address: row.address,
    bin: row.bin,
    tin: row.tin,
    tradeLicenceNo: row.tradeLicenceNo,
    psrValidUntil: row.psrValidUntil,
    tradeLicenceExpiresOn: row.tradeLicenceExpiresOn,
    bfsaRegNo: row.bfsaRegNo,
    bfsaExpiresOn: row.bfsaExpiresOn,
    bstiLicenceNo: row.bstiLicenceNo,
    bstiExpiresOn: row.bstiExpiresOn,
    drugLicenceNo: row.drugLicenceNo,
    drugLicenceExpiresOn: row.drugLicenceExpiresOn,
    notes: row.notes,
    portalShowStock: row.portalShowStock,
    portalShareForecast: row.portalShareForecast,
    consignmentShrinkageBearer:
      row.consignmentShrinkageBearer === "supplier" || row.consignmentShrinkageBearer === "shared"
        ? row.consignmentShrinkageBearer
        : "store",
    consignmentSupplierShareBp: row.consignmentSupplierShareBp,
    accounts: accounts.map(toAccountDto),
    createdAt: row.createdAt.toISOString(),
  };
}

function snapshot(row: SupplierRow) {
  return {
    code: row.code,
    name: row.name,
    legalName: row.legalName,
    contactPerson: row.contactPerson,
    phone: row.phone,
    email: row.email,
    address: row.address,
    bin: row.bin,
    tin: row.tin,
    tradeLicenceNo: row.tradeLicenceNo,
    psrValidUntil: row.psrValidUntil,
    tradeLicenceExpiresOn: row.tradeLicenceExpiresOn,
    bfsaRegNo: row.bfsaRegNo,
    bfsaExpiresOn: row.bfsaExpiresOn,
    bstiLicenceNo: row.bstiLicenceNo,
    bstiExpiresOn: row.bstiExpiresOn,
    drugLicenceNo: row.drugLicenceNo,
    drugLicenceExpiresOn: row.drugLicenceExpiresOn,
    paymentTermsDays: row.paymentTermsDays,
    notes: row.notes,
    portalShowStock: row.portalShowStock,
    portalShareForecast: row.portalShareForecast,
    isConsignment: row.isConsignment,
    isActive: row.isActive,
  };
}

/** Account numbers are sensitive: the audit log keeps only the last four digits. */
function accountSnapshot(row: SupplierAccountRow) {
  return {
    accountId: row.id,
    type: row.type,
    provider: row.provider,
    branchName: row.branchName,
    accountName: row.accountName,
    accountNoLast4: row.accountNo.slice(-4),
    routingNo: row.routingNo,
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

function accountValues(input: SupplierAccountInput) {
  return input.type === "bank"
    ? {
        type: input.type,
        provider: input.bankName,
        branchName: input.branchName,
        accountName: input.accountName,
        accountNo: input.accountNo,
        routingNo: input.routingNo,
      }
    : {
        type: input.type,
        provider: input.provider,
        branchName: null,
        accountName: input.accountName,
        accountNo: input.accountNo,
        routingNo: null,
      };
}

function accountKey(values: { type: string; provider: string; accountNo: string }): string {
  return `${values.type}|${values.provider}|${values.accountNo}`;
}

export async function list(
  context: AuthedContext,
  query: SupplierListInput,
): Promise<{ rows: SupplierListItemDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await suppliersRepository.listSuppliers(db, filters, { page, pageSize, sort });
  const balances = seesBalance(context)
    ? await ledgerRepository.visibleBalances(
        db,
        result.rows.map((row) => row.id),
        context.actor.branchIds,
      )
    : undefined;
  return {
    rows: result.rows.map((row) =>
      toListItem(row, balances ? (balances.get(row.id) ?? 0) : undefined),
    ),
    total: result.total,
  };
}

export async function get(context: AuthedContext, id: string): Promise<SupplierDto> {
  const row = await suppliersRepository.findSupplier(db, id);
  if (!row) throw notFound("Supplier");
  const [accounts, balances] = await Promise.all([
    suppliersRepository.listAccounts(db, id),
    seesBalance(context)
      ? ledgerRepository.visibleBalances(db, [id], context.actor.branchIds)
      : undefined,
  ]);
  return toDto(row, accounts, balances ? (balances.get(id) ?? 0) : undefined);
}

/** An existing, active supplier a new document may name (`SUPPLIER_INACTIVE` otherwise). */
export async function requireActiveSupplier(database: DbOrTx, id: string): Promise<SupplierRow> {
  const row = await suppliersRepository.findSupplier(database, id);
  if (!row) throw notFound("Supplier");
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.SUPPLIER_INACTIVE, `Supplier ${row.code} is deactivated`, {
      supplierId: row.id,
    });
  }
  return row;
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "suppliers_code_uq")) {
    throw duplicateError("code", "Another supplier already uses this code");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "supplier_accounts_account_uq")) {
    throw duplicateError("accountNo", "This supplier already has this account");
  }
  throw error;
}

function formatGeneratedCode(number: number): string {
  return `S${String(number).padStart(5, "0")}`;
}

function assertDistinctAccounts(accounts: readonly SupplierAccountInput[]): void {
  const seen = new Set<string>();
  accounts.forEach((account, index) => {
    const key = accountKey(accountValues(account));
    if (seen.has(key)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: `accounts.${index}.accountNo`, message: "This account is listed twice" },
      ]);
    }
    seen.add(key);
  });
}

async function postOpeningBalance(
  tx: Tx,
  context: AuthedContext,
  supplierId: string,
  openingBalancePaisa: CreateSupplierInput["openingBalancePaisa"],
  businessDate: string,
): Promise<void> {
  if (openingBalancePaisa === 0) return;
  // Positive: we owe the supplier (credit). Negative: the supplier owes us (debit).
  const amount =
    openingBalancePaisa > 0
      ? { creditPaisa: openingBalancePaisa }
      : { debitPaisa: subtractPaisa(paisa(0), openingBalancePaisa) };
  await supplierLedger.post(tx, context, {
    supplierId,
    branchId: null,
    businessDate,
    type: "opening",
    refType: "supplier",
    refId: supplierId,
    note: "Opening balance",
    ...amount,
  });
  // ACC-02: what the shop owed (or was owed) before the system, against the owner's capital.
  const value = "creditPaisa" in amount ? amount.creditPaisa : amount.debitPaisa;
  await posting.post(tx, context, {
    sourceType: "supplier_opening",
    sourceId: supplierId,
    businessDate,
    branchId: null,
    memo: "Supplier opening balance",
    lines:
      "creditPaisa" in amount
        ? [
            { account: "capital", debitPaisa: value },
            { account: "accounts_payable", creditPaisa: value },
          ]
        : [
            { account: "accounts_payable", debitPaisa: value },
            { account: "capital", creditPaisa: value },
          ],
  });
}

/**
 * Creates a supplier with its payout accounts and opening balance (PUR-01). Idempotent on `id`.
 * Without a code the next `S00012`-style code is taken.
 */
export async function create(
  context: AuthedContext,
  body: CreateSupplierInput,
): Promise<{ supplier: SupplierDto; created: boolean }> {
  // SUP-06, SUP-18 (D-211): sharing with the supplier is decided by `supplier.portal.manage`.
  if (
    (body.portalShowStock || body.portalShareForecast) &&
    !context.actor.permissions.has("supplier.portal.manage")
  ) {
    throw forbidden("Sharing with the supplier in the portal needs supplier.portal.manage");
  }
  const existing = await suppliersRepository.findSupplier(db, body.id);
  if (existing) {
    if (existing.name !== body.name || (body.code !== undefined && existing.code !== body.code)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different supplier already has this id");
    }
    return { supplier: await get(context, existing.id), created: false };
  }

  assertMayChangeConsignment(
    context,
    body.isConsignment || body.consignmentShrinkageBearer !== "store" ? true : undefined,
  );
  const today = businessDateOf(new Date());
  const openingDate = body.openingBalanceDate ?? today;
  if (openingDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "openingBalanceDate", message: "The opening balance cannot be dated in the future" },
    ]);
  }
  assertDistinctAccounts(body.accounts);
  if (body.code !== undefined && (await suppliersRepository.isCodeTaken(db, body.code))) {
    throw duplicateError("code", "Another supplier already uses this code");
  }

  const { id, code, openingBalancePaisa, accounts } = body;
  const fields = {
    name: body.name,
    legalName: body.legalName,
    contactPerson: body.contactPerson,
    phone: body.phone,
    email: body.email,
    address: body.address,
    bin: body.bin,
    tin: body.tin,
    tradeLicenceNo: body.tradeLicenceNo,
    psrValidUntil: body.psrValidUntil,
    tradeLicenceExpiresOn: body.tradeLicenceExpiresOn,
    bfsaRegNo: body.bfsaRegNo,
    bfsaExpiresOn: body.bfsaExpiresOn,
    bstiLicenceNo: body.bstiLicenceNo,
    bstiExpiresOn: body.bstiExpiresOn,
    drugLicenceNo: body.drugLicenceNo,
    drugLicenceExpiresOn: body.drugLicenceExpiresOn,
    paymentTermsDays: body.paymentTermsDays,
    notes: body.notes,
    portalShowStock: body.portalShowStock,
    portalShareForecast: body.portalShareForecast,
    isConsignment: body.isConsignment,
    consignmentShrinkageBearer: body.consignmentShrinkageBearer,
    consignmentSupplierShareBp:
      body.consignmentShrinkageBearer === "shared" ? body.consignmentSupplierShareBp : 0,
  };
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const stamp = {
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      };
      const row = await suppliersRepository.insertSupplier(tx, {
        ...fields,
        id,
        code:
          code ?? formatGeneratedCode((await suppliersRepository.lockAndReadMaxCodeNumber(tx)) + 1),
        ...stamp,
      });
      // Exactly one default among the accounts: the one flagged, otherwise the first.
      const defaultIndex = Math.max(
        0,
        accounts.findIndex((account) => account.isDefault),
      );
      const accountRows = await suppliersRepository.insertAccounts(
        tx,
        accounts.map((account, index) => ({
          ...accountValues(account),
          id: newId(),
          supplierId: id,
          isDefault: index === defaultIndex,
          ...stamp,
        })),
      );
      await postOpeningBalance(tx, context, id, openingBalancePaisa, openingDate);
      await audit.record(tx, context, {
        action: "supplier.created",
        entityType: "supplier",
        entityId: id,
        branchId: null,
        after: {
          ...snapshot(row),
          accounts: accountRows.map(accountSnapshot),
          openingBalancePaisa,
          ...(openingBalancePaisa !== 0 ? { openingBalanceDate: openingDate } : {}),
        },
      });
    });
  } catch (error) {
    // The same create sent twice at once: the second insert finds the first one's row.
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "suppliers_pkey")) {
      return { supplier: await get(context, id), created: false };
    }
    mapUniqueViolation(error);
  }
  return { supplier: await get(context, id), created: true };
}

function assertFresh(updatedAt: Date, ifUnmodifiedSince: string | undefined, what: string): void {
  if (ifUnmodifiedSince && updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      `Someone else changed this ${what}. Reload and try again.`,
    );
  }
}

async function lockSupplier(tx: Tx, id: string): Promise<SupplierRow> {
  const row = await suppliersRepository.lockSupplier(tx, id);
  if (!row) throw notFound("Supplier");
  return row;
}

/** SRM-09: only `consignment.manage` marks a supplier as consignment or takes the mark off. */
function assertMayChangeConsignment(context: AuthedContext, value: boolean | undefined): void {
  if (value !== undefined && !context.actor.permissions.has("consignment.manage")) {
    throw forbidden("Changing consignment supply needs consignment.manage");
  }
}

/** Edits the master data. The code never changes: documents and the supplier's papers carry it. */
export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateSupplierInput,
): Promise<SupplierDto> {
  // SUP-06: what a supplier sees in the portal is decided by `supplier.portal.manage`.
  if (
    (body.portalShowStock !== undefined || body.portalShareForecast !== undefined) &&
    !context.actor.permissions.has("supplier.portal.manage")
  ) {
    throw forbidden("Changing what the supplier sees in the portal needs supplier.portal.manage");
  }
  assertMayChangeConsignment(
    context,
    body.isConsignment ??
      (body.consignmentShrinkageBearer !== undefined ||
      body.consignmentSupplierShareBp !== undefined
        ? true
        : undefined),
  );
  await db.transaction(async (tx) => {
    const current = await lockSupplier(tx, id);
    // D-159 (Q-SRM2): a shared loss needs the supplier's share; otherwise it is 0.
    const bearer = body.consignmentShrinkageBearer ?? current.consignmentShrinkageBearer;
    const share = body.consignmentSupplierShareBp ?? current.consignmentSupplierShareBp;
    if (bearer === "shared" && (share <= 0 || share >= 10_000)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        {
          path: "consignmentSupplierShareBp",
          message: "Give the supplier's share (between 0 and 100 %)",
        },
      ]);
    }
    if (bearer !== "shared" && body.consignmentShrinkageBearer !== undefined) {
      body = { ...body, consignmentSupplierShareBp: 0 };
    }
    assertFresh(current.updatedAt, body.ifUnmodifiedSince, "supplier");
    // SRM-09: a supplier stays on consignment while its goods are held or sales are unsettled.
    if (current.isConsignment && body.isConsignment === false) {
      const open = await consignment.openPosition(tx, id);
      if (open.onHandMilli > 0 || open.unsettledMovements > 0) {
        throw ruleError(
          BUSINESS_RULES.CONSIGNMENT_OPEN,
          `${current.name} still has consignment goods held or sales not settled`,
          open,
        );
      }
    }
    const updated = await suppliersRepository.updateSupplier(tx, id, {
      ...changesOf(body),
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "supplier.updated",
      entityType: "supplier",
      entityId: id,
      branchId: null,
      before: snapshot(current),
      after: snapshot(updated),
    });
  });
  return get(context, id);
}

/**
 * Deactivating keeps the supplier, its ledger and its open documents; new orders and receipts
 * refuse it (`SUPPLIER_INACTIVE`).
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<SupplierDto> {
  await db.transaction(async (tx) => {
    const current = await lockSupplier(tx, id);
    if (current.isActive === isActive) return;
    await suppliersRepository.updateSupplier(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "supplier.activated" : "supplier.deactivated",
      entityType: "supplier",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}

// ---------------------------------------------------------------------------------------------
// Payout accounts (PAY-10)

function ownAccount(
  accounts: readonly SupplierAccountRow[],
  accountId: string,
): SupplierAccountRow {
  const account = accounts.find((row) => row.id === accountId);
  if (!account) throw notFound("Supplier account");
  return account;
}

/**
 * Adds a payout account. Idempotent on `id`. The supplier's first active account becomes the
 * default; a new default replaces the previous one in the same transaction.
 */
export async function addAccount(
  context: AuthedContext,
  supplierId: string,
  body: AddAccountInput,
): Promise<{ supplier: SupplierDto; created: boolean }> {
  const { id, isDefault, ...input } = body;
  const values = accountValues({ ...input, isDefault });
  let created = false;
  try {
    await db.transaction(async (tx) => {
      await lockSupplier(tx, supplierId);
      const existing = await suppliersRepository.findAccount(tx, id);
      if (existing) {
        if (existing.supplierId !== supplierId || accountKey(existing) !== accountKey(values)) {
          throw conflictError(
            CONFLICT_REASONS.ID_MISMATCH,
            "A different account already has this id",
          );
        }
        return;
      }
      const active = (await suppliersRepository.listAccounts(tx, supplierId)).filter(
        (row) => row.isActive,
      );
      if (active.some((row) => accountKey(row) === accountKey(values))) {
        throw duplicateError("accountNo", "This supplier already has this account");
      }
      const now = new Date();
      const makeDefault = isDefault || !active.some((row) => row.isDefault);
      if (makeDefault) {
        await suppliersRepository.clearDefaultAccount(tx, supplierId, {
          updatedAt: now,
          updatedBy: context.actor.id,
        });
      }
      const [row] = await suppliersRepository.insertAccounts(tx, [
        {
          ...values,
          id,
          supplierId,
          isDefault: makeDefault,
          createdAt: now,
          updatedAt: now,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        },
      ]);
      if (!row) throw new Error("supplier account insert returned nothing");
      await audit.record(tx, context, {
        action: "supplier.account_added",
        entityType: "supplier",
        entityId: supplierId,
        branchId: null,
        after: accountSnapshot(row),
      });
      created = true;
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { supplier: await get(context, supplierId), created };
}

/** Renames an account or makes it the default. The number itself never changes: add a new account. */
export async function updateAccount(
  context: AuthedContext,
  supplierId: string,
  accountId: string,
  body: UpdateAccountInput,
): Promise<SupplierDto> {
  await db.transaction(async (tx) => {
    await lockSupplier(tx, supplierId);
    const current = ownAccount(await suppliersRepository.listAccounts(tx, supplierId), accountId);
    assertFresh(current.updatedAt, body.ifUnmodifiedSince, "account");
    if (!current.isActive) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This account has been removed");
    }
    if (body.branchName !== undefined && current.type !== "bank") {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "branchName", message: "Only a bank account has a branch" },
      ]);
    }
    const stamp = { updatedAt: new Date(), updatedBy: context.actor.id };
    if (body.isDefault && !current.isDefault) {
      await suppliersRepository.clearDefaultAccount(tx, supplierId, stamp);
    }
    const updated = await suppliersRepository.updateAccount(tx, accountId, {
      ...changesOf(body),
      ...stamp,
    });
    await audit.record(tx, context, {
      action: "supplier.account_updated",
      entityType: "supplier",
      entityId: supplierId,
      branchId: null,
      before: accountSnapshot(current),
      after: accountSnapshot(updated),
    });
  });
  return get(context, supplierId);
}

/**
 * Removes a payout account (kept, inactive, for the payments already made to it). When it was
 * the default, the oldest remaining account takes over.
 */
export async function deactivateAccount(
  context: AuthedContext,
  supplierId: string,
  accountId: string,
): Promise<SupplierDto> {
  await db.transaction(async (tx) => {
    await lockSupplier(tx, supplierId);
    const accounts = await suppliersRepository.listAccounts(tx, supplierId);
    const current = ownAccount(accounts, accountId);
    if (!current.isActive) return;
    const stamp = { updatedAt: new Date(), updatedBy: context.actor.id };
    const updated = await suppliersRepository.updateAccount(tx, accountId, {
      isActive: false,
      isDefault: false,
      ...stamp,
    });
    const successor = current.isDefault
      ? accounts
          .filter((row) => row.isActive && row.id !== accountId)
          .sort(
            (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
          )[0]
      : undefined;
    if (successor) {
      await suppliersRepository.updateAccount(tx, successor.id, { isDefault: true, ...stamp });
    }
    await audit.record(tx, context, {
      action: "supplier.account_removed",
      entityType: "supplier",
      entityId: supplierId,
      branchId: null,
      before: accountSnapshot(current),
      after: {
        ...accountSnapshot(updated),
        ...(successor ? { newDefaultAccountId: successor.id } : {}),
      },
    });
  });
  return get(context, supplierId);
}
