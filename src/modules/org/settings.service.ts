import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  SETTING_DEFINITIONS,
  type CustomerDisplaySettingsDto,
  type PaymentMethod,
  type PaymentSettingsDto,
  type ReceiptSettingsDto,
  isSettingKey,
  SETTING_KEYS,
  settingDefinition,
  type SettingDto,
  type SettingKey,
  type SettingValue,
} from "@supershop/shared";
import { isEnabled } from "../platform/feature-flags.service";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { ipAllowed } from "../../lib/ip-ranges";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { fileRef, requireFileFor } from "../files/files.service";
import { loadVisible as loadVisibleBranch } from "./branches.service";
import * as cashAccountsRepository from "../payments/cash-accounts.repository";
import * as settingsRepository from "./settings.repository";
import type { SettingRow } from "./settings.repository";

function toDto(
  key: SettingKey,
  global: SettingRow | undefined,
  branch: SettingRow | undefined,
): SettingDto {
  const definition = settingDefinition(key);
  const source = branch ? "branch" : global ? "global" : "default";
  const value = branch ? branch.value : global ? global.value : definition.defaultValue;
  return {
    key,
    label: definition.label,
    description: definition.description,
    group: definition.group,
    branchOverride: definition.branchOverride,
    ownerOnly: definition.ownerOnly === true,
    value,
    source,
    globalValue: global ? global.value : definition.defaultValue,
    branchValue: branch ? branch.value : null,
    defaultValue: definition.defaultValue,
    updatedAt: (branch ?? global)?.updatedAt.toISOString() ?? null,
  };
}

function assertKey(key: string): SettingKey {
  if (!isSettingKey(key)) throw notFound("Setting");
  return key;
}

async function assertBranch(context: AuthedContext, branchId: string): Promise<void> {
  const scope = context.actor.branchIds;
  if (scope !== "all" && !scope.has(branchId))
    throw forbidden("You do not have access to this branch");
  await loadVisibleBranch(context, branchId);
}

/** Every setting with the value in force globally, or for one branch when given. */
export async function list(context: AuthedContext, branchId?: string): Promise<SettingDto[]> {
  if (branchId) await assertBranch(context, branchId);
  const rows = await settingsRepository.listSettings(db, branchId);
  return SETTING_KEYS.map((key) =>
    toDto(
      key,
      rows.find((row) => row.key === key && row.scope === "global"),
      branchId ? rows.find((row) => row.key === key && row.scope === "branch") : undefined,
    ),
  );
}

/** The value in force for a branch (or globally): branch override, else global, else default. */
export async function getSetting<K extends SettingKey>(
  key: K,
  branchId?: string,
  database: DbOrTx = db,
): Promise<SettingValue<K>> {
  const definition = settingDefinition(key);
  const branchRow =
    branchId && definition.branchOverride
      ? await settingsRepository.findSetting(database, key, branchId)
      : undefined;
  const row = branchRow ?? (await settingsRepository.findSetting(database, key, null));
  const parsed = definition.schema.safeParse(row ? row.value : definition.defaultValue);
  return (parsed.success ? parsed.data : definition.defaultValue) as SettingValue<K>;
}

/** 06 §12a (D-232): an allow-list that would shut out the network saving it is refused. */
function assertNoLockout(context: AuthedContext, key: SettingKey, value: unknown): void {
  if (key !== "security.backOfficeIpAllowList") return;
  const policy = SETTING_DEFINITIONS["security.backOfficeIpAllowList"].schema.parse(value);
  if (!policy.enabled || ipAllowed(context.ip, policy.ranges)) return;
  throw ruleError(
    BUSINESS_RULES.IP_ALLOWLIST_LOCKOUT,
    `Add this network (${context.ip ?? "unknown"}) to the list first, or you would be shut out`,
    { ip: context.ip },
  );
}

/** PAY-11 (D-203): the central Bangla QR settlement account must be an active bank account. */
async function assertSettingAccounts(key: SettingKey, value: unknown): Promise<void> {
  if (key !== "payments.banglaQrSettlementAccountId" || typeof value !== "string") return;
  const account = await cashAccountsRepository.findAccount(db, value);
  if (!account || account.type !== "bank" || !account.isActive) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "value", message: "Choose an active bank account" },
    ]);
  }
}

/** Settings that name uploaded pictures must name files of the right kind (CFD-02, CFD-04). */
async function assertSettingFiles(key: SettingKey, value: unknown): Promise<void> {
  const wanted: { id: string; purpose: "display_image" | "payment_qr"; path: string }[] = [];
  if (key === "display.logoFileId" && typeof value === "string" && value !== "") {
    wanted.push({ id: value, purpose: "display_image", path: "value" });
  }
  if (key === "display.idleImageFileIds" && Array.isArray(value)) {
    value.forEach((id, index) => {
      if (typeof id === "string") {
        wanted.push({ id, purpose: "display_image", path: `value.${index}` });
      }
    });
  }
  if (key === "payments.qrImages") {
    const rows = SETTING_DEFINITIONS["payments.qrImages"].schema.parse(value);
    rows.forEach((row, index) =>
      wanted.push({ id: row.fileId, purpose: "payment_qr", path: `value.${index}.fileId` }),
    );
  }
  for (const file of wanted) await requireFileFor(file.id, file.purpose, file.path);
}

