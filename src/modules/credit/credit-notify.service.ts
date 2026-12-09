/**
 * CRD-16 and CRD-17 (D-125): the credit customer hears about every credit sale and payment by
 * SMS, with the amount and the new balance, and gets the month's figures with a link to the full
 * statement on the 1st. Both run as jobs over the append-only customer ledger, so every sale and
 * payment is covered whichever way it was posted (counter, online order, offline upload, staff).
 * A message is sent at most once per ledger entry or statement (unique index on the SMS log).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  addBusinessDays,
  BUSINESS_RULES,
  businessDateEnd,
  businessDateOf,
  businessDateStart,
  daysBetween,
  maskPhone,
  MAX_SENT_STATEMENT_DAYS,
  type CustomerStatementDto,
  type DueReminderSentDto,
  type StatementLinkSentDto,
  type sendStatementLinkBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { sql } from "drizzle-orm";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { statementLinks } from "../../db/schema";
import { AppError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as customersRepository from "../customers/customers.repository";
import * as ledgerRepository from "./credit-ledger.repository";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { getSetting } from "../org/settings.service";
import { sendSms, smsMoney } from "../sms/sms.service";
import { statement } from "./credit-reports.service";
import { openPhone } from "../customers/sealed";

const LEDGER_ENTRY = "customer_ledger";
const STATEMENT = "statement_link";
/** Entries older than this are not announced any more (e.g. after the setting was off). */
const ACTIVITY_WINDOW_HOURS = 24;
const ACTIVITY_BATCH = 500;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Sends, or reports `duplicate` when another run already logged this message (unique index). */
async function sendOnce(input: Parameters<typeof sendSms>[0]): Promise<string> {
  try {
    return (await sendSms(input)).status;
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "sms_messages_credit_once_uq")) {
      return "duplicate";
    }
    throw error;
  }
}

/** CRD-16: an SMS for each new credit sale and payment on a customer's account. */
export async function sendActivitySms(): Promise<{
  sent: number;
  failed: number;
  skipped: number;
}> {
  const result = { sent: 0, failed: 0, skipped: 0 };
  if (!(await getSetting("credit.activitySms"))) return result;
  const rows = await db.execute<{
    id: string;
    type: "sale" | "payment";
    branch_id: string | null;
    debit: string;
    credit: string;
    balance: string;
    due_date: string | null;
    name: string;
    phone_enc: string;
    invoice_no: string | null;
    receipt_no: string | null;
  }>(sql`
    select l.id, l.type::text as type, l.branch_id, l.debit_paisa::text as debit,
      l.credit_paisa::text as credit, l.balance_after_paisa::text as balance,
      l.due_date::text, c.name, c.phone_enc, si.invoice_no, p.number as receipt_no
    from customer_ledger l
    join customers c on c.id = l.customer_id
    left join sale_invoices si on l.ref_type = 'sale' and si.sale_id = l.ref_id
    left join customer_payments p on l.ref_type = 'customer_payment' and p.id = l.ref_id
    where l.type in ('sale', 'payment')
      and l.created_at >= now() - make_interval(hours => ${ACTIVITY_WINDOW_HOURS})
      and c.phone_enc is not null
      and not exists (select 1 from sms_messages m
        where m.related_type = ${LEDGER_ENTRY} and m.related_id = l.id)
    order by l.created_at, l.id
    limit ${ACTIVITY_BATCH}`);
  // CUS-12 (D-244): the numbers are sealed; opened only to send.
  const opened = rows.rows.map(({ phone_enc: sealed, ...rest }) => ({
    ...rest,
    phone: openPhone(sealed) ?? "",
  }));
  for (const row of opened) {
    const status =
      row.type === "sale"
        ? await sendOnce({
            to: row.phone,
            template: "credit_sale",
            values: {
              name: row.name,
              invoice: row.invoice_no ?? "",
              amount: smsMoney(Number(row.debit)),
              balance: smsMoney(Number(row.balance)),
              due_date: row.due_date ?? "",
            },
            branchId: row.branch_id,
            related: { type: LEDGER_ENTRY, id: row.id },
          })
        : await sendOnce({
            to: row.phone,
            template: "credit_payment",
            values: {
              name: row.name,
              receipt: row.receipt_no ?? "",
              amount: smsMoney(Number(row.credit)),
              balance: smsMoney(Number(row.balance)),
            },
            branchId: row.branch_id,
            related: { type: LEDGER_ENTRY, id: row.id },
          });
    if (status === "sent" || status === "delivered") result.sent += 1;
    else if (status === "failed") result.failed += 1;
    else result.skipped += 1;
  }
  return result;
}

