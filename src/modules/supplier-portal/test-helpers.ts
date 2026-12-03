import request from "supertest";
import { expect } from "vitest";
import { newId } from "../../lib/ids";
import { devOutbox } from "../sms/provider";
import { app, type Headers } from "../purchasing/test-support";

const PASSWORD = "Delivery-van-2026!";

/** A fresh Bangladeshi mobile number for a test account. */
export function testMobile(): string {
  return `0171${newId().replace(/\D/g, "").slice(-7)}`;
}

/**
 * AUTH-13: a supplier-portal sign-in — the password, then the code sent by SMS to `phone`.
 * Returns the final response (session cookie, MeDto).
 */
export async function supplierLogin(identifier: string, password: string, phone: string) {
  const first = await request(app)
    .post("/api/v1/auth/login")
    .send({ identifier, password, audience: "supplier" });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body.data).toMatchObject({ twoStep: true });
  const message = [...devOutbox()].reverse().find((sent) => sent.to === phone);
  const code = message?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error("no sign-in code sent");
  return request(app).post("/api/v1/auth/login/verify").send({ identifier, code });
}

/** A signed-in supplier portal user of a supplier (created by staff, password changed). */
export async function supplierUser(ownerHeaders: Headers, supplierId: string): Promise<Headers> {
  const email = `sales-${newId().slice(-8)}@supplier.example`;
  const phone = testMobile();
  const created = await request(app)
    .post(`/api/v1/suppliers/${supplierId}/users`)
    .set(ownerHeaders)
    .send({ name: "Karim Sales", email, phone });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await supplierLogin(email, created.body.data.temporaryPassword, phone);
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const headers = {
    Cookie: String(login.headers["set-cookie"]).split(";")[0] ?? "",
    Origin: "http://localhost:3000",
  };
  if (login.body.data.user.mustChangePassword) {
    await request(app).post("/api/v1/auth/password").set(headers).send({
      currentPassword: created.body.data.temporaryPassword,
      newPassword: PASSWORD,
    });
  }
  return headers;
}
