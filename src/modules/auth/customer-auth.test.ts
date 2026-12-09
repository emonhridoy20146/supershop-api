import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { customers, otpCodes, smsMessages, users } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole, uniquePhone } from "../../test/builders";
import { devOutbox } from "../sms/provider";
import { openPhone, phoneHash, sealCustomer, type CustomerInsert } from "../customers/sealed";

const app = createApp();

// The seed creates the customer role; this test database may not have been seeded.
beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

async function askCode(phone: string) {
  const res = await request(app).post("/api/v1/auth/otp/request").send({ phone });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  const message = [...devOutbox()].reverse().find((sent) => sent.to === phone);
  const code = message?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error("no code sent");
  return { res, code };
}

const verify = (body: object) => request(app).post("/api/v1/auth/otp/verify").send(body);

describe("customer sign-in by SMS code (AUTH-04)", () => {
  it("creates the customer on first sign-in, keeps codes hashed and gives a customer session", async () => {
    const phone = uniquePhone();
    const { res, code } = await askCode(phone);
    expect(res.body.data).toMatchObject({ resendAfterSeconds: 60 });
    const [stored] = await db
      .select()
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, "customer_login")));
    expect(stored?.codeHash).not.toContain(code);
    const [logged] = await db.select().from(smsMessages).where(eq(smsMessages.toPhone, phone));
    expect(logged?.body).not.toContain(code);

    const signedIn = await verify({ phone, code, name: "Rina Akter" });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    expect(String(signedIn.headers["set-cookie"])).toMatch(/^sid=/);
    expect(signedIn.body.data).toMatchObject({
      user: { type: "customer", name: "Rina Akter" },
      customer: { name: "Rina Akter", phone },
      isOwner: false,
    });
    expect(signedIn.body.data.permissions).toEqual(
      expect.arrayContaining(["store.order", "store.account"]),
    );
    expect(signedIn.body.data.token).toBeUndefined();

    // The code works once.
    expect((await verify({ phone, code })).status).toBe(401);

    // Signing in again (from the app) finds the same customer and account.
    const again = await askCode(phone);
    const app2 = await verify({ phone, code: again.code, client: "mobile" });
    expect(app2.status).toBe(200);
    expect(app2.body.data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(app2.body.data.customer.id).toBe(signedIn.body.data.customer.id);
    expect(await db.$count(customers, eq(customers.phoneHash, phoneHash(phone)))).toBe(1);
    // A browser cannot take a bearer token.
    const third = await askCode(phone);
    const fromBrowser = await request(app)
      .post("/api/v1/auth/otp/verify")
      .set("Origin", "http://localhost:3000")
      .send({ phone, code: third.code, client: "mobile" });
    expect(fromBrowser.status).toBe(403);
  });

  it("spends a code after five wrong tries and refuses an expired one", async () => {
    const phone = uniquePhone();
    const { code } = await askCode(phone);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await verify({ phone, code: wrong });
      expect(res.status).toBe(401);
      expect(res.body.error.message).toBe("The code is wrong or has expired. Ask for a new one.");
    }
    expect((await verify({ phone, code })).status).toBe(401);

    const fresh = await askCode(phone);
    await db
      .update(otpCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(otpCodes.phone, phone));
    expect((await verify({ phone, code: fresh.code })).status).toBe(401);
    // A new request replaces the old code (a fresh limiter window).
    resetRateLimits();
    const first = await askCode(phone);
    const second = await askCode(phone);
    if (first.code !== second.code)
      expect((await verify({ phone, code: first.code })).status).toBe(401);
    expect((await verify({ phone, code: second.code })).status).toBe(200);
  });

  it("signs a known number in as its customer, a merged one as the survivor, never a deactivated one", async () => {
    const insert = async (values: Partial<CustomerInsert> = {}) => {
      const id = newId();
      await db.insert(customers).values(
        sealCustomer({
          id,
          code: `C${id.slice(-7).toUpperCase()}`,
          name: "Known Customer",
          phone: uniquePhone(),
          ...values,
        }),
      );
      return id;
    };
    const known = await insert();
    const [knownRow] = await db.select().from(customers).where(eq(customers.id, known));
    const phone = openPhone(knownRow?.phoneEnc ?? null) ?? "";
    const { code } = await askCode(phone);
    const res = await verify({ phone, code, name: "Ignored" });
    expect(res.status).toBe(200);
    expect(res.body.data.customer).toMatchObject({ id: known, name: "Known Customer" });
    const [account] = await db.select().from(users).where(eq(users.customerId, known));
    expect(account).toMatchObject({ type: "customer", phone: null });

    const survivor = await insert();
    const mergedPhone = uniquePhone();
    await insert({
      phone: mergedPhone,
      isActive: false,
      mergedIntoId: survivor,
      mergedAt: new Date(),
    });
    const merged = await askCode(mergedPhone);
    const asSurvivor = await verify({ phone: mergedPhone, code: merged.code });
    expect(asSurvivor.status).toBe(200);
    expect(asSurvivor.body.data.customer.id).toBe(survivor);

    const closedPhone = uniquePhone();
    await insert({ phone: closedPhone, isActive: false });
    const closed = await askCode(closedPhone);
    expect((await verify({ phone: closedPhone, code: closed.code })).status).toBe(401);
  });

  it("answers the same for any number and limits how often codes are sent", async () => {
    const phone = uniquePhone();
    await askCode(phone);
    await askCode(phone);
    await askCode(phone);
    const fourth = await request(app).post("/api/v1/auth/otp/request").send({ phone });
    expect(fourth.status).toBe(429);
    const landline = await request(app)
      .post("/api/v1/auth/otp/request")
      .send({ phone: "029123456" });
    expect(landline.status).toBe(400);
  });
});
