/**
 * NTF-01/02/04: sending SMS. Every message is rendered from its template (the shop's text, else
 * the default), counted in parts, priced (`sms.costPerSegmentPaisa`), checked against the
 * monthly budget (`sms.monthlyBudgetPaisa`) and logged in `sms_messages` before the gateway is
 * called; the row then records sent or failed. Over the budget, messages are logged as skipped —
 * except sign-in codes, which are always sent. The owner is told when the month's spend passes
 * 80 % and 100 %. An OTP's code is never stored: its logged body has the code masked.
 */
import {
  smsRouteFor,
  addPaisa,
  BUSINESS_RULES,
  consentAllows,
  consentPurposeOf,
  businessDateEnd,
  businessDateOf,
  businessDateStart,
  divRoundHalfUp,
  formatTakaPlain,
  isBdMobile,
  maskPhone,
  monthRange,
  normalizeBdPhone,
  paisa,
  renderSmsTemplate,
  SMS_STATUSES,
  SMS_TEMPLATE_KEYS,
  SMS_TEMPLATES,
  smsSegments,
  subtractPaisa,
  unknownSmsPlaceholders,
  type SmsBudgetDto,
  type SmsMessageDto,
  type SmsStatus,
  type SmsTemplateDto,
  type SmsTemplateKey,
} from "@supershop/shared";
import { db } from "../../db/client";
import { ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { effectiveEventsOf } from "../messaging/consents.service";
import { promoProblem } from "../messaging/promo-guard";
import { getSetting } from "../org/settings.service";
import { smsFallbackProvider, smsProvider } from "./provider";
import * as smsRepository from "./sms.repository";
import type { SmsMessageRow } from "./sms.repository";

export interface SendSmsInput {
  readonly to: string;
  readonly template: SmsTemplateKey;
  readonly values: Readonly<Record<string, string>>;
  readonly branchId?: string | null;
  readonly related?: { readonly type: string; readonly id: string };
  /** MKT-11: the customer it is for; found by the number when left out. */
  readonly customerId?: string | null;
  /** INT-04: the failed message on another channel this SMS replaces. */
  readonly fallbackOfId?: string | null;
}

export interface SendSmsResult {
  readonly id: string;
  readonly status: SmsStatus;
}

/** SMS money: "Tk 1,230.00" keeps a message in plain characters (৳ would make it Unicode). */
export function smsMoney(amountPaisa: number): string {
  return `Tk ${formatTakaPlain(paisa(amountPaisa))}`;
}

function monthBounds(month: string) {
  const { from, to } = monthRange(month);
  return { start: businessDateStart(from), end: businessDateEnd(to) };
}

async function templateBody(key: SmsTemplateKey): Promise<string> {
  const override = await smsRepository.templateOverride(db, key);
  return override?.body ?? SMS_TEMPLATES[key].defaultBody;
}

/** The trading name: what customers know the shop by. */
export async function shopName(): Promise<string> {
  return (await smsRepository.businessName(db)) ?? "SuperShop";
}

/**
 * A template rendered for any channel (INT-04): the text to send, the text to keep (an OTP's code
 * masked) and the values with the shop's name.
 */
export async function renderMessage(
  key: SmsTemplateKey,
  input: Readonly<Record<string, string>>,
): Promise<{ text: string; logged: string; values: Readonly<Record<string, string>> }> {
  const values: Readonly<Record<string, string>> = { shop: await shopName(), ...input };
  const body = await templateBody(key);
  const text = renderSmsTemplate(body, values);
  const logged =
    SMS_TEMPLATES[key].purpose === "otp"
      ? renderSmsTemplate(body, { ...values, code: "*".repeat(values.code?.length ?? 6) })
      : text;
  return { text, logged, values };
}

/** Sends one SMS (or logs why it was not sent). Never throws for a gateway failure. */
export async function sendSms(input: SendSmsInput): Promise<SendSmsResult> {
  const definition = SMS_TEMPLATES[input.template];
  const id = newId();
  const to = normalizeBdPhone(input.to);
  const values: Readonly<Record<string, string>> = { shop: await shopName(), ...input.values };
  const body = await templateBody(input.template);
  const text = renderSmsTemplate(body, values);
  // The code of a sign-in message is never stored or logged.
  const logged =
    definition.purpose === "otp"
      ? renderSmsTemplate(body, { ...values, code: "*".repeat(values.code?.length ?? 6) })
      : text;
  const segments = smsSegments(text);
  // NTF-05: codes and transactional messages go masked, promotions non-masked.
  const route = smsRouteFor(definition.purpose);
  const costPaisa = Number(
    paisa(
      segments *
        (await getSetting(
          route === "masking" ? "sms.costPerSegmentPaisa" : "sms.nonMaskingCostPerSegmentPaisa",
          undefined,
          db,
        )),
    ),
  );
  const provider = smsProvider();
  const base = {
    id,
    toPhone: to ?? input.to.slice(0, 20),
    template: input.template,
    purpose: definition.purpose,
    body: logged,
    provider: provider.name,
    route,
    segments,
    costPaisa,
    branchId: input.branchId ?? null,
    relatedType: input.related?.type ?? null,
    relatedId: input.related?.id ?? null,
    customerId:
      input.customerId !== undefined
        ? input.customerId
        : to
          ? await smsRepository.customerIdByPhone(db, to)
          : null,
    fallbackOfId: input.fallbackOfId ?? null,
  };
  if (!to || !isBdMobile(to)) {
    await smsRepository.insertMessage(db, {
      ...base,
      status: "failed",
      costPaisa: 0,
      error: "Not a Bangladeshi mobile number",
    });
    return { id, status: "failed" };
  }

  // CUS-07 (D-166): a customer who withdrew consent for this purpose gets no SMS.
  const consentPurpose = consentPurposeOf(definition.purpose);
  if (base.customerId && consentPurpose) {
    const events = await effectiveEventsOf(db, base.customerId);
    if (!consentAllows(events, consentPurpose, "sms")) {
      await smsRepository.insertMessage(db, {
        ...base,
        status: "skipped",
        costPaisa: 0,
        error: "The customer has not agreed to these messages",
      });
      return { id, status: "skipped" };
    }
  }

  // NTF-06 (D-212): promotions only in the send window, once a day, never to a listed number.
  if (definition.purpose === "marketing") {
    const problem = await promoProblem({
      channel: "sms",
      customerId: base.customerId,
      phone: to,
    });
    if (problem) {
      await smsRepository.insertMessage(db, {
        ...base,
        status: "skipped",
        costPaisa: 0,
        error: problem,
      });
      return { id, status: "skipped" };
    }
  }

  const month = businessDateOf(new Date()).slice(0, 7);
  const { start, end } = monthBounds(month);
  const budget = await getSetting("sms.monthlyBudgetPaisa", undefined, db);
  const spent = await smsRepository.spentBetween(db, start, end);
  if (definition.purpose !== "otp" && addPaisa(paisa(spent), paisa(costPaisa)) > budget) {
    await smsRepository.insertMessage(db, {
      ...base,
      status: "skipped",
      costPaisa: 0,
      error: "The monthly SMS budget is used up",
    });
    await alertBudget(month, budget, spent);
    return { id, status: "skipped" };
  }

  await smsRepository.insertMessage(db, { ...base, status: "queued" });
  const request = { messageId: id, to, text, template: input.template, route };
  let result = await provider.send(request);
  // INT-04 (D-166): a failed send goes once more through the second gateway, if there is one.
  const fallback = result.ok ? null : smsFallbackProvider();
  let usedProvider = provider.name;
  if (!result.ok && fallback) {
    const first = result.error;
    result = await fallback.send(request);
    usedProvider = fallback.name;
    if (!result.ok)
      result = { ok: false, error: `${first}; ${fallback.name}: ${result.error}`.slice(0, 600) };
    logger.warn({ smsId: id, provider: provider.name, fallback: fallback.name }, "sms failover");
  }
  if (result.ok) {
    await smsRepository.updateMessage(db, id, {
      status: "sent",
      provider: usedProvider,
      providerRef: result.providerRef,
      sentAt: new Date(),
    });
    await alertBudget(month, budget, addPaisa(paisa(spent), paisa(costPaisa)));
    return { id, status: "sent" };
  }
  await smsRepository.updateMessage(db, id, {
    status: "failed",
    provider: usedProvider,
    costPaisa: 0,
    error: result.error,
  });
  logger.warn({ smsId: id, to: maskPhone(to), template: input.template }, "sms not sent");
  return { id, status: "failed" };
}

/** Tells the owner once a month when spend passes 80 % and again at 100 % of the budget. */
async function alertBudget(month: string, budget: number, spent: number): Promise<void> {
  if (budget <= 0) return;
  for (const [level, share] of [
    [100, 10_000],
    [80, 8_000],
  ] as const) {
    if (spent * 10_000 < budget * share) continue;
    await notify(db, {
      audience: { roleKey: "owner" },
      branchId: null,
      type: "sms.budget",
      title:
        level === 100
          ? "The monthly SMS budget is used up; only sign-in codes are being sent"
          : "80 % of the monthly SMS budget is used",
      link: "/settings/sms",
      data: { month, level, budgetPaisa: budget, spentPaisa: spent },
      key: `sms.budget:${month}:${level}`,
    });
    return;
  }
}

// ---------------------------------------------------------------------------------------------
// Log, budget and templates (back office)

function messageDto(row: SmsMessageRow): SmsMessageDto {
  return {
    id: row.id,
    toPhone: maskPhone(row.toPhone),
    template: row.template,
    purpose: row.purpose,
    route: row.route,
    body: row.body,
    status: row.status,
    provider: row.provider,
    segments: row.segments,
    costPaisa: row.costPaisa,
    error: row.error,
    relatedType: row.relatedType,
    relatedId: row.relatedId,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
  };
}

export async function listMessages(
  _context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: { direction: "asc" | "desc" };
    from?: string | undefined;
    to?: string | undefined;
    status?: SmsStatus | undefined;
    purpose?: "otp" | "transactional" | "marketing" | undefined;
    template?: SmsTemplateKey | undefined;
  },
): Promise<{ rows: SmsMessageDto[]; total: number }> {
  const { rows, total } = await smsRepository.listMessages(
    db,
    {
      start: query.from ? businessDateStart(query.from) : undefined,
      end: query.to ? businessDateEnd(query.to) : undefined,
      status: query.status,
      purpose: query.purpose,
      template: query.template,
    },
    { ...pageWindow(query), descending: query.sort.direction === "desc" },
  );
  return { rows: rows.map(messageDto), total };
}

