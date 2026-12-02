/**
 * ACC-03/08: expenses, salaries and staff advances, and recurring expenses. An expense debits its
 * category's expense account (a staff advance debits "Advances to staff") and credits the cash
 * account it was paid from; till cash leaves through the payer's open drawer. Expenses are never
 * edited: a reversal posts the opposite entry today and puts till cash back.
 */
import {
  addBusinessDays,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  DEFAULT_EXPENSE_CATEGORIES,
  recurringDueDates,
  type ExpenseCategoryDto,
  type ExpenseDto,
  type GenerateRecurringResultDto,
  type RecurringExpenseDto,
  type SortSpec,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import { ensureSystemAccounts } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import { findCostCentre } from "../finance/budgets.repository";
import { assertUsableCostCentre } from "../finance/budgets.service";
import * as audit from "../audit/audit.service";
import { attachToOwner, fileRef, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, isBranchVisible, resolveBranchId } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import * as cashRepository from "../payments/cash-accounts.repository";
import { payBack, payOut, usableAccount } from "../payments/cash-out";
import { listBranchScope } from "../purchasing/common";
import * as expensesRepository from "./expenses.repository";
import type { ExpenseView, RecurringView } from "./expenses.repository";

const OWNER_TYPE = "expense";

// ---------------------------------------------------------------------------------------------
// Categories

/** The default categories exist from the first time categories are used. */
async function ensureDefaultCategories(): Promise<void> {
  if ((await expensesRepository.countCategories(db)) > 0) return;
  await db.transaction(async (tx) => {
    await ensureSystemAccounts(tx);
    const keyed = new Map(
      (
        await expensesRepository.accountsByKeys(
          tx,
          DEFAULT_EXPENSE_CATEGORIES.map((category) => category.systemKey),
        )
      ).map((row) => [row.key, row.id]),
    );
    await expensesRepository.insertCategories(
      tx,
      DEFAULT_EXPENSE_CATEGORIES.flatMap((category) => {
        const accountId = keyed.get(category.systemKey);
        return accountId ? [{ id: newId(), name: category.name, accountId }] : [];
      }),
    );
  });
}

export async function listCategories(_context: AuthedContext): Promise<ExpenseCategoryDto[]> {
  await ensureDefaultCategories();
  return (await expensesRepository.listCategories(db)).map(({ category, account }) => ({
    id: category.id,
    name: category.name,
    account,
    isActive: category.isActive,
  }));
}

async function expenseAccount(database: Tx, accountId: string) {
  const account = await expensesRepository.findLedgerAccount(database, accountId);
  if (!account) throw notFound("Account");
  if (account.type !== "expense" || !account.isActive) {
    throw ruleError(BUSINESS_RULES.EXPENSE_CATEGORY_INVALID, "Choose an expense account in use", {
      field: "accountId",
    });
  }
  return account;
}

function duplicateCategory(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "expense_categories_name_uq")) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another category has this name", {
      field: "name",
    });
  }
  throw error;
}

export async function createCategory(
  context: AuthedContext,
  body: { readonly id: string; readonly name: string; readonly accountId: string },
): Promise<{ category: ExpenseCategoryDto; created: boolean }> {
  const existing = await expensesRepository.findCategory(db, body.id);
  if (!existing) {
    await db
      .transaction(async (tx) => {
        await expenseAccount(tx, body.accountId);
        await expensesRepository.insertCategory(tx, body);
        await audit.record(tx, context, {
          action: "expense_category.created",
          entityType: "expense_category",
          entityId: body.id,
          branchId: null,
          after: body,
        });
      })
      .catch(duplicateCategory);
  } else if (existing.category.name !== body.name) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different category has this id");
  }
  const row = await expensesRepository.findCategory(db, body.id);
  if (!row) throw notFound("Expense category");
  return {
    category: {
      id: row.category.id,
      name: row.category.name,
      account: { id: row.account.id, code: row.account.code, name: row.account.name },
      isActive: row.category.isActive,
    },
    created: !existing,
  };
}

