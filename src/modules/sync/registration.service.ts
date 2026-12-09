/**
 * Terminal registration (docs/08 §2, DSK-03, D-252). A manager issues a one-time code for a
 * desktop counter in the back office; the counter sends it to `POST /sync/register` and gets the
 * device key, shown once and kept in Electron `safeStorage`. Registering again replaces the key
 * (the old one stops working at once); revoking it, or deactivating the counter, stops sync.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  BUSINESS_RULES,
  DEVICE_KEY_PREFIX,
  REGISTRATION_CODE_ALPHABET,
  SYNC_REGISTRATION_CODE_MINUTES,
  normalizeRegistrationCode,
  type RegisterTerminalDto,
  type TerminalRegistrationCodeDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { endSessionsOfTerminal } from "../auth/session.service";
import { getSetting } from "../org/settings.service";
import { hashDeviceKey } from "./device";
import * as syncRepository from "./sync.repository";

function hashCode(code: string): string {
  return createHash("sha256").update(`terminal-registration:${code}`).digest("hex");
}

function newCode(): string {
  let code = "";
  for (let index = 0; index < 8; index++) {
    code += REGISTRATION_CODE_ALPHABET[randomInt(REGISTRATION_CODE_ALPHABET.length)];
  }
  return code;
}

async function loadDesktop(context: AuthedContext, terminalId: string) {
  const view = await syncRepository.findTerminal(db, terminalId);
  const scope = context.actor.branchIds;
  if (!view || (scope !== "all" && !scope.has(view.terminal.branchId))) throw notFound("Terminal");
  if (view.terminal.type !== "desktop") {
    throw ruleError(
      BUSINESS_RULES.TERMINAL_NOT_DESKTOP,
      "Only a desktop counter is registered with a code; a web counter signs in from the browser",
    );
  }
  return view;
}

function assertNoUnsent(
  view: Awaited<ReturnType<typeof loadDesktop>>,
  force: boolean,
  reason: string | null,
): void {
  const unsent = view.terminal.unsentCount ?? 0;
  if (view.terminal.deviceKeyHash === null || unsent === 0) return;
  if (!force || !reason) {
    throw ruleError(
      BUSINESS_RULES.TERMINAL_HAS_UNSENT,
      `Counter ${view.terminal.code} still has ${unsent} unsent documents. Export them on the counter first, then force it with a reason.`,
      { unsentCount: unsent, oldestUnsentAt: view.terminal.oldestUnsentAt?.toISOString() ?? null },
    );
  }
}

/** Issues a code (voiding earlier unused ones). Needs `terminal.manage`. */
export async function issueCode(
  context: AuthedContext,
  terminalId: string,
  body: { force: boolean; reason: string | null },
  now: Date = new Date(),
): Promise<TerminalRegistrationCodeDto> {
  const view = await loadDesktop(context, terminalId);
  if (!view.terminal.isActive) {
    throw ruleError(
      BUSINESS_RULES.TERMINAL_INACTIVE,
      `Counter ${view.terminal.code} is deactivated`,
    );
  }
  assertNoUnsent(view, body.force, body.reason);
  const code = newCode();
  const expiresAt = new Date(now.getTime() + SYNC_REGISTRATION_CODE_MINUTES * 60_000);
  await db.transaction(async (tx) => {
    await syncRepository.voidOpenCodes(tx, terminalId, now);
    await syncRepository.insertCode(tx, {
      id: newId(),
      terminalId,
      codeHash: hashCode(code),
      expiresAt,
      forced: body.force && (view.terminal.unsentCount ?? 0) > 0,
      reason: body.reason,
      createdBy: context.actor.id,
      createdAt: now,
    });
    await audit.record(tx, context, {
      action: "terminal.registration_code_issued",
      entityType: "terminal",
      entityId: terminalId,
      branchId: view.terminal.branchId,
      // Never the code itself.
      after: { expiresAt: expiresAt.toISOString(), forced: body.force },
      reason: body.reason,
    });
  });
  return {
    terminalId,
    code: `${code.slice(0, 4)}-${code.slice(4)}`,
    expiresAt: expiresAt.toISOString(),
  };
}