export async function budget(
  _context: AuthedContext,
  query: { month?: string | undefined },
): Promise<SmsBudgetDto> {
  const month = query.month ?? businessDateOf(new Date()).slice(0, 7);
  const { start, end } = monthBounds(month);
  const [budgetPaisa, spentPaisa, counts] = await Promise.all([
    getSetting("sms.monthlyBudgetPaisa", undefined, db),
    smsRepository.spentBetween(db, start, end),
    smsRepository.countsBetween(db, start, end),
  ]);
  const byStatus = Object.fromEntries(SMS_STATUSES.map((status) => [status, 0])) as Record<
    SmsStatus,
    number
  >;
  for (const row of counts) byStatus[row.status] = row.n;
  return {
    month,
    budgetPaisa,
    spentPaisa,
    remainingPaisa:
      budgetPaisa > spentPaisa ? subtractPaisa(paisa(budgetPaisa), paisa(spentPaisa)) : 0,
    usedBp:
      budgetPaisa > 0
        ? Number(divRoundHalfUp(BigInt(spentPaisa) * 10_000n, BigInt(budgetPaisa)))
        : 0,
    counts: byStatus,
  };
}

export async function templates(_context: AuthedContext): Promise<SmsTemplateDto[]> {
  const overrides = new Map(
    (await smsRepository.templateOverrides(db)).map((row) => [row.key, row]),
  );
  return SMS_TEMPLATE_KEYS.map((key) => {
    const definition = SMS_TEMPLATES[key];
    const override = overrides.get(key);
    return {
      key,
      label: definition.label,
      purpose: definition.purpose,
      placeholders: definition.placeholders,
      body: override?.body ?? definition.defaultBody,
      defaultBody: definition.defaultBody,
      isDefault: !override,
      updatedAt: override?.updatedAt.toISOString() ?? null,
    };
  });
}