export async function updateCategory(
  context: AuthedContext,
  id: string,
  body: {
    readonly name?: string | undefined;
    readonly accountId?: string | undefined;
    readonly isActive?: boolean | undefined;
  },
): Promise<ExpenseCategoryDto> {
  const current = await expensesRepository.findCategory(db, id);
  if (!current) throw notFound("Expense category");
  await db
    .transaction(async (tx) => {
      if (body.accountId) await expenseAccount(tx, body.accountId);
      const changes = {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      };
      await expensesRepository.updateCategory(tx, id, { ...changes, updatedAt: new Date() });
      await audit.record(tx, context, {
        action: "expense_category.updated",
        entityType: "expense_category",
        entityId: id,
        branchId: null,
        before: {
          name: current.category.name,
          accountId: current.category.accountId,
          isActive: current.category.isActive,
        },
        after: changes,
      });
    })
    .catch(duplicateCategory);
  const row = await expensesRepository.findCategory(db, id);
  if (!row) throw notFound("Expense category");
  return {
    id: row.category.id,
    name: row.category.name,
    account: { id: row.account.id, code: row.account.code, name: row.account.name },
    isActive: row.category.isActive,
  };
}

// ---------------------------------------------------------------------------------------------
// Expenses

async function costCentreRef(id: string | null) {
  if (!id) return null;
  const row = await findCostCentre(db, id);
  return row ? { id: row.id, code: row.code, name: row.name } : null;
}

async function toDto(view: ExpenseView): Promise<ExpenseDto> {
  const { expense } = view;
  return {
    id: expense.id,
    number: expense.number,
    branch: view.branch,
    kind: expense.kind,
    category: view.category,
    businessDate: expense.businessDate,
    amountPaisa: expense.amountPaisa,
    cashAccount: view.cashAccount,
    payee: expense.payee,
    staff: expense.staffUserId ? { id: expense.staffUserId, name: view.staffName ?? "" } : null,
    note: expense.note,
    attachment: await fileRef(expense.attachmentFileId),
    costCentre: await costCentreRef(expense.costCentreId),
    recurringId: expense.recurringId,
    createdBy: expense.createdBy ? { id: expense.createdBy, name: view.creatorName ?? "" } : null,
    createdAt: expense.createdAt.toISOString(),
    reversedAt: expense.reversedAt?.toISOString() ?? null,
    reversedBy: expense.reversedBy
      ? { id: expense.reversedBy, name: view.reverserName ?? "" }
      : null,
    reversalReason: expense.reversalReason,
  };
}

export async function get(context: AuthedContext, id: string): Promise<ExpenseDto> {
  const view = await expensesRepository.expenseView(db, id);
  if (!view || !isBranchVisible(context, view.expense.branchId)) throw notFound("Expense");
  return toDto(view);
}

export async function list(
  context: AuthedContext,
  query: Omit<expensesRepository.ExpenseFilters, "branchIds"> & {
    page: number;
    pageSize: number;
    sort: SortSpec<"businessDate" | "createdAt" | "amountPaisa">;
    branchId?: string | undefined;
  },
): Promise<{ rows: ExpenseDto[]; total: number; activePaisa: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total, activePaisa } = await expensesRepository.listExpenses(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await Promise.all(rows.map(toDto)), total, activePaisa };
}

interface ExpenseInput {
  readonly id: string;
  readonly kind: "expense" | "salary" | "staff_advance";
  readonly categoryId: string;
  readonly amountPaisa: number;
  readonly cashAccountId: string;
  readonly businessDate: string;
  readonly payee?: string | null | undefined;
  readonly staffUserId?: string | undefined;
  readonly note?: string | null | undefined;
  readonly attachmentFileId?: string | undefined;
  readonly recurringId?: string | null;
  readonly costCentreId?: string | null | undefined;
}

