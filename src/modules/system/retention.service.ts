/**
 * OPS-09 (D-235): retention per data class. Financial and VAT records, the audit log and
 * compliance evidence are kept (VAT-08: 12 years, never deleted by the system). Security records,
 * operational logs and abandoned carts are deleted after the time set in
 * `security.dataRetention`; sent-message content is blanked (the row, its count and its cost
 * stay for the messaging reports). The `data-retention` job runs it nightly in batches.
 */
import {
  type RetentionOverviewDto,
  type RetentionPolicyDto,
  type SettingValue,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notHeld } from "../legal-holds/hold-scope";
import { countActive } from "../legal-holds/legal-holds.repository";
import { getSetting } from "../org/settings.service";
import { archiveState } from "./archive.service";
import * as repo from "./system.repository";

type Retention = SettingValue<"security.dataRetention">;
type Field = keyof Retention;
type Keep = RetentionPolicyDto["keep"];

const LEGAL_YEARS = 12;
const MONTHS_PER_YEAR = 12;
export const RETENTION_JOB = "data-retention";
const BATCH_ROWS = 5000;
/** Batches per policy per run: a large first run spreads over several nights. */
const MAX_BATCHES = 200;
const DAY_MS = 86_400_000;

/** One statement of a batch; `counts` marks the statement whose rows the policy reports. */
interface Step {
  readonly sql: SQL;
  readonly counts: boolean;
}

interface Policy extends Omit<RetentionPolicyDto, "keep" | "settingField"> {
  readonly settingField: Field | null;
  /**
   * One batch for records older than `cutoff`, run in order in one transaction: children
   * before their parents (the foreign keys restrict deletes row by row).
   */
  readonly batch?: (cutoff: Date) => readonly Step[];
}

const kept = (
  key: string,
  dataClass: RetentionPolicyDto["dataClass"],
  label: string,
  description: string,
  tables: readonly string[],
): Policy => ({ key, dataClass, label, description, tables, action: "keep", settingField: null });

/**
 * The ids of one batch of `table` matching `condition`, the same set within a transaction. Rows an
 * active legal hold covers are never in a batch (VAT-21, D-241).
 */
const batchIds = (table: string, condition: SQL): SQL =>
  sql`select id from ${sql.identifier(table)} where ${condition} and ${notHeld(table)}
    order by id limit ${BATCH_ROWS}`;

/** Deletes a batch of rows of `table` matching `condition`. */
const deleteBatch = (table: string, condition: SQL): Step => ({
  sql: sql`delete from ${sql.identifier(table)} where id in (${batchIds(table, condition)})`,
  counts: true,
});

/** Updates a batch of rows of `table` matching `condition`. */
const updateBatch = (table: string, set: SQL, condition: SQL): Step => ({
  sql: sql`update ${sql.identifier(table)} set ${set} where id in (${batchIds(table, condition)})`,
  counts: true,
});

