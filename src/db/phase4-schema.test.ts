import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../lib/ids";
import { buildBranch, buildUser } from "../test/builders";
import { expectPgError, withRollback } from "../test/db";
import type { Tx } from "./client";
import { PG_ERROR } from "./errors";
import {
  accounts,
  cashAccounts,
  expenseCategories,
  expenses,
  journalEntries,
  journalLines,
  notifications,
} from "./schema";

async function scene(tx: Tx) {
  const branch = await buildBranch(tx);
  const { user } = await buildUser(tx, { roles: ["owner"] });
  const suffix = String(Date.now() % 100_000).padStart(5, "0");
  const [cash] = await tx
    .insert(accounts)
    .values({ id: newId(), code: `9${suffix}1`, name: "Test cash", type: "asset" })
    .returning();
  const [sales] = await tx
    .insert(accounts)
    .values({ id: newId(), code: `9${suffix}2`, name: "Test sales", type: "income" })
    .returning();
  if (!cash || !sales) throw new Error("accounts");
  return { branch, user, cash, sales };
}

function entry(tx: Tx, branchId: string) {
  const id = newId();
  return tx
    .insert(journalEntries)
    .values({
      id,
      number: `JV-T-${id.slice(-8)}`,
      businessDate: "2026-11-30",
      branchId,
      sourceType: "manual",
      sourceId: null,
    })
    .then(() => id);
}

describe("money schema (task 4.1)", () => {
  it("keeps journal entries balanced, lines append-only and entries unchanged", () =>
    withRollback(async (tx) => {
      const { branch, cash, sales } = await scene(tx);
      const line = (journalEntryId: string, accountId: string, debit: number, credit: number) => ({
        id: newId(),
        journalEntryId,
        lineNo: debit > 0 ? 1 : 2,
        accountId,
        branchId: branch.id,
        businessDate: "2026-11-30",
        debitPaisa: debit,
        creditPaisa: credit,
      });
      // The balance check normally runs at commit; here it is made immediate.
      await tx.execute(sql`set constraints journal_lines_balanced immediate`);
      const balanced = await entry(tx, branch.id);
      await tx
        .insert(journalLines)
        .values([line(balanced, cash.id, 10_000, 0), line(balanced, sales.id, 0, 10_000)]);
      const lopsided = await entry(tx, branch.id);
      await expectPgError(tx, PG_ERROR.JOURNAL_UNBALANCED, (sp) =>
        sp.insert(journalLines).values([line(lopsided, cash.id, 10_000, 0)]),
      );
      // A line is a debit or a credit, never both or neither.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(journalLines).values([line(lopsided, cash.id, 0, 0)]),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.update(journalLines).set({ memo: "x" }).where(eq(journalLines.journalEntryId, balanced)),
      );
      await expectPgError(tx, PG_ERROR.APPEND_ONLY, (sp) =>
        sp.execute(sql`truncate journal_lines`),
      );
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(journalEntries).set({ memo: "x" }).where(eq(journalEntries.id, balanced)),
      );
      await expectPgError(tx, PG_ERROR.POSTED_DELETE, (sp) =>
        sp.delete(journalEntries).where(eq(journalEntries.id, balanced)),
      );
      // One entry per posted document.
      const sourceId = newId();
      const posted = {
        businessDate: "2026-11-30",
        branchId: branch.id,
        sourceType: "sale",
        sourceId,
      };
      await tx
        .insert(journalEntries)
        .values({ id: newId(), number: `JV-S-${sourceId.slice(-8)}`, ...posted });
      await expectPgError(tx, PG_ERROR.UNIQUE_VIOLATION, (sp) =>
        sp
          .insert(journalEntries)
          .values({ id: newId(), number: `JV-D-${sourceId.slice(-8)}`, ...posted }),
      );
      const [partitioned] = (
        await tx.execute<{ kind: string }>(
          sql`select relkind::text as kind from pg_class where relname = 'journal_lines'`,
        )
      ).rows;
      expect(partitioned?.kind).toBe("p");
    }));

  it("lets an expense only be marked reversed, and notifications reach a user or a role", () =>
    withRollback(async (tx) => {
      const { branch, user, cash } = await scene(tx);
      const [till] = await tx
        .insert(cashAccounts)
        .values({
          id: newId(),
          branchId: branch.id,
          type: "till",
          name: "Till 1",
          ledgerAccountId: cash.id,
        })
        .returning();
      const [category] = await tx
        .insert(expenseCategories)
        .values({ id: newId(), name: `Rent ${newId().slice(-6)}`, accountId: cash.id })
        .returning();
      if (!till || !category) throw new Error("setup");
      const id = newId();
      await tx.insert(expenses).values({
        id,
        number: `EX-T-${id.slice(-8)}`,
        branchId: branch.id,
        categoryId: category.id,
        businessDate: "2026-11-30",
        amountPaisa: 500_000,
        cashAccountId: till.id,
      });
      await tx
        .update(expenses)
        .set({ reversedAt: new Date(), reversedBy: user.id, reversalReason: "Entered twice" })
        .where(eq(expenses.id, id));
      await expectPgError(tx, PG_ERROR.IMMUTABLE_UPDATE, (sp) =>
        sp.update(expenses).set({ amountPaisa: 1 }).where(eq(expenses.id, id)),
      );
      // A salary needs the staff member it is for.
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(expenses).values({
          id: newId(),
          number: `EX-S-${newId().slice(-8)}`,
          branchId: branch.id,
          kind: "salary",
          categoryId: category.id,
          businessDate: "2026-11-30",
          amountPaisa: 1000,
          cashAccountId: till.id,
        }),
      );
      await tx
        .insert(notifications)
        .values({ id: newId(), userId: user.id, type: "test", title: "Hi" });
      await expectPgError(tx, PG_ERROR.CHECK_VIOLATION, (sp) =>
        sp.insert(notifications).values({ id: newId(), type: "test", title: "Nobody" }),
      );
    }));
});
