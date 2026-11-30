/**
 * The nightly integrity check (docs/03-database.md §3.1, §3.6; VAT-20): cached stock levels
 * against their movements, cached supplier and customer balances against their ledgers, the
 * journal (every entry balanced, the books in balance), and every counter's invoice chain.
 * Nothing is corrected automatically; any problem is reported to the owner.
 */
import { businessDateOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { verifyChain } from "../audit/audit.service";
import { checkIntegrity as checkStock } from "../inventory/stock.service";
import { notify } from "../notifications/notify";
import { num, rowsOf } from "../reports/report-kit";
import { checkInvoiceChain } from "../sales/sales.service";

export interface IntegrityReport {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly checked: Readonly<Record<string, number>>;
}

export async function checkIntegrity(): Promise<IntegrityReport> {
  const problems: string[] = [];
  const stock = await checkStock();
  if (!stock.ok)
    problems.push(`Stock levels differ from their movements (${stock.mismatches.length} shown)`);

  const [suppliers] = await rowsOf(
    db,
    sql`
    select count(*)::int as checked, count(*) filter (where b.balance_paisa <> coalesce(l.balance, 0))::int as off
    from supplier_balances b
    left join (select supplier_id, sum(credit_paisa - debit_paisa) as balance from supplier_ledger group by 1) l
      on l.supplier_id = b.supplier_id`,
  );
  if (num(suppliers?.off) > 0)
    problems.push(`${num(suppliers?.off)} supplier balances differ from their ledger`);

  const [customers] = await rowsOf(
    db,
    sql`
    select count(*)::int as checked, count(*) filter (where a.balance_paisa <> coalesce(l.balance, 0))::int as off
    from credit_accounts a
    left join (select customer_id, sum(debit_paisa - credit_paisa) as balance from customer_ledger group by 1) l
      on l.customer_id = a.customer_id`,
  );
  if (num(customers?.off) > 0)
    problems.push(`${num(customers?.off)} credit balances differ from their ledger`);

  const [journal] = await rowsOf(
    db,
    sql`
    select count(*)::int as entries,
      count(*) filter (where coalesce(x.debit, 0) <> coalesce(x.credit, 0) or coalesce(x.debit, 0) = 0)::int as unbalanced,
      (select coalesce(sum(debit_paisa) - sum(credit_paisa), 0) from journal_lines)::text as difference
    from journal_entries e
    left join (select journal_entry_id, sum(debit_paisa) as debit, sum(credit_paisa) as credit
      from journal_lines group by 1) x on x.journal_entry_id = e.id`,
  );
  if (num(journal?.unbalanced) > 0)
    problems.push(`${num(journal?.unbalanced)} journal entries do not balance`);
  if (num(journal?.difference) !== 0)
    problems.push("The books do not balance (total debits ≠ total credits)");

  const terminals = await rowsOf(db, sql`select terminal_id from invoice_chain_heads`);
  let chains = 0;
  for (const row of terminals) {
    const result = await checkInvoiceChain(String(row.terminal_id));
    chains += 1;
    if (!result.intact) {
      problems.push(
        `The invoice chain of counter ${String(row.terminal_id)} breaks at ${result.brokenAt?.invoiceNo ?? "its head"}`,
      );
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    checked: {
      stockLevels: stock.checkedLevels,
      suppliers: num(suppliers?.checked),
      creditAccounts: num(customers?.checked),
      journalEntries: num(journal?.entries),
      invoiceChains: chains,
    },
  };
}

async function tellOwner(type: string, title: string, problems: readonly string[], now: Date) {
  const date = businessDateOf(now);
  await notify(db, {
    audience: { roleKey: "owner" },
    branchId: null,
    type,
    title,
    body: problems.join("\n"),
    link: "/settings/jobs",
    data: { problems, date },
    key: `${type}:${date}`,
  });
}

export async function runIntegrityCheck(now = new Date()) {
  const report = await checkIntegrity();
  if (!report.ok) {
    await tellOwner(
      "integrity.failed",
      "The nightly integrity check found problems",
      report.problems,
      now,
    );
  }
  return report;
}

/** docs/06-security.md §9: the audit log's hash chain; a break is reported to the owner. */
export async function runAuditVerification(now = new Date()) {
  const result = await verifyChain();
  if (!result.ok) {
    await tellOwner(
      "audit.chain_broken",
      "The audit log's chain is broken",
      [String(result.problem ?? "")],
      now,
    );
  }
  return { ok: result.ok, checkedRows: result.checkedRows };
}