/** Posts one expense inside the caller's transaction. */
async function postExpense(
  tx: Tx,
  context: RequestContext,
  branchId: string,
  input: ExpenseInput,
  options: { readonly allowTill: boolean },
): Promise<string> {
  const category = await expensesRepository.findCategory(tx, input.categoryId);
  if (!category || !category.category.isActive) {
    throw ruleError(BUSINESS_RULES.EXPENSE_CATEGORY_INVALID, "Choose a category in use", {
      field: "categoryId",
    });
  }
  if (input.staffUserId) {
    const staff = await expensesRepository.findStaff(tx, input.staffUserId);
    if (!staff || staff.type !== "staff") throw notFound("Staff member");
  }
  if (input.costCentreId) {
    await assertUsableCostCentre(tx, input.costCentreId, branchId, "costCentreId");
  }
  const account = await usableAccount(tx, input.cashAccountId, branchId, options);
  const number = await issueNumber(tx, {
    branchId,
    docType: "expense",
    businessDate: input.businessDate,
  });
  const actorId = context.actor?.id ?? null;
  await payOut(tx, {
    account,
    branchId,
    amountPaisa: input.amountPaisa,
    actorId,
    refType: "expense",
    refId: input.id,
    reason: `Expense ${number}: ${category.category.name}`,
  });
  await expensesRepository.insertExpense(tx, {
    id: input.id,
    number,
    branchId,
    kind: input.kind,
    categoryId: input.categoryId,
    businessDate: input.businessDate,
    amountPaisa: input.amountPaisa,
    cashAccountId: account.id,
    payee: input.payee ?? null,
    staffUserId: input.staffUserId ?? null,
    note: input.note ?? null,
    attachmentFileId: input.attachmentFileId ?? null,
    recurringId: input.recurringId ?? null,
    costCentreId: input.costCentreId ?? null,
    createdBy: actorId,
  });
  if (input.attachmentFileId) await attachToOwner(tx, input.attachmentFileId, OWNER_TYPE, input.id);
  await posting.post(tx, context, {
    sourceType: "expense",
    sourceId: input.id,
    businessDate: input.businessDate,
    branchId,
    memo: `${number} · ${category.category.name}${input.payee ? ` · ${input.payee}` : ""}`,
    lines: [
      input.kind === "staff_advance"
        ? { account: "staff_advances", debitPaisa: input.amountPaisa }
        : {
            account: { id: category.category.accountId },
            debitPaisa: input.amountPaisa,
            costCentreId: input.costCentreId ?? null,
          },
      { account: { id: account.ledgerAccountId }, creditPaisa: input.amountPaisa },
    ],
  });
  await audit.record(tx, context, {
    action: "expense.created",
    entityType: "expense",
    entityId: input.id,
    branchId,
    after: { number, ...input },
  });
  return number;
}

export async function create(
  context: AuthedContext,
  body: Omit<ExpenseInput, "businessDate"> & { readonly businessDate?: string | undefined },
): Promise<{ expense: ExpenseDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await expensesRepository.findExpense(db, body.id);
  if (existing) {
    if (existing.amountPaisa !== body.amountPaisa || existing.categoryId !== body.categoryId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different expense has this id");
    }
    return { expense: await get(context, body.id), created: false };
  }
  const today = businessDateOf(new Date());
  const businessDate = body.businessDate ?? today;
  if (businessDate > today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "businessDate", message: "An expense cannot be dated in the future" },
    ]);
  }
  if (body.attachmentFileId) {
    await requireFreeFileFor(body.attachmentFileId, "document_attachment", "attachmentFileId", {
      type: OWNER_TYPE,
      id: body.id,
    });
  }
  await db.transaction(async (tx) => {
    const account = await usableAccount(tx, body.cashAccountId, branchId, { allowTill: true });
    if (account.type === "till" && businessDate !== today) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        "Cash from a till is paid today, from your open drawer",
        { field: "businessDate" },
      );
    }
    await postExpense(tx, context, branchId, { ...body, businessDate }, { allowTill: true });
  });
  return { expense: await get(context, body.id), created: true };
}

