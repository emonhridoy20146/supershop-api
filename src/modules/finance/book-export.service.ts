/**
 * Book exports (D-142): the auditor's workbook (FIN-12) — vouchers, general ledger, trial balance
 * and the index of attached documents — and the accounting export (INT-08) as Tally-style XML
 * vouchers or a voucher workbook. Money is written as plain taka text, never a float.
 */
import {
  addPaisa,
  formatTakaPlain,
  paisa,
  subtractPaisa,
  type accountingExportQuerySchema,
  type bookExportQuerySchema,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { forbidden } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { writeXlsx } from "../imports/tabular";
import { assertBranchInScope } from "../inventory/scope";
import { rowsOf } from "../reports/report-kit";

type Query = z.output<typeof bookExportQuerySchema>;

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function scopeOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) {
    assertBranchInScope(context, branchId);
    return sql`l.branch_id = ${branchId}::uuid`;
  }
  if (context.actor.branchIds !== "all") {
    throw forbidden("Exporting the whole books needs access to every branch; choose a branch");
  }
  return sql`true`;
}

const taka = (value: unknown) => formatTakaPlain(paisa(Number(value ?? 0)));
const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));

async function voucherRows(context: AuthedContext, query: Query) {
  const where = scopeOf(context, query.branchId);
  return rowsOf(
    db,
    sql`
    select e.id as entry_id, e.number, e.business_date::text as date, e.source_type, e.memo as entry_memo,
      coalesce(b.code, '') as branch, l.line_no, a.code as account_code, a.name as account_name,
      l.debit_paisa::text as debit, l.credit_paisa::text as credit, l.memo as line_memo,
      coalesce(cc.code, '') as cost_centre
    from journal_lines l
    join journal_entries e on e.id = l.journal_entry_id
    join accounts a on a.id = l.account_id
    left join branches b on b.id = l.branch_id
    left join cost_centres cc on cc.id = l.cost_centre_id
    where l.business_date between ${query.from}::date and ${query.to}::date and ${where}
    order by e.business_date, e.number, l.line_no`,
  );
}