/** Changes a template's text, or (`null`) puts its default back. */
export async function updateTemplate(
  context: AuthedContext,
  key: SmsTemplateKey,
  body: string | null,
): Promise<SmsTemplateDto> {
  if (body !== null) {
    const unknown = unknownSmsPlaceholders(key, body);
    if (unknown.length > 0) {
      throw ruleError(
        BUSINESS_RULES.SMS_TEMPLATE_INVALID,
        `This message cannot use ${unknown.map((name) => `{${name}}`).join(", ")}`,
        { unknown, allowed: SMS_TEMPLATES[key].placeholders },
      );
    }
    if (key === "otp" && !body.includes("{code}")) {
      throw ruleError(
        BUSINESS_RULES.SMS_TEMPLATE_INVALID,
        "The sign-in message must contain {code}",
        {
          unknown: [],
          allowed: SMS_TEMPLATES[key].placeholders,
        },
      );
    }
  }
  await db.transaction(async (tx) => {
    const before = await smsRepository.templateOverride(tx, key);
    if (body === null) await smsRepository.deleteTemplate(tx, key);
    else await smsRepository.saveTemplate(tx, key, body, context.actor.id);
    await audit.record(tx, context, {
      action: "sms_template.updated",
      entityType: "sms_template",
      entityId: null,
      branchId: null,
      before: { key, body: before?.body ?? SMS_TEMPLATES[key].defaultBody },
      after: { key, body: body ?? SMS_TEMPLATES[key].defaultBody },
    });
  });
  const all = await templates(context);
  const updated = all.find((template) => template.key === key);
  if (!updated) throw new Error("template vanished");
  return updated;
}

