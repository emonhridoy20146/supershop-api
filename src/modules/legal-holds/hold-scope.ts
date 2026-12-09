/**
 * VAT-21 (D-241): which rows of a pruned table an active legal hold protects. Each table the
 * retention job deletes from or blanks names the column that dates a row and the columns that tie
 * it to a branch, a customer or a staff member. A row is held when an active hold covers its date
 * and is on the whole business or on one of those subjects.
 */
import { BUSINESS_TIME_ZONE } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";

interface TableScope {
  /** The column that dates a row (when it was made). */
  readonly time: string;
  readonly branch?: string;
  readonly customer?: string | ((table: SQL) => SQL);
  readonly user?: string;
}

export const HOLD_SCOPES: Readonly<Record<string, TableScope>> = {
  sessions: { time: "created_at", user: "user_id" },
  otp_codes: { time: "created_at" },
  login_challenges: { time: "created_at", user: "user_id" },
  trusted_devices: { time: "created_at", user: "user_id" },
  push_devices: { time: "created_at", user: "user_id" },
  job_runs: { time: "started_at" },
  webhook_deliveries: { time: "created_at", branch: "branch_id" },
  import_jobs: { time: "created_at", branch: "branch_id", user: "created_by" },
  notifications: { time: "created_at", branch: "branch_id", user: "user_id" },
  sms_messages: { time: "created_at", branch: "branch_id", customer: "customer_id" },
  channel_messages: {
    time: "created_at",
    branch: "branch_id",
    customer: "customer_id",
    user: "user_id",
  },
  whatsapp_conversations: { time: "created_at", branch: "branch_id", customer: "customer_id" },
  whatsapp_messages: {
    time: "created_at",
    branch: "branch_id",
    customer: (table) =>
      sql`(select c.customer_id from whatsapp_conversations c where c.id = ${table}.conversation_id)`,
  },
  campaign_messages: { time: "created_at", customer: "customer_id" },
  carts: { time: "created_at", branch: "branch_id", customer: "customer_id" },
  held_carts: { time: "created_at", branch: "branch_id", user: "cashier_id" },
};

function subjectMatch(kind: string, column: SQL | null): SQL | null {
  return column ? sql`(h.subject_type = ${kind} and h.subject_id = ${column})` : null;
}

/**
 * `not exists (an active hold covering this row)` for rows of `table`, to add to a retention
 * condition. Throws for a table without a scope, so a new policy must say how holds reach it.
 */
export function notHeld(table: string): SQL {
  const scope = HOLD_SCOPES[table];
  if (!scope) throw new Error(`No legal-hold scope for table ${table} (hold-scope.ts)`);
  const name = sql`${sql.identifier(table)}`;
  const column = (field: string | undefined): SQL | null =>
    field ? sql`${name}.${sql.identifier(field)}` : null;
  const customer =
    typeof scope.customer === "function" ? scope.customer(name) : column(scope.customer);
  const subjects = [
    sql`h.subject_type = 'business'`,
    subjectMatch("branch", column(scope.branch)),
    subjectMatch("customer", customer),
    subjectMatch("user", column(scope.user)),
  ].filter((part): part is SQL => part !== null);
  const day = sql`(${name}.${sql.identifier(scope.time)} at time zone ${BUSINESS_TIME_ZONE})::date`;
  return sql`not exists (select 1 from legal_holds h
    where h.released_at is null
      and ${day} >= h.period_from and ${day} <= coalesce(h.period_to, 'infinity'::date)
      and (${sql.join(subjects, sql` or `)}))`;
}

/** Whether a month (`YYYY-MM`) has a day inside any of these hold periods. */
export function monthHeld(
  month: string,
  periods: readonly { readonly periodFrom: string; readonly periodTo: string | null }[],
): boolean {
  const first = `${month}-01`;
  const last = `${month}-31`;
  return periods.some(
    (period) => period.periodFrom <= last && (period.periodTo === null || period.periodTo >= first),
  );
}