/** The calendar month before `today` (business dates). */
export function previousMonth(today: string): { from: string; to: string; label: string } {
  const firstOfThisMonth = `${today.slice(0, 7)}-01`;
  const to = addBusinessDays(firstOfThisMonth, -1);
  return { from: `${to.slice(0, 7)}-01`, to, label: to.slice(0, 7) };
}

/**
 * CRD-17: on the 1st, each credit customer with a balance at month end or any entry in the month
 * gets the month's figures and a link to the full statement. Re-running the job sends nothing
 * twice: the link is one per customer and month, the SMS one per link.
 */
export async function sendMonthlyStatements(
  today = businessDateOf(new Date()),
): Promise<{ month: string; customers: number; sent: number; failed: number; skipped: number }> {
  const period = previousMonth(today);
  const result = { month: period.label, customers: 0, sent: 0, failed: 0, skipped: 0 };
  if (!(await getSetting("credit.monthlyStatementSms"))) return result;
  const days = await getSetting("credit.statementLinkDays");
  const candidates = await db.execute<{
    customer_id: string;
    phone_enc: string | null;
    name: string;
  }>(
    sql`
    select a.customer_id, c.phone_enc, c.name
    from credit_accounts a join customers c on c.id = a.customer_id
    where exists (select 1 from customer_ledger l where l.customer_id = a.customer_id
        and l.business_date between ${period.from}::date and ${period.to}::date)
      or coalesce((select sum(l.debit_paisa - l.credit_paisa) from customer_ledger l
        where l.customer_id = a.customer_id and l.business_date <= ${period.to}::date), 0) <> 0
    order by c.code`,
  );
  const opened = candidates.rows.map(({ phone_enc: sealed, ...rest }) => ({
    ...rest,
    phone: openPhone(sealed),
  }));
  for (const candidate of opened) {
    result.customers += 1;
    if (!candidate.phone) {
      result.skipped += 1;
      continue;
    }
    try {
      const report = await statement(null, candidate.customer_id, period);
      const linkId = await ensureLink(candidate.customer_id, period, days);
      if (!linkId) {
        // Sent by an earlier run (the link exists and its SMS is logged).
        result.skipped += 1;
        continue;
      }
      const status = await sendOnce({
        to: candidate.phone,
        template: "credit_statement",
        values: {
          name: candidate.name,
          month: period.label,
          opening: smsMoney(report.openingBalancePaisa),
          purchases: smsMoney(report.debitsPaisa),
          payments: smsMoney(report.creditsPaisa),
          balance: smsMoney(report.closingBalancePaisa),
          link: linkId.url,
        },
        related: { type: STATEMENT, id: linkId.id },
      });
      if (status === "sent" || status === "delivered") result.sent += 1;
      else if (status === "failed") result.failed += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      logger.error({ err: error, customerId: candidate.customer_id }, "monthly statement failed");
    }
  }
  return result;
}

/**
 * The month's link for a customer, made once. Returns null when it already existed and its SMS
 * was already logged; a link made by a run that stopped before sending is replaced by a new
 * token (the old one is never shown to anyone).
 */
async function ensureLink(
  customerId: string,
  period: { from: string; to: string },
  days: number,
): Promise<{ id: string; url: string } | null> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + days * 86_400_000);
  const url = `${env.PUBLIC_WEB_URL.replace(/\/$/, "")}/st/${token}`;
  return db.transaction(async (tx) => {
    const existing = await tx.execute<{ id: string; logged: boolean }>(sql`
      select l.id, exists (select 1 from sms_messages m
        where m.related_type = ${STATEMENT} and m.related_id = l.id) as logged
      from statement_links l
      where l.customer_id = ${customerId} and l.period_from = ${period.from}::date
        and l.period_to = ${period.to}::date
      for update`);
    const row = existing.rows[0];
    if (row?.logged) return null;
    if (row) {
      await tx.execute(sql`update statement_links set token_hash = ${hashToken(token)},
        expires_at = ${expiresAt.toISOString()}::timestamptz where id = ${row.id}`);
      return { id: row.id, url };
    }
    const id = newId();
    await tx.insert(statementLinks).values({
      id,
      customerId,
      periodFrom: period.from,
      periodTo: period.to,
      tokenHash: hashToken(token),
      expiresAt,
    });
    return { id, url };
  });
}