/** RPT-08: from this time (Dhaka) the summary goes even if a shift was left open. */
const SUMMARY_FALLBACK_MINUTES = 23 * 60 + 45;
const MINUTE_MS = 60_000;

/**
 * RPT-08 (D-228): the summary is due once the day's last shift has closed — every shift of the
 * day, and any left over from earlier days, is closed and at least one was opened — or, failing
 * that, at 23:45 so the owner always gets it.
 */
export function ownerSummaryDue(
  state: { readonly today: number; readonly open: number },
  now: Date,
): boolean {
  const minutes = (now.getTime() - businessDateStart(businessDateOf(now)).getTime()) / MINUTE_MS;
  return (state.today > 0 && state.open === 0) || minutes >= SUMMARY_FALLBACK_MINUTES;
}

/**
 * NTF-02, RPT-08: when `sms.ownerDailySummary` is on, the day's figures to every owner with a
 * mobile, after the last shift of the day closes (checked every 15 minutes in the evening); each
 * owner gets it once a day.
 */
export async function sendOwnerDailySummary(
  now = new Date(),
): Promise<{ sent: number; skipped: number; waiting: boolean }> {
  const idle = { sent: 0, skipped: 0, waiting: false };
  if (!(await getSetting("sms.ownerDailySummary", undefined, db))) return idle;
  const date = businessDateOf(now);
  if (!ownerSummaryDue(await smsRepository.dayShiftState(db, date), now)) {
    return { ...idle, waiting: true };
  }
  const done = await smsRepository.summarisedOwners(
    db,
    businessDateStart(date),
    businessDateEnd(date),
  );
  const owners = (await smsRepository.ownerPhones(db)).filter((owner) => !done.has(owner.id));
  if (owners.length === 0) return idle;
  const figures = await smsRepository.daySummary(db, date);
  let sent = 0;
  let skipped = 0;
  for (const owner of owners) {
    const result = await sendSms({
      to: owner.phone,
      template: "owner_daily_summary",
      values: {
        date,
        sales: smsMoney(subtractPaisa(paisa(figures.salesPaisa), paisa(figures.returnsPaisa))),
        bills: String(figures.bills),
        cash: smsMoney(figures.cashPaisa),
        receivable: smsMoney(figures.receivablePaisa),
      },
      related: { type: "user", id: owner.id },
    });
    if (result.status === "sent") sent += 1;
    else skipped += 1;
  }
  return { sent, skipped, waiting: false };
}
