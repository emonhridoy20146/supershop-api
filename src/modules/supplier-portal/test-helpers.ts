import request from "supertest";
import { expect } from "vitest";
import { newId } from "../../lib/ids";
import { app, type Headers } from "../purchasing/test-support";

const PASSWORD = "Delivery-van-2026!";

/** A signed-in supplier portal user of a supplier (created by staff, password changed). */
export async function supplierUser(ownerHeaders: Headers, supplierId: string): Promise<Headers> {
  const email = `sales-${newId().slice(-8)}@supplier.example`;
  const created = await request(app)
    .post(`/api/v1/suppliers/${supplierId}/users`)
    .set(ownerHeaders)
    .send({ name: "Karim Sales", email });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const login = await request(app).post("/api/v1/auth/login").send({
    identifier: email,
    password: created.body.data.temporaryPassword,
    audience: "supplier",
  });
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