/** Sent by staff: one per send, so the once-only index never refuses it. */
const STATEMENT_SENT = "statement_link_sent";

function invalidPeriod(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/**
 * Staff send a credit customer their statement link by SMS now (coordinator ask, D-203). A link
 * for the same period gets a new token, so only the newest SMS link works.
 */
export async function sendStatementNow(
  context: AuthedContext,
  customerId: string,
  body: z.output<typeof sendStatementLinkBodySchema>,
  now = new Date(),
): Promise<StatementLinkSentDto> {
  const today = businessDateOf(now);
  const periodTo = body.to ?? today;
  const periodFrom = body.from ?? previousMonth(today).from;
  if (periodTo > today) throw invalidPeriod("to", "Not after today");
  if (periodFrom > periodTo) throw invalidPeriod("from", "Not after the end of the period");
  if (daysBetween(periodFrom, periodTo) >= MAX_SENT_STATEMENT_DAYS) {
    throw invalidPeriod("from", `At most ${String(MAX_SENT_STATEMENT_DAYS)} days`);
  }
  const [account, customer] = await Promise.all([
    ledgerRepository.findAccount(db, customerId),
    customersRepository.findCustomer(db, customerId),
  ]);
  if (!account || !customer) throw notFound("Credit account");
  if (!customer.phone) throw invalidPeriod("customerId", "The customer has no mobile number");
  const report = await statement(context, customerId, { from: periodFrom, to: periodTo });
  const days = await getSetting("credit.statementLinkDays");
  const link = await replaceLink(customerId, { from: periodFrom, to: periodTo }, days, now);
  const sms = await sendSms({
    to: customer.phone,
    template: "credit_statement",
    values: {
      name: customer.name,
      month:
        periodFrom.slice(0, 7) === periodTo.slice(0, 7)
          ? periodTo.slice(0, 7)
          : `${periodFrom} to ${periodTo}`,
      opening: smsMoney(report.openingBalancePaisa),
      purchases: smsMoney(report.debitsPaisa),
      payments: smsMoney(report.creditsPaisa),
      balance: smsMoney(report.closingBalancePaisa),
      link: link.url,
    },
    related: { type: STATEMENT_SENT, id: newId() },
  });
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "statement_link.sent",
      entityType: "statement_link",
      entityId: link.id,
      branchId: null,
      after: { customerId, periodFrom, periodTo, sms: sms.status },
    });
  });
  return {
    linkId: link.id,
    periodFrom,
    periodTo,
    expiresAt: link.expiresAt.toISOString(),
    sms: { to: maskPhone(customer.phone), status: sms.status },
  };
}

/** A fresh token for the customer's link of this period (made when missing). */
async function replaceLink(
  customerId: string,
  period: { from: string; to: string },
  days: number,
  now: Date,
): Promise<{ id: string; url: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + days * 86_400_000);
  const url = `${env.PUBLIC_WEB_URL.replace(/\/$/, "")}/st/${token}`;
  const id = newId();
  const [row] = await db
    .insert(statementLinks)
    .values({
      id,
      customerId,
      periodFrom: period.from,
      periodTo: period.to,
      tokenHash: hashToken(token),
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [statementLinks.customerId, statementLinks.periodFrom, statementLinks.periodTo],
      set: { tokenHash: hashToken(token), expiresAt, revokedAt: null },
    })
    .returning({ id: statementLinks.id });
  return { id: row?.id ?? id, url, expiresAt };
}

interface LiveLink {
  readonly customerId: string;
  readonly periodFrom: string;
  readonly periodTo: string;
}

/** A statement link that is known, not lapsed and not revoked; else 404. */
async function liveLink(token: string): Promise<LiveLink> {
  const result = await db.execute<{
    customer_id: string;
    period_from: string;
    period_to: string;
    expires_at: Date;
    revoked_at: Date | null;
  }>(sql`
    select customer_id, period_from::text, period_to::text, expires_at, revoked_at
    from statement_links where token_hash = ${hashToken(token)}`);
  const link = result.rows[0];
  if (!link || link.revoked_at !== null || new Date(link.expires_at) <= new Date()) {
    throw notFound("Statement");
  }
  return { customerId: link.customer_id, periodFrom: link.period_from, periodTo: link.period_to };
}

/** CRD-19 (D-201): the customer a live statement link belongs to (the link pays their dues). */
export async function customerOfStatementLink(token: string): Promise<string> {
  return (await liveLink(token)).customerId;
}

