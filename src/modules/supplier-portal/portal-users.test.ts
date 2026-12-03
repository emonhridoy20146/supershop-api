import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { app, scene, type Headers } from "../purchasing/test-support";
import { supplierLogin, testMobile } from "./test-helpers";

const ORIGIN = { Origin: "http://localhost:3000" };
const PASSWORD = "Delivery-van-2026!";

beforeAll(async () => {
  for (const key of ["supplier", "supplier_sales", "supplier_accounts"] as const) {
    await systemRole(db, key);
  }
});
beforeEach(() => resetRateLimits());

async function signIn(identifier: string, password: string, phone: string): Promise<Headers> {
  const login = await supplierLogin(identifier, password, phone);
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const headers = { Cookie: String(login.headers["set-cookie"]).split(";")[0] ?? "", ...ORIGIN };
  if (login.body.data.user.mustChangePassword) {
    await request(app)
      .post("/api/v1/auth/password")
      .set(headers)
      .send({ currentPassword: password, newPassword: PASSWORD })
      .expect(200);
  }
  return headers;
}

describe("supplier portal sign-in and sub-users (AUTH-12, AUTH-13)", () => {
  it("signs in in two steps, lets the main user run sub-users, and audits downloads", async () => {
    const { owner, supplier } = await scene();
    // Staff create the supplier's main user; a mobile number is required for the code.
    expect(
      (
        await request(app)
          .post(`/api/v1/suppliers/${supplier.id}/users`)
          .set(owner.headers)
          .send({ name: "No phone", email: `x-${newId().slice(-6)}@supplier.example` })
      ).body.error.details[0].path,
    ).toBe("phone");
    const phone = testMobile();
    await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users`)
      .set(owner.headers)
      .send({ name: "Rahim (owner)", phone, password: "Rice-sacks-delivered-7" })
      .expect(201);

    // Step one answers with a masked number and no session; a wrong code is refused.
    const first = await request(app)
      .post("/api/v1/auth/login")
      .send({ identifier: phone, password: "Rice-sacks-delivered-7", audience: "supplier" });
    expect(first.body.data).toMatchObject({ twoStep: true });
    expect(first.body.data.phoneHint).not.toBe(phone);
    expect(first.headers["set-cookie"]).toBeUndefined();
    const wrong = await request(app)
      .post("/api/v1/auth/login/verify")
      .send({ identifier: phone, code: "000000" });
    expect(wrong.status).toBe(401);
    const main = await signIn(phone, "Rice-sacks-delivered-7", phone);
    expect((await request(app).get("/api/v1/supplier-portal/me").set(main)).status).toBe(200);

    // The main user adds a sales rep and an accountant.
    const repPhone = testMobile();
    const rep = await request(app)
      .post("/api/v1/supplier-portal/users")
      .set(main)
      .send({ id: newId(), name: "Sales rep", phone: repPhone, role: "supplier_sales" });
    expect(rep.status, JSON.stringify(rep.body)).toBe(201);
    expect(rep.body.data).toMatchObject({ role: "supplier_sales", isActive: true });
    const accountantPhone = testMobile();
    const accountant = await request(app)
      .post("/api/v1/supplier-portal/users")
      .set(main)
      .send({ id: newId(), name: "Accountant", phone: accountantPhone, role: "supplier_accounts" });
    expect(accountant.status).toBe(201);
    const listed = await request(app).get("/api/v1/supplier-portal/users").set(main);
    expect(listed.body.data).toHaveLength(3);

    // Each sees what their role allows.
    const repHeaders = await signIn(repPhone, rep.body.data.temporaryPassword, repPhone);
    expect(
      (await request(app).get("/api/v1/supplier-portal/purchase-orders").set(repHeaders)).status,
    ).toBe(200);
    expect(
      (await request(app).get("/api/v1/supplier-portal/payments").set(repHeaders)).status,
    ).toBe(403);
    expect((await request(app).get("/api/v1/supplier-portal/users").set(repHeaders)).status).toBe(
      403,
    );
    const accountsHeaders = await signIn(
      accountantPhone,
      accountant.body.data.temporaryPassword,
      accountantPhone,
    );
    expect(
      (await request(app).get("/api/v1/supplier-portal/payments").set(accountsHeaders)).status,
    ).toBe(200);

    // Downloads are audited.
    const today = businessDateOf(new Date());
    const statement = await request(app)
      .get(`/api/v1/supplier-portal/statement?from=${addBusinessDays(today, -30)}&to=${today}`)
      .set(accountsHeaders);
    expect(statement.status).toBe(200);
    const downloads = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "portal.downloaded"), eq(auditLog.entityId, supplier.id)));
    expect(downloads).toHaveLength(1);

    // The main user moves and switches off sub-users; never itself, never another supplier's.
    const promoted = await request(app)
      .patch(`/api/v1/supplier-portal/users/${rep.body.data.id}`)
      .set(main)
      .send({ role: "supplier_accounts" });
    expect(promoted.body.data.role).toBe("supplier_accounts");
    // A role change ends the user's sessions.
    expect((await request(app).get("/api/v1/supplier-portal/me").set(repHeaders)).status).toBe(401);
    const self = await request(app)
      .patch(
        `/api/v1/supplier-portal/users/${listed.body.data.find((u: { role: string; name: string }) => u.name === "Rahim (owner)").id}`,
      )
      .set(main)
      .send({ isActive: false });
    expect(self.status).toBe(403);
    const otherSupplier = await buildSupplier(db);
    const outsider = await request(app)
      .post(`/api/v1/suppliers/${otherSupplier.id}/users`)
      .set(owner.headers)
      .send({ name: "Elsewhere", phone: testMobile() });
    expect(
      (
        await request(app)
          .patch(`/api/v1/supplier-portal/users/${outsider.body.data.user.id}`)
          .set(main)
          .send({ isActive: false })
      ).status,
    ).toBe(404);
    const off = await request(app)
      .patch(`/api/v1/supplier-portal/users/${accountant.body.data.id}`)
      .set(main)
      .send({ isActive: false });
    expect(off.body.data.isActive).toBe(false);
    expect((await request(app).get("/api/v1/supplier-portal/me").set(accountsHeaders)).status).toBe(
      401,
    );
  });
});