export async function reverse(
  context: AuthedContext,
  id: string,
  body: { readonly reason: string },
): Promise<ExpenseDto> {
  const view = await expensesRepository.expenseView(db, id);
  if (!view || !isBranchVisible(context, view.expense.branchId)) throw notFound("Expense");
  await db.transaction(async (tx) => {
    const expense = await expensesRepository.lockExpense(tx, id);
    if (!expense) throw notFound("Expense");
    if (expense.reversedAt) {
      throw ruleError(BUSINESS_RULES.ALREADY_REVERSED, "This expense was reversed already");
    }
    const [account] = await cashRepository.lockAccounts(tx, [expense.cashAccountId]);
    if (!account) throw notFound("Cash account");
    await payBack(tx, {
      account,
      branchId: expense.branchId,
      amountPaisa: expense.amountPaisa,
      actorId: context.actor.id,
      refType: "expense_reversal",
      refId: expense.id,
      reason: `Reversed expense ${expense.number}`,
    });
    await expensesRepository.markReversed(tx, id, {
      reversedAt: new Date(),
      reversedBy: context.actor.id,
      reversalReason: body.reason,
    });
    await posting.reverse(tx, context, {
      sourceType: "expense",
      sourceId: id,
      businessDate: businessDateOf(new Date()),
      memo: `Reversal of ${expense.number}: ${body.reason}`,
    });
    await audit.record(tx, context, {
      action: "expense.reversed",
      entityType: "expense",
      entityId: id,
      branchId: expense.branchId,
      before: { reversedAt: null },
      after: { amountPaisa: expense.amountPaisa },
      reason: body.reason,
    });
  });
  return get(context, id);
}

// ---------------------------------------------------------------------------------------------
// Recurring expenses

function recurringDto(view: RecurringView, today: string): RecurringExpenseDto {
  const { recurring } = view;
  // The first month not yet generated: overdue if before today, else the next one coming.
  const [nextDueOn] = recurringDueDates({
    dayOfMonth: recurring.dayOfMonth,
    createdOn: businessDateOf(recurring.createdAt),
    lastGeneratedOn: recurring.lastGeneratedOn,
    today: addBusinessDays(today, 62),
  });
  return {
    id: recurring.id,
    branch: view.branch,
    category: view.category,
    amountPaisa: recurring.amountPaisa,
    dayOfMonth: recurring.dayOfMonth,
    cashAccount: view.cashAccount,
    payee: recurring.payee,
    note: recurring.note,
    isActive: recurring.isActive,
    lastGeneratedOn: recurring.lastGeneratedOn,
    nextDueOn: nextDueOn ?? today,
  };
}

export async function listRecurring(
  context: AuthedContext,
  query: { branchId?: string | undefined; status: "active" | "inactive" | "all" },
): Promise<RecurringExpenseDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const today = businessDateOf(new Date());
  const rows = await expensesRepository.listRecurring(db, {
    status: query.status,
    branchIds: listBranchScope(context, query.branchId),
  });
  return rows.map((row) => recurringDto(row, today));
}

async function getRecurring(context: AuthedContext, id: string): Promise<RecurringExpenseDto> {
  const view = await expensesRepository.recurringView(db, id);
  if (!view || !isBranchVisible(context, view.recurring.branchId)) {
    throw notFound("Recurring expense");
  }
  return recurringDto(view, businessDateOf(new Date()));
}

async function checkRecurringRefs(
  tx: Tx,
  branchId: string,
  refs: { categoryId?: string | undefined; cashAccountId?: string | undefined },
) {
  if (refs.categoryId) {
    const category = await expensesRepository.findCategory(tx, refs.categoryId);
    if (!category || !category.category.isActive) {
      throw ruleError(BUSINESS_RULES.EXPENSE_CATEGORY_INVALID, "Choose a category in use", {
        field: "categoryId",
      });
    }
  }
  // Generated without a cashier: never from a till.
  if (refs.cashAccountId)
    await usableAccount(tx, refs.cashAccountId, branchId, { allowTill: false });
}

