/**
 * AUTH-04: customers sign in with their mobile number and a code sent by SMS — no password.
 * Codes (docs/06 §1): 6 digits, stored only as an HMAC with the session secret, valid 5 minutes,
 * 5 attempts, one active code per phone (a new request replaces the old one). Asking for a code
 * answers the same whether or not the number is a customer. The first successful sign-in creates
 * the customer (if the number is new) and their sign-in account; a merged customer signs in as
 * the record it was merged into; a deactivated customer cannot sign in.
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { maskPhone, type MeDto, type OtpRequestResultDto } from "@supershop/shared";
import { env } from "../../config/env";
import { db, type Tx } from "../../db/client";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as b2bRepository from "../b2b/b2b.repository";
import * as customersRepository from "../customers/customers.repository";
import { namedAs } from "../customers/naming";
import { sendSms } from "../sms/sms.service";
import { buildMe } from "./auth.service";
import * as authRepository from "./auth.repository";
import * as sessionRepository from "./session.repository";
import { hashSessionToken, newSessionToken, SESSION_LIFETIMES } from "./session-tokens";

export const OTP_TTL_MINUTES = 5;
export const OTP_MAX_ATTEMPTS = 5;
/** A fresh code can be asked for after this long (the per-phone limiter also applies). */
const RESEND_AFTER_SECONDS = 60;
const WRONG_CODE = "The code is wrong or has expired. Ask for a new one.";

function codeHash(phone: string, code: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(`otp:${phone}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function requestCode(
  context: RequestContext,
  phone: string,
): Promise<OtpRequestResultDto> {
  const now = new Date();
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(now.getTime() + OTP_TTL_MINUTES * 60_000);
  await db.transaction(async (tx) => {
    const active = await authRepository.lockActiveCode(tx, phone);
    if (active) await authRepository.consumeCode(tx, active.id, now);
    await authRepository.insertCode(tx, {
      id: newId(),
      phone,
      purpose: "customer_login",
      codeHash: codeHash(phone, code),
      expiresAt,
    });
    await audit.record(tx, context, {
      action: "auth.otp_requested",
      entityType: "user",
      entityId: null,
      actor: null,
      after: { phone: maskPhone(phone), purpose: "customer_login" },
    });
  });
  await sendSms({
    to: phone,
    template: "otp",
    values: { code, minutes: String(OTP_TTL_MINUTES) },
  });
  return { expiresAt: expiresAt.toISOString(), resendAfterSeconds: RESEND_AFTER_SECONDS };
}

/** The customer record the number signs in as (created on first sign-in). */
async function customerFor(tx: Tx, context: RequestContext, phone: string, name?: string) {
  let customer = await customersRepository.findByPhone(tx, phone);
  // A merged record points at the one it was merged into (CUS-06).
  for (let hop = 0; customer?.mergedIntoId && hop < 5; hop += 1) {
    customer = await customersRepository.findCustomer(tx, customer.mergedIntoId);
  }
  if (customer) return { customer, created: false };
  const code = await customersRepository.nextCode(tx);
  const created = await customersRepository.insertCustomer(tx, {
    id: newId(),
    code,
    // D-276: known by the number until the customer gives a name.
    ...namedAs(name ?? null, phone),
    phone,
  });
  await audit.record(tx, context, {
    action: "customer.created",
    entityType: "customer",
    entityId: created.id,
    actor: null,
    after: { code, phone: maskPhone(phone), via: "online_sign_in" },
  });
  return { customer: created, created: true };
}

export async function verifyCode(
  context: RequestContext,
  input: { phone: string; code: string; client: "web" | "mobile"; name?: string | undefined },
): Promise<{ me: MeDto; token: string; expiresAt: Date }> {
  const now = new Date();
  const outcome = await db.transaction(async (tx) => {
    const active = await authRepository.lockActiveCode(tx, input.phone);
    if (!active || active.expiresAt <= now) {
      if (active) await authRepository.consumeCode(tx, active.id, now);
      return { ok: false as const, reason: active ? "expired" : "no_code" };
    }
    const attempts = await authRepository.countAttempt(tx, active.id);
    if (!sameHash(active.codeHash, codeHash(input.phone, input.code))) {
      // The fifth wrong try spends the code.
      if (attempts >= OTP_MAX_ATTEMPTS) await authRepository.consumeCode(tx, active.id, now);
      return { ok: false as const, reason: "wrong_code" };
    }
    await authRepository.consumeCode(tx, active.id, now);
    // B2B-07 (D-173): a company's buyer signs in to their own account, not the retail one.
    const buyer = await b2bRepository.activeBuyerByPhone(tx, input.phone);
    if (buyer && (buyer.status === "closed" || !buyer.customerActive)) {
      return { ok: false as const, reason: "inactive" };
    }
    let user = buyer ? await authRepository.findUser(tx, buyer.buyer.userId) : undefined;
    if (!buyer) {
      const { customer } = await customerFor(tx, context, input.phone, input.name);
      if (!customer.isActive) return { ok: false as const, reason: "inactive" };
      user = await authRepository.findCustomerUser(tx, customer.id);
      if (!user) {
        const roleId = await authRepository.customerRoleId(tx);
        if (!roleId) throw new AppError("INTERNAL", "the customer role is missing; run the seed");
        const id = newId();
        // The phone lives on the customer record; the sign-in account points at it.
        await authRepository.insertCustomerUser(
          tx,
          { id, type: "customer", name: customer.name, phone: null, customerId: customer.id },
          roleId,
        );
        user = await authRepository.findUser(tx, id);
      }
    }
    if (!user || !user.isActive) return { ok: false as const, reason: "inactive" };

    const token = newSessionToken();
    const lifetime = SESSION_LIFETIMES.customer;
    await authRepository.recordSuccessfulLogin(tx, user.id, now, null);
    const session = await sessionRepository.insertSession(tx, {
      id: newId(),
      userId: user.id,
      tokenHash: hashSessionToken(token),
      client: input.client,
      ip: context.ip,
      userAgent: context.userAgent,
      lastSeenAt: now,
      idleTimeoutMinutes: lifetime.idleMinutes,
      expiresAt: new Date(now.getTime() + lifetime.absoluteMinutes * 60_000),
    });
    await audit.record(tx, context, {
      action: "auth.login",
      entityType: "session",
      entityId: session.id,
      actor: { id: user.id, roleKeys: [buyer ? "b2b_buyer" : "customer"] },
      after: { client: input.client, method: "otp" },
    });
    return {
      ok: true as const,
      userId: user.id,
      sessionId: session.id,
      token,
      expiresAt: session.expiresAt,
    };
  });
  if (!outcome.ok) {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "auth.login_failed",
        entityType: "user",
        entityId: null,
        actor: null,
        after: { identifier: maskPhone(input.phone), reason: outcome.reason, method: "otp" },
      }),
    );
    throw new AppError("UNAUTHENTICATED", WRONG_CODE);
  }
  return {
    me: await buildMe(outcome.userId, outcome.sessionId),
    token: outcome.token,
    expiresAt: outcome.expiresAt,
  };
}