export const RETENTION_POLICIES: readonly Policy[] = [
  kept(
    "financial",
    "financial",
    "Sales, stock, accounts and VAT",
    "Posted documents and every ledger: kept immutable for 12 years (VAT-08), never removed by the system.",
    [
      "sales",
      "sale_items",
      "sale_payments",
      "stock_movements",
      "journal_entries",
      "journal_lines",
      "cash_movements",
      "customer_ledger",
      "supplier_ledger",
      "ad_events",
      "edi_messages",
    ],
  ),
  kept("audit", "audit", "Audit log", "Every audited change: kept for 12 years with the records.", [
    "audit_log",
    "assistant_messages",
    "pos_events",
  ]),
  kept(
    "compliance",
    "compliance",
    "Compliance evidence",
    "Food-safety logs, the dispensing register and complaint case logs: kept for 12 years.",
    ["temperature_logs", "dispense_entries", "consumer_case_events", "hr_case_events"],
  ),
  {
    key: "sessions",
    dataClass: "security",
    label: "Ended sign-in sessions",
    description:
      "Sessions signed out or expired; a session behind a view-as-user record is kept with it.",
    tables: ["sessions"],
    action: "delete",
    settingField: "securityRecordsDays",
    batch: (cutoff) => [
      deleteBatch(
        "sessions",
        sql`least(coalesce(revoked_at, 'infinity'), expires_at, last_seen_at + idle_timeout_minutes * interval '1 minute') < ${cutoff}
          and not exists (select 1 from impersonations i where i.session_id = sessions.id)`,
      ),
    ],
  },
  {
    key: "one-time-codes",
    dataClass: "security",
    label: "One-time codes and sign-in challenges",
    description: "SMS codes and authenticator challenges, used or expired.",
    tables: ["otp_codes", "login_challenges"],
    action: "delete",
    settingField: "securityRecordsDays",
    batch: (cutoff) => [
      deleteBatch("otp_codes", sql`expires_at < ${cutoff}`),
      deleteBatch("login_challenges", sql`expires_at < ${cutoff}`),
    ],
  },
  {
    key: "devices",
    dataClass: "security",
    label: "Remembered devices and push registrations",
    description: "Remembered devices past their expiry; app push registrations revoked or silent.",
    tables: ["trusted_devices", "push_devices"],
    action: "delete",
    settingField: "securityRecordsDays",
    batch: (cutoff) => [
      deleteBatch("trusted_devices", sql`expires_at < ${cutoff}`),
      deleteBatch("push_devices", sql`coalesce(revoked_at, last_seen_at) < ${cutoff}`),
    ],
  },
  {
    key: "job-runs",
    dataClass: "operational",
    label: "Background job runs",
    description: "The run log of scheduled jobs (finished runs).",
    tables: ["job_runs"],
    action: "delete",
    settingField: "operationalLogMonths",
    batch: (cutoff) => [
      deleteBatch("job_runs", sql`started_at < ${cutoff} and status <> 'running'`),
    ],
  },
  {
    key: "webhook-deliveries",
    dataClass: "operational",
    label: "Webhook deliveries",
    description: "Outbound webhook calls that were delivered or given up.",
    tables: ["webhook_deliveries"],
    action: "delete",
    settingField: "operationalLogMonths",
    batch: (cutoff) => [
      deleteBatch(
        "webhook_deliveries",
        sql`status in ('delivered', 'gave_up') and updated_at < ${cutoff}`,
      ),
    ],
  },
  {
    key: "imports",
    dataClass: "operational",
    label: "Import files",
    description: "Uploaded import files and their checked rows, after they were last touched.",
    tables: ["import_jobs"],
    action: "delete",
    settingField: "operationalLogMonths",
    batch: (cutoff) => [deleteBatch("import_jobs", sql`updated_at < ${cutoff}`)],
  },
  {
    key: "notifications",
    dataClass: "operational",
    label: "In-app notifications",
    description: "Notifications and who read them.",
    tables: ["notifications", "notification_reads"],
    action: "delete",
    settingField: "operationalLogMonths",
    batch: (cutoff) => {
      const old = sql`created_at < ${cutoff}`;
      return [
        {
          sql: sql`delete from notification_reads where notification_id in (${batchIds("notifications", old)})`,
          counts: false,
        },
        deleteBatch("notifications", old),
      ];
    },
  },
  {
    key: "sms-content",
    dataClass: "message_content",
    label: "SMS text and numbers",
    description: "Sent SMS keep their template, status and cost; the number and text are blanked.",
    tables: ["sms_messages"],
    action: "redact",
    settingField: "messageContentMonths",
    batch: (cutoff) => [
      updateBatch(
        "sms_messages",
        sql`to_phone = '', body = ''`,
        sql`created_at < ${cutoff} and (to_phone <> '' or body <> '')`,
      ),
    ],
  },
  {
    key: "channel-content",
    dataClass: "message_content",
    label: "E-mail, push and WhatsApp message text",
    description:
      "Sent messages keep their template, status and cost; the address and text are blanked.",
    tables: ["channel_messages"],
    action: "redact",
    settingField: "messageContentMonths",
    batch: (cutoff) => [
      updateBatch(
        "channel_messages",
        sql`to_address = '', subject = null, body = ''`,
        sql`created_at < ${cutoff} and (to_address <> '' or body <> '' or subject is not null)`,
      ),
    ],
  },
  {
    key: "chat-content",
    dataClass: "message_content",
    label: "WhatsApp chats",
    description:
      "Chat messages lose their text, attachment names and shared locations; closed chats lose the customer's name and number.",
    tables: ["whatsapp_messages", "whatsapp_conversations"],
    action: "redact",
    settingField: "messageContentMonths",
    batch: (cutoff) => [
      updateBatch(
        "whatsapp_messages",
        sql`body = null, media_filename = null, lat_e_6 = null, lng_e_6 = null`,
        sql`created_at < ${cutoff} and (body is not null or media_filename is not null or lat_e_6 is not null)`,
      ),
      updateBatch(
        "whatsapp_conversations",
        sql`phone = '', profile_name = null`,
        sql`status = 'closed' and coalesce(last_message_at, closed_at) < ${cutoff} and (phone <> '' or profile_name is not null)`,
      ),
    ],
  },
  {
    key: "campaign-content",
    dataClass: "message_content",
    label: "Campaign message details",
    description: "Campaign sends keep their status and cost; the personalised details are cleared.",
    tables: ["campaign_messages"],
    action: "redact",
    settingField: "messageContentMonths",
    batch: (cutoff) => [
      updateBatch(
        "campaign_messages",
        sql`context = '{}'::jsonb`,
        sql`created_at < ${cutoff} and context <> '{}'::jsonb`,
      ),
    ],
  },
  {
    key: "carts",
    dataClass: "transient",
    label: "Abandoned carts",
    description: "Online carts and parked till carts nobody touched.",
    tables: ["carts", "cart_items", "held_carts"],
    action: "delete",
    settingField: "abandonedCartDays",
    batch: (cutoff) => {
      const old = sql`updated_at < ${cutoff}`;
      return [
        {
          sql: sql`delete from cart_items where cart_id in (${batchIds("carts", old)})`,
          counts: false,
        },
        deleteBatch("carts", old),
        deleteBatch("held_carts", old),
      ];
    },
  },
];