export async function createRecurring(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly categoryId: string;
    readonly amountPaisa: number;
    readonly dayOfMonth: number;
    readonly cashAccountId: string;
    readonly payee?: string | undefined;
    readonly note?: string | undefined;
  },
): Promise<{ recurring: RecurringExpenseDto; created: boolean }> {
  const branchId = context.branchId;
  if (!branchId) throw notFound("Branch");
  const existing = await expensesRepository.findRecurring(db, body.id);
  if (existing) {
    if (existing.amountPaisa !== body.amountPaisa || existing.categoryId !== body.categoryId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different item has this id");
    }
    return { recurring: await getRecurring(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    await checkRecurringRefs(tx, branchId, body);
    await expensesRepository.insertRecurring(tx, {
      ...body,
      payee: body.payee ?? null,
      note: body.note ?? null,
      branchId,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "recurring_expense.created",
      entityType: "recurring_expense",
      entityId: body.id,
      branchId,
      after: body,
    });
  });
  return { recurring: await getRecurring(context, body.id), created: true };
}

export async function updateRecurring(
  context: AuthedContext,
  id: string,
  body: {
    readonly categoryId?: string | undefined;
    readonly amountPaisa?: number | undefined;
    readonly dayOfMonth?: number | undefined;
    readonly cashAccountId?: string | undefined;
    readonly payee?: string | null | undefined;
    readonly note?: string | null | undefined;
    readonly isActive?: boolean | undefined;
  },
): Promise<RecurringExpenseDto> {
  const current = await expensesRepository.findRecurring(db, id);
  if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Recurring expense");
  await db.transaction(async (tx) => {
    await checkRecurringRefs(tx, current.branchId, body);
    const changes = Object.fromEntries(
      Object.entries(body).filter(([, value]) => value !== undefined),
    ) as Partial<typeof current>;
    await expensesRepository.updateRecurring(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "recurring_expense.updated",
      entityType: "recurring_expense",
      entityId: id,
      branchId: current.branchId,
      before: {
        categoryId: current.categoryId,
        amountPaisa: current.amountPaisa,
        dayOfMonth: current.dayOfMonth,
        cashAccountId: current.cashAccountId,
        isActive: current.isActive,
      },
      after: changes,
    });
  });
  return getRecurring(context, id);
}

/**
 * Generates every due month of the active recurring items (for the caller's branches, or every
 * branch for the nightly job), each in its own transaction, oldest first. An item that cannot be
 * paid (the safe short, the category switched off) is skipped with its reason and tried again on
 * the next run.
 */
export async function generateDue(
  context: RequestContext,
  branchIds: readonly string[] | "all",
): Promise<GenerateRecurringResultDto> {
  const today = businessDateOf(new Date());
  const created: string[] = [];
  const skipped: { recurringId: string; reason: string }[] = [];
  for (const recurringId of await expensesRepository.activeRecurringIds(db, branchIds)) {
    try {
      await db.transaction(async (tx) => {
        const item = await expensesRepository.lockRecurring(tx, recurringId);
        if (!item || !item.isActive) return;
        const dates = recurringDueDates({
          dayOfMonth: item.dayOfMonth,
          createdOn: businessDateOf(item.createdAt),
          lastGeneratedOn: item.lastGeneratedOn,
          today,
        });
        for (const businessDate of dates) {
          const id = newId();
          await postExpense(
            tx,
            context,
            item.branchId,
            {
              id,
              kind: "expense",
              categoryId: item.categoryId,
              amountPaisa: item.amountPaisa,
              cashAccountId: item.cashAccountId,
              businessDate,
              payee: item.payee,
              note: item.note,
              recurringId: item.id,
            },
            { allowTill: false },
          );
          created.push(id);
        }
        if (dates.length > 0) {
          await expensesRepository.updateRecurring(tx, item.id, {
            lastGeneratedOn: dates[dates.length - 1] ?? null,
          });
        }
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      skipped.push({ recurringId, reason: error.message });
    }
  }
  return { created: created.length, expenseIds: created, skipped };
}

export async function generateForCaller(
  context: AuthedContext,
  body: { readonly branchId?: string | undefined },
): Promise<GenerateRecurringResultDto> {
  if (body.branchId) return generateDue(context, [resolveBranchId(context, body.branchId)]);
  if (context.actor.branchIds === "all") return generateDue(context, "all");
  if (context.actor.branchIds.size === 0) throw forbidden();
  return generateDue(context, [...context.actor.branchIds]);
}