/** FIN-12: everything an external auditor asks for first, in one workbook. */
export async function auditorWorkbook(
  context: AuthedContext,
  query: Query,
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  const where = scopeOf(context, query.branchId);
  const vouchers = await voucherRows(context, query);
  const balances = await rowsOf(
    db,
    sql`
    select a.code, a.name, a.type::text as type,
      coalesce(sum(case when l.business_date < ${query.from}::date then l.debit_paisa - l.credit_paisa end), 0)::text as opening,
      coalesce(sum(case when l.business_date >= ${query.from}::date then l.debit_paisa end), 0)::text as debit,
      coalesce(sum(case when l.business_date >= ${query.from}::date then l.credit_paisa end), 0)::text as credit
    from journal_lines l join accounts a on a.id = l.account_id
    where l.business_date <= ${query.to}::date and ${where}
    group by a.code, a.name, a.type
    order by a.code`,
  );
  const opening = new Map(balances.map((row) => [String(row.code), Number(row.opening)]));
  const running = new Map<string, number>();
  const ledger = vouchers.map((row) => {
    const code = String(row.account_code);
    const before = running.get(code) ?? opening.get(code) ?? 0;
    const after = addPaisa(
      paisa(before),
      subtractPaisa(paisa(Number(row.debit)), paisa(Number(row.credit))),
    );
    running.set(code, after);
    return [
      code,
      text(row.account_name),
      text(row.date),
      text(row.number),
      text(row.line_memo ?? row.entry_memo),
      taka(row.debit),
      taka(row.credit),
      formatTakaPlain(paisa(after)),
    ];
  });
  ledger.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  const attachments = await rowsOf(
    db,
    sql`
    select 'Expense' as document, x.number, x.business_date::text as date, f.id as file_id, f.original_name
    from expenses x join files f on f.id = x.attachment_file_id
    where x.business_date between ${query.from}::date and ${query.to}::date
      and ${query.branchId ? sql`x.branch_id = ${query.branchId}::uuid` : sql`true`}
    union all
    select 'Petty cash', p.description, p.business_date::text, f.id, f.original_name
    from petty_cash_entries p join petty_cash_floats pf on pf.id = p.float_id
      join files f on f.id = p.receipt_file_id
    where p.business_date between ${query.from}::date and ${query.to}::date
      and ${query.branchId ? sql`pf.branch_id = ${query.branchId}::uuid` : sql`true`}
    order by 3, 2`,
  );
  const bytes = await writeXlsx([
    {
      name: "Vouchers",
      header: [
        "Voucher",
        "Date",
        "Branch",
        "Source",
        "Narration",
        "Line",
        "Account code",
        "Account",
        "Debit",
        "Credit",
        "Line memo",
        "Cost centre",
      ],
      rows: vouchers.map((row) => [
        text(row.number),
        text(row.date),
        text(row.branch),
        text(row.source_type),
        text(row.entry_memo),
        text(row.line_no),
        text(row.account_code),
        text(row.account_name),
        taka(row.debit),
        taka(row.credit),
        text(row.line_memo),
        text(row.cost_centre),
      ]),
    },
    {
      name: "General ledger",
      header: [
        "Account code",
        "Account",
        "Date",
        "Voucher",
        "Narration",
        "Debit",
        "Credit",
        "Balance",
      ],
      rows: ledger,
    },
    {
      name: "Trial balance",
      header: [
        "Account code",
        "Account",
        "Type",
        "Opening (Dr+)",
        "Debits",
        "Credits",
        "Closing (Dr+)",
      ],
      rows: balances.map((row) => [
        text(row.code),
        text(row.name),
        text(row.type),
        taka(row.opening),
        taka(row.debit),
        taka(row.credit),
        formatTakaPlain(
          addPaisa(
            paisa(Number(row.opening)),
            subtractPaisa(paisa(Number(row.debit)), paisa(Number(row.credit))),
          ),
        ),
      ]),
    },
    {
      name: "Attachments",
      header: ["Document", "Number", "Date", "File", "Download"],
      rows: attachments.map((row) => [
        text(row.document),
        text(row.number),
        text(row.date),
        text(row.original_name),
        `/api/v1/files/${text(row.file_id)}/content`,
      ]),
    },
  ]);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "export.auditor",
      entityType: "export",
      entityId: null,
      branchId: query.branchId ?? null,
      after: { from: query.from, to: query.to, vouchers: vouchers.length },
    }),
  );
  return { fileName: `books-${query.from}-${query.to}.xlsx`, contentType: XLSX, bytes };
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** INT-08: the journal as Tally-style vouchers (XML for import) or a voucher workbook. */
export async function accountingExport(
  context: AuthedContext,
  query: z.output<typeof accountingExportQuerySchema>,
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  const rows = await voucherRows(context, query);
  let result: { fileName: string; contentType: string; bytes: Buffer };
  if (query.format === "xlsx") {
    const bytes = await writeXlsx([
      {
        name: "Vouchers",
        header: ["Voucher type", "Voucher no", "Date", "Ledger", "Dr/Cr", "Amount", "Narration"],
        rows: rows.map((row) => {
          const debit = Number(row.debit);
          return [
            "Journal",
            text(row.number),
            text(row.date),
            text(row.account_name),
            debit > 0 ? "Dr" : "Cr",
            taka(debit > 0 ? row.debit : row.credit),
            text(row.entry_memo ?? row.source_type),
          ];
        }),
      },
    ]);
    result = { fileName: `vouchers-${query.from}-${query.to}.xlsx`, contentType: XLSX, bytes };
  } else {
    const vouchers = new Map<string, typeof rows>();
    for (const row of rows) {
      const id = String(row.entry_id);
      vouchers.set(id, [...(vouchers.get(id) ?? []), row]);
    }
    const parts: string[] = [];
    for (const lines of vouchers.values()) {
      const first = lines[0];
      if (!first) continue;
      const date = text(first.date).replaceAll("-", "");
      const entries = lines
        .map((line) => {
          const debit = Number(line.debit);
          // Tally: debits are negative amounts deemed positive; credits positive.
          const amount = debit > 0 ? `-${taka(line.debit)}` : taka(line.credit);
          return [
            "<ALLLEDGERENTRIES.LIST>",
            `<LEDGERNAME>${xml(text(line.account_name))}</LEDGERNAME>`,
            `<ISDEEMEDPOSITIVE>${debit > 0 ? "Yes" : "No"}</ISDEEMEDPOSITIVE>`,
            `<AMOUNT>${amount}</AMOUNT>`,
            "</ALLLEDGERENTRIES.LIST>",
          ].join("");
        })
        .join("");
      parts.push(
        [
          '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
          '<VOUCHER VCHTYPE="Journal" ACTION="Create">',
          `<DATE>${date}</DATE>`,
          "<VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>",
          `<VOUCHERNUMBER>${xml(text(first.number))}</VOUCHERNUMBER>`,
          `<NARRATION>${xml(text(first.entry_memo ?? first.source_type))}</NARRATION>`,
          entries,
          "</VOUCHER>",
          "</TALLYMESSAGE>",
        ].join(""),
      );
    }
    const body = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>",
      "<BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC><REQUESTDATA>",
      ...parts,
      "</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>",
    ].join("\n");
    result = {
      fileName: `vouchers-${query.from}-${query.to}.xml`,
      contentType: "application/xml",
      bytes: Buffer.from(body, "utf8"),
    };
  }
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "export.accounting",
      entityType: "export",
      entityId: null,
      branchId: query.branchId ?? null,
      after: { from: query.from, to: query.to, format: query.format, lines: rows.length },
    }),
  );
  return result;
}