/** The branch's customer display (CFD-02) with the pictures' addresses. */
export async function displaySettings(
  branchId: string,
  database: DbOrTx = db,
): Promise<CustomerDisplaySettingsDto> {
  const logoId = await getSetting("display.logoFileId", branchId, database);
  const imageIds = await getSetting("display.idleImageFileIds", branchId, database);
  const logo = await fileRef(logoId === "" ? null : logoId, database);
  const idleImages = [];
  for (const id of imageIds) {
    const ref = await fileRef(id, database);
    if (ref) idleImages.push({ fileId: ref.id, url: ref.url });
  }
  return {
    logo: logo ? { fileId: logo.id, url: logo.url } : null,
    idleImages,
    idleImageSeconds: await getSetting("display.idleImageSeconds", branchId, database),
  };
}

/** The branch's receipt layout (ORG-06): the `receipt.*` settings, read one after another. */
export async function receiptSettings(
  branchId: string,
  database: DbOrTx = db,
): Promise<ReceiptSettingsDto> {
  return {
    headerText: await getSetting("receipt.headerText", branchId, database),
    footerText: await getSetting("receipt.footerText", branchId, database),
    paperWidthMm: await getSetting("receipt.paperWidthMm", branchId, database),
    showSavings: await getSetting("receipt.showSavings", branchId, database),
    showPoints: await getSetting("receipt.showPoints", branchId, database),
    showCashier: await getSetting("receipt.showCashier", branchId, database),
    showBarcode: await getSetting("receipt.showBarcode", branchId, database),
    showReceiptLinkQr: await getSetting("receipt.showReceiptLinkQr", branchId, database),
  };
}

/** The branch's payment set-up (ORG-07). */
export async function paymentSettings(
  branchId: string,
  database: DbOrTx = db,
): Promise<PaymentSettingsDto> {
  const qrImages = [];
  for (const row of await getSetting("payments.qrImages", branchId, database)) {
    const ref = await fileRef(row.fileId, database);
    if (ref) qrImages.push({ method: row.method, fileId: ref.id, url: ref.url });
  }
  return {
    enabledMethods: await getSetting("payments.enabledMethods", branchId, database),
    accounts: await getSetting("payments.accounts", branchId, database),
    qrImages,
    dynamicBanglaQr:
      (await getSetting("payments.banglaQrMerchant", branchId, database)) !== null &&
      (await isEnabled("pos.dynamicBanglaQr", branchId, database)),
  };
}

/** Refuses a payment method the branch does not take (ORG-07). */
export async function assertMethodsEnabled(
  branchId: string,
  methods: readonly PaymentMethod[],
  database: DbOrTx = db,
): Promise<void> {
  const enabled = new Set<PaymentMethod>(
    await getSetting("payments.enabledMethods", branchId, database),
  );
  const refused = [...new Set(methods)].filter((method) => !enabled.has(method));
  if (refused.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_METHOD_DISABLED,
      `This branch does not take ${refused.join(", ")}`,
      { methods: refused },
    );
  }
}

/** Changes a setting globally or for one branch; validated by its schema and audited. */
export async function update(
  context: AuthedContext,
  rawKey: string,
  body: { value: unknown; branchId?: string | undefined; ifUnmodifiedSince?: string | undefined },
): Promise<SettingDto> {
  const key = assertKey(rawKey);
  const definition = settingDefinition(key);
  // D-272: a control over the owner's own powers is changed by the owner in person only.
  if (definition.ownerOnly && (!context.actor.isOwner || context.actor.apiKeyId !== undefined)) {
    throw forbidden("Only the owner can change this setting");
  }
  const branchId = body.branchId ?? null;
  if (branchId !== null) {
    if (!definition.branchOverride) {
      throw ruleError(
        BUSINESS_RULES.SETTING_NOT_BRANCH_SCOPED,
        "This setting applies to every branch alike",
      );
    }
    await assertBranch(context, branchId);
  } else if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can change company-wide settings");
  }
  const parsed = definition.schema.safeParse(body.value);
  if (!parsed.success) {
    throw new AppError(
      "VALIDATION_FAILED",
      "Check the highlighted fields",
      parsed.error.issues.map((issue) => ({
        path: ["value", ...issue.path.map(String)].join("."),
        message: issue.message,
      })),
    );
  }
  await assertSettingFiles(key, parsed.data);
  await assertSettingAccounts(key, parsed.data);
  assertNoLockout(context, key, parsed.data);
  const current = await settingsRepository.findSetting(db, key, branchId);
  if (
    current &&
    body.ifUnmodifiedSince &&
    current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
  ) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this setting. Reload and try again.",
    );
  }
  await db.transaction(async (tx) => {
    const saved = await settingsRepository.upsertSetting(tx, {
      id: current?.id ?? newId(),
      key,
      branchId,
      value: parsed.data,
      updatedBy: context.actor.id,
      at: new Date(),
    });
    await audit.record(tx, context, {
      action: "setting.changed",
      entityType: "setting",
      entityId: saved.id,
      branchId,
      before: { key, value: current ? current.value : branchId ? null : definition.defaultValue },
      after: { key, value: parsed.data },
    });
  });
  const [dto] = (await list(context, branchId ?? undefined)).filter(
    (setting) => setting.key === key,
  );
  if (!dto) throw notFound("Setting");
  return dto;
}

/** Removes a branch override so the branch follows the global value again. */
export async function removeOverride(
  context: AuthedContext,
  rawKey: string,
  branchId: string,
): Promise<SettingDto> {
  const key = assertKey(rawKey);
  await assertBranch(context, branchId);
  await db.transaction(async (tx) => {
    const deleted = await settingsRepository.deleteBranchSetting(tx, key, branchId);
    if (deleted) {
      await audit.record(tx, context, {
        action: "setting.override_removed",
        entityType: "setting",
        entityId: deleted.id,
        branchId,
        before: { key, value: deleted.value },
      });
    }
  });
  const [dto] = (await list(context, branchId)).filter((setting) => setting.key === key);
  if (!dto) throw notFound("Setting");
  return dto;
}