const UNITS: Readonly<Record<Field, Keep["unit"]>> = {
  securityRecordsDays: "days",
  operationalLogMonths: "months",
  messageContentMonths: "months",
  abandonedCartDays: "days",
  archiveAfterMonths: "months",
};

function keepOf(policy: Policy, settings: Retention): Keep {
  if (policy.settingField === null) return { amount: LEGAL_YEARS, unit: "years" };
  return { amount: settings[policy.settingField], unit: UNITS[policy.settingField] };
}

/** The instant before which a policy's records go. */
export function cutoffOf(keep: Keep, now: Date): Date {
  if (keep.unit === "days") return new Date(now.getTime() - keep.amount * DAY_MS);
  const date = new Date(now);
  date.setUTCMonth(
    date.getUTCMonth() - (keep.unit === "months" ? keep.amount : keep.amount * MONTHS_PER_YEAR),
  );
  return date;
}

/** Runs one batch's steps in one transaction; the rows of the counted steps, and the largest. */
async function runBatch(steps: readonly Step[]): Promise<{ total: number; largest: number }> {
  return db.transaction(async (tx) => {
    const counted: number[] = [];
    await steps.reduce(async (previous, step) => {
      await previous;
      const rows = await repo.executeStatement(tx, step.sql);
      if (step.counts) counted.push(rows);
    }, Promise.resolve());
    return { total: counted.reduce((sum, n) => sum + n, 0), largest: Math.max(0, ...counted) };
  });
}

/** Repeats batches until a batch is not full, or the run's cap is reached. */
async function runBatches(steps: readonly Step[], done = 0, round = 1): Promise<number> {
  const { total, largest } = await runBatch(steps);
  if (largest < BATCH_ROWS || round >= MAX_BATCHES) return done + total;
  return runBatches(steps, done + total, round + 1);
}

/** Applies every delete and redact policy; returns the rows touched per policy (audited). */
export async function applyRetention(now = new Date()): Promise<Record<string, number>> {
  const settings = await getSetting("security.dataRetention");
  const active = RETENTION_POLICIES.filter((policy) => policy.batch !== undefined);
  const counts: Record<string, number> = {};
  await active.reduce(async (previous, policy) => {
    await previous;
    const cutoff = cutoffOf(keepOf(policy, settings), now);
    counts[policy.key] = policy.batch ? await runBatches(policy.batch(cutoff)) : 0;
  }, Promise.resolve());
  await db.transaction((tx) =>
    audit.record(tx, systemContext(`job:${RETENTION_JOB}:${newId()}`), {
      action: "system.retention_applied",
      entityType: "system",
      entityId: null,
      after: { counts, settings },
    }),
  );
  return counts;
}

/** `GET /system/retention`: the policies with their periods, and the last run. */
export async function overview(): Promise<RetentionOverviewDto> {
  const settings = await getSetting("security.dataRetention");
  const last = await repo.lastJobRun(db, RETENTION_JOB);
  const detail = (last?.detail ?? {}) as Record<string, unknown>;
  const counts = Object.fromEntries(
    RETENTION_POLICIES.flatMap((policy) =>
      typeof detail[policy.key] === "number" ? [[policy.key, detail[policy.key] as number]] : [],
    ),
  );
  return {
    policies: RETENTION_POLICIES.map((policy) => ({
      key: policy.key,
      dataClass: policy.dataClass,
      label: policy.label,
      description: policy.description,
      tables: policy.tables,
      action: policy.action,
      keep: keepOf(policy, settings),
      settingField: policy.settingField,
    })),
    archive: await archiveState(settings.archiveAfterMonths),
    activeLegalHolds: await countActive(db),
    lastRun: last ? { at: last.startedAt.toISOString(), status: last.status, counts } : null,
  };
}