/** `POST /sync/register` (public, rate-limited): the code for a device key. */
export async function register(
  context: RequestContext,
  body: { code: string; deviceName: string; appVersion: string },
  now: Date = new Date(),
): Promise<RegisterTerminalDto> {
  const invalid = () =>
    ruleError(
      BUSINESS_RULES.REGISTRATION_CODE_INVALID,
      "This code is wrong, used or older than 15 minutes. Ask the back office for a new one.",
    );
  const codeHash = hashCode(normalizeRegistrationCode(body.code));
  const key = `${DEVICE_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const registered = await db.transaction(async (tx) => {
    const code = await syncRepository.lockCodeByHash(tx, codeHash);
    if (!code || code.usedAt || code.voidedAt || code.expiresAt <= now) return null;
    const terminal = await syncRepository.lockTerminal(tx, code.terminalId);
    if (!terminal || !terminal.isActive || terminal.type !== "desktop") return null;
    await syncRepository.markCodeUsed(tx, code.id, now);
    await syncRepository.updateTerminal(tx, terminal.id, {
      deviceKeyHash: hashDeviceKey(key),
      registeredAt: now,
      lastSeenAt: now,
      deviceName: body.deviceName,
      appVersion: body.appVersion,
      unsentCount: 0,
      oldestUnsentAt: null,
      rejectedCount: 0,
      updatedAt: now,
    });
    // A key replaced: sessions signed in on the old installation end with it.
    const ended = await endSessionsOfTerminal(tx, terminal.id);
    await audit.record(
      tx,
      { ...context, terminalId: terminal.id },
      {
        action: "terminal.registered",
        entityType: "terminal",
        entityId: terminal.id,
        branchId: terminal.branchId,
        actor: null,
        after: {
          deviceName: body.deviceName,
          appVersion: body.appVersion,
          replacedKey: terminal.deviceKeyHash !== null,
          endedSessions: ended,
          codeIssuedBy: code.createdBy,
        },
      },
    );
    return terminal;
  });
  if (!registered) throw invalid();
  const view = await syncRepository.findTerminal(db, registered.id);
  if (!view) throw new AppError("INTERNAL", "registered terminal vanished");
  const minAppVersion = await getSetting("pos.desktopMinAppVersion");
  return {
    terminal: { id: view.terminal.id, code: view.terminal.code, name: view.terminal.name },
    branch: { id: view.terminal.branchId, code: view.branchCode, name: view.branchName },
    deviceKey: key,
    serverTime: now.toISOString(),
    minAppVersion: minAppVersion === "" ? null : minAppVersion,
  };
}

/** Revokes the counter's key (a lost or replaced PC). Needs `terminal.manage`. */
export async function revokeKey(
  context: AuthedContext,
  terminalId: string,
  body: { reason: string; force: boolean },
  now: Date = new Date(),
): Promise<void> {
  const view = await loadDesktop(context, terminalId);
  if (view.terminal.deviceKeyHash === null) return;
  assertNoUnsent(view, body.force, body.reason);
  await db.transaction(async (tx) => {
    await syncRepository.voidOpenCodes(tx, terminalId, now);
    await syncRepository.updateTerminal(tx, terminalId, {
      deviceKeyHash: null,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfTerminal(tx, terminalId);
    await audit.record(tx, context, {
      action: "terminal.key_revoked",
      entityType: "terminal",
      entityId: terminalId,
      branchId: view.terminal.branchId,
      after: {
        endedSessions: ended,
        unsentCount: view.terminal.unsentCount ?? 0,
        forced: body.force,
      },
      reason: body.reason,
    });
  });
}