/** PUBLIC (D-125): the statement behind a link; unknown, lapsed and revoked links are 404. */
export async function publicStatement(token: string): Promise<CustomerStatementDto> {
  const link = await liveLink(token);
  const report = await statement(null, link.customerId, {
    from: link.periodFrom,
    to: link.periodTo,
  });
  // Staff names and internal notes stay inside the shop.
  return {
    ...report,
    entries: report.entries.map((entry) => ({ ...entry, createdBy: null, note: null })),
  };
}

// CRD-08 (D-228): due reminders -----------------------------------------------------------------

const DUE_REMINDER = "customer";

/** Whether a due state is reminded today under the settings (pure, for the job and its tests). */
export function dueReminderToday(
  dueDate: string,
  today: string,
  rules: { readonly daysBefore: number; readonly overdueEveryDays: number },
): boolean {
  if (dueDate >= today) return addBusinessDays(today, rules.daysBefore) === dueDate;
  const late = daysBetween(dueDate, today);
  return late === 1 || (rules.overdueEveryDays > 0 && (late - 1) % rules.overdueEveryDays === 0);
}

function reminderSms(state: ledgerRepository.DueStateRow, phone: string) {
  return {
    to: phone,
    template: "due_reminder" as const,
    values: {
      name: state.name,
      amount: smsMoney(state.amountPaisa),
      due_date: state.dueDate,
      balance: smsMoney(state.balancePaisa),
    },
    related: { type: DUE_REMINDER, id: state.customerId },
  };
}

/**
 * CRD-08: each morning, a reminder to every credit customer whose earliest open invoice falls due
 * in `daysBefore` days, became overdue yesterday, or has stayed overdue another
 * `overdueEveryDays`; one scheduled reminder a customer a day.
 */
export async function sendDueReminders(
  now = new Date(),
): Promise<{ due: number; sent: number; failed: number; skipped: number }> {
  const result = { due: 0, sent: 0, failed: 0, skipped: 0 };
  const rules = await getSetting("credit.dueReminders");
  if (!rules.enabled) return result;
  const today = businessDateOf(now);
  const [states, reminded] = await Promise.all([
    ledgerRepository.dueStates(db, today),
    ledgerRepository.remindedCustomers(db, businessDateStart(today), businessDateEnd(today)),
  ]);
  const due = states.filter((state) => dueReminderToday(state.dueDate, today, rules));
  result.due = due.length;
  await due.reduce(async (previous, state) => {
    await previous;
    if (!state.phone || reminded.has(state.customerId)) {
      result.skipped += 1;
      return;
    }
    try {
      const sms = await sendSms(reminderSms(state, state.phone));
      if (sms.status === "failed") result.failed += 1;
      else result.sent += 1;
    } catch (error) {
      result.failed += 1;
      logger.error({ err: error, customerId: state.customerId }, "due reminder failed");
    }
  }, Promise.resolve());
  return result;
}

/** CRD-08: staff send a customer a due reminder now (audited; rate-limited at the route). */
export async function sendDueReminderNow(
  context: AuthedContext,
  customerId: string,
  now = new Date(),
): Promise<DueReminderSentDto> {
  const today = businessDateOf(now);
  const [account, customer, states] = await Promise.all([
    ledgerRepository.findAccount(db, customerId),
    customersRepository.findCustomer(db, customerId),
    ledgerRepository.dueStates(db, today, customerId),
  ]);
  if (!account || !customer) throw notFound("Credit account");
  const [state] = states;
  if (!state) throw ruleError(BUSINESS_RULES.NOTHING_DUE, "Nothing is open on this account");
  if (!customer.phone) {
    throw ruleError(BUSINESS_RULES.CUSTOMER_NO_PHONE, "The customer has no mobile number");
  }
  const sms = await sendSms(reminderSms(state, customer.phone));
  const overdue = state.dueDate < today;
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "credit.due_reminder_sent",
      entityType: "customer",
      entityId: customerId,
      branchId: null,
      after: {
        amountPaisa: state.amountPaisa,
        dueDate: state.dueDate,
        balancePaisa: state.balancePaisa,
        sms: sms.status,
      },
    }),
  );
  return {
    amountPaisa: state.amountPaisa,
    dueDate: state.dueDate,
    overdue,
    balancePaisa: state.balancePaisa,
    sms: { to: maskPhone(customer.phone), status: sms.status },
  };
}
