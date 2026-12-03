import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { cashAccounts, purchaseOrders, supplierProducts, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole } from "../../test/builders";
import { createDefaultCashAccounts } from "../accounting/default-cash-accounts";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, staff, type Headers } from "../purchasing/test-support";
import { asSupplier } from "./scope";
import { supplierLogin, testMobile } from "./test-helpers";

const ORIGIN = { Origin: "http://localhost:3000" };
const PASSWORD = "Delivery-van-2026!";

beforeAll(async () => {
  await systemRole(db, "supplier");
});
beforeEach(() => resetRateLimits());

/** Signs a supplier user in (and through the first-time password change); returns headers. */
async function supplierSignIn(
  identifier: string,
  password: string,
  phone: string,
): Promise<Headers> {
  const login = await supplierLogin(identifier, password, phone);
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  expect(login.body.data.user.type).toBe("supplier");
  const headers = { Cookie: String(login.headers["set-cookie"]).split(";")[0] ?? "", ...ORIGIN };
  if (login.body.data.user.mustChangePassword) {
    const changed = await request(app)
      .post("/api/v1/auth/password")
      .set(headers)
      .send({ currentPassword: password, newPassword: PASSWORD });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  }
  return headers;
}

async function postedReceipt(
  headers: Headers,
  supplierId: string,
  variantId: string,
  orderId?: string,
) {
  const id = newId();
  const created = await api.createReceipt(headers, {
    id,
    supplierId,
    ...(orderId ? { purchaseOrderId: orderId } : {}),
    supplierInvoiceNo: `INV-${id.slice(-6)}`,
    lines: [{ variantId, qtyMilli: 10_000, costPaisa: 10_000 }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const posted = await api.postReceipt(headers, id, true);
  expect(posted.status, JSON.stringify(posted.body)).toBe(200);
  return { id, number: posted.body.data.number as string };
}

/**
 * Supplier A with an open order, a draft order, a bill, a return and a payment; supplier B
 * with its own order and bill. A has a portal user.
 */
async function portalScene() {
  const base = await scene();
  const { owner, approver, branch, supplier } = base;
  const other = await buildSupplier(db);
  const rice = await insertTestVariant(db, { pricePaisa: 15_000 });
  await db.insert(supplierProducts).values({
    id: newId(),
    supplierId: supplier.id,
    variantId: rice.variantId,
    supplierSku: "R-25",
  });

  const order = {
    id: newId(),
    supplierId: supplier.id,
    lines: [{ variantId: rice.variantId, qtyMilli: 20_000, costPaisa: 10_000 }],
  };
  expect((await api.createOrder(owner.headers, order)).status).toBe(201);
  expect((await api.approveOrder(approver.headers, order.id)).status).toBe(200);
  const draft = {
    id: newId(),
    supplierId: supplier.id,
    lines: [{ variantId: rice.variantId, qtyMilli: 1_000, costPaisa: 10_000 }],
  };
  expect((await api.createOrder(owner.headers, draft)).status).toBe(201);
  const otherOrder = {
    id: newId(),
    supplierId: other.id,
    lines: [{ variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 9_000 }],
  };
  expect((await api.createOrder(owner.headers, otherOrder)).status).toBe(201);
  expect((await api.approveOrder(approver.headers, otherOrder.id)).status).toBe(200);

  const bill = await postedReceipt(owner.headers, supplier.id, rice.variantId, order.id);
  const otherBill = await postedReceipt(owner.headers, other.id, rice.variantId, otherOrder.id);

  const returned = await api.createReturn(owner.headers, {
    id: newId(),
    supplierId: supplier.id,
    goodsReceiptId: bill.id,
    reason: "damaged",
    lines: [{ variantId: rice.variantId, qtyMilli: 1_000 }],
  });
  expect(returned.status, JSON.stringify(returned.body)).toBe(201);
  const returnId = returned.body.data.id as string;
  expect((await api.postReturn(owner.headers, returnId)).status).toBe(200);

  await db.transaction((tx) => createDefaultCashAccounts(tx, branch.id, null));
  const [safe] = await db.select().from(cashAccounts).where(eq(cashAccounts.branchId, branch.id));
  const safeAccount = (
    await db.select().from(cashAccounts).where(eq(cashAccounts.branchId, branch.id))
  ).find((row) => row.type === "safe");
  expect(safe).toBeDefined();
  const paymentId = newId();
  const paid = await request(app)
    .post("/api/v1/supplier-payments")
    .set(owner.headers)
    .send({
      id: paymentId,
      supplierId: supplier.id,
      method: "cash",
      cashAccountId: safeAccount?.id,
      amountPaisa: 50_000,
      allocations: [{ goodsReceiptId: bill.id, amountPaisa: 50_000 }],
    });
  expect(paid.status, JSON.stringify(paid.body)).toBe(201);

  const email = `sales-${newId().slice(-8)}@supplier.example`;
  const portalPhone = testMobile();
  const created = await request(app)
    .post(`/api/v1/suppliers/${supplier.id}/users`)
    .set(owner.headers)
    .send({ name: "Karim Sales", email, phone: portalPhone });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const temporary = created.body.data.temporaryPassword as string;
  const portal = await supplierSignIn(email, temporary, portalPhone);
  return {
    ...base,
    other,
    rice,
    order,
    draft,
    otherOrder,
    bill,
    otherBill,
    returnId,
    paymentId,
    email,
    portalUserId: created.body.data.user.id as string,
    portal,
  };
}

describe("supplier portal users (AUTH-05)", () => {
  it("are created by staff with supplier.portal.manage and sign in only as suppliers", async () => {
    const { branch, supplier, owner } = await scene();
    const viewer = await staff(branch.id, ["supplier.view"]);
    const refused = await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users`)
      .set(viewer.headers)
      .send({ name: "X", phone: "01712345678" });
    expect(refused.status).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/suppliers/${supplier.id}/users`)
          .set(owner.headers)
          .send({ name: "X" })
      ).status,
    ).toBe(400);

    const phone = `0171${newId().replace(/\D/g, "").slice(-7)}`;
    const created = await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users`)
      .set(owner.headers)
      .send({ name: "Rahim Supplier", phone, password: "Rice-sacks-delivered-7" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.temporaryPassword).toBeUndefined();
    expect(created.body.data.user).toMatchObject({
      phone,
      isActive: true,
      mustChangePassword: true,
    });
    const userId = created.body.data.user.id as string;
    const list = await request(app)
      .get(`/api/v1/suppliers/${supplier.id}/users`)
      .set(owner.headers);
    expect(list.body.data.map((user: { id: string }) => user.id)).toEqual([userId]);
    const duplicate = await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users`)
      .set(owner.headers)
      .send({ name: "Again", phone });
    expect(duplicate.status).toBe(409);

    // The staff sign-in does not find supplier accounts, and the supplier sign-in no staff.
    expect(
      (
        await request(app)
          .post("/api/v1/auth/login")
          .send({ identifier: phone, password: "Rice-sacks-delivered-7" })
      ).status,
    ).toBe(401);
    const headers = await supplierSignIn(phone, "Rice-sacks-delivered-7", phone);
    expect(
      (await request(app).get("/api/v1/supplier-portal/me").set(headers)).body.data,
    ).toMatchObject({
      id: supplier.id,
      showStock: false,
    });
    // Supplier users have no staff permissions; staff have no portal.
    expect((await request(app).get("/api/v1/purchase-orders").set(headers)).status).toBe(403);
    expect((await request(app).get("/api/v1/suppliers").set(headers)).status).toBe(403);
    expect(
      (await request(app).get("/api/v1/supplier-portal/dashboard").set(owner.headers)).status,
    ).toBe(403);

    // Another supplier's id in the URL does not reach this user.
    const other = await buildSupplier(db);
    expect(
      (
        await request(app)
          .post(`/api/v1/suppliers/${other.id}/users/${userId}/deactivate`)
          .set(owner.headers)
          .send({ reason: "x" })
      ).status,
    ).toBe(404);

    const reset = await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users/${userId}/reset-password`)
      .set(owner.headers)
      .send({});
    expect(reset.status).toBe(200);
    expect(reset.body.data).toMatchObject({
      endedSessions: 1,
      temporaryPassword: expect.any(String),
    });
    expect((await request(app).get("/api/v1/supplier-portal/me").set(headers)).status).toBe(401);

    const off = await request(app)
      .post(`/api/v1/suppliers/${supplier.id}/users/${userId}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Left the company" });
    expect(off.body.data.isActive).toBe(false);
    expect(
      (
        await request(app).post("/api/v1/auth/login").send({
          identifier: phone,
          password: reset.body.data.temporaryPassword,
          audience: "supplier",
        })
      ).status,
    ).toBe(401);
  });
});

describe("supplier portal (SUP-01…06)", () => {
  it("shows a supplier only its own documents, and another supplier's ids are not found", async () => {
    const s = await portalScene();
    const get = (path: string) => request(app).get(`/api/v1/supplier-portal${path}`).set(s.portal);

    const dashboard = await get("/dashboard");
    expect(dashboard.status, JSON.stringify(dashboard.body)).toBe(200);
    // Bill 100,000 − return 10,000 − payment 50,000.
    expect(dashboard.body.data).toMatchObject({
      supplier: { id: s.supplier.id },
      balancePaisa: 40_000,
      openBills: 1,
      advancePaisa: 0,
      openOrders: 1,
      lastPayment: { id: s.paymentId, amountPaisa: 50_000, method: "cash" },
    });

    const orders = await get("/purchase-orders");
    expect(orders.body.data.map((row: { id: string }) => row.id)).toEqual([s.order.id]);
    expect(orders.body.meta.total).toBe(1);
    const order = await get(`/purchase-orders/${s.order.id}`);
    expect(order.body.data).toMatchObject({
      status: "partial",
      lines: [
        {
          qtyMilli: 20_000,
          receivedMilli: 10_000,
          costPaisa: 10_000,
          variant: { supplierSku: "R-25" },
        },
      ],
      receipts: [{ id: s.bill.id }],
    });
    const pdf = await get(`/purchase-orders/${s.order.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");

    // IDOR: the other supplier's order, bill and a draft are all "not found".
    for (const path of [
      `/purchase-orders/${s.otherOrder.id}`,
      `/purchase-orders/${s.otherOrder.id}/pdf`,
      `/purchase-orders/${s.draft.id}`,
      `/goods-receipts/${s.otherBill.id}`,
      `/purchase-returns/${newId()}`,
    ]) {
      expect((await get(path)).status, path).toBe(404);
    }

    const bills = await get("/goods-receipts");
    expect(bills.body.data.map((row: { id: string }) => row.id)).toEqual([s.bill.id]);
    const bill = await get(`/goods-receipts/${s.bill.id}`);
    expect(bill.body.data).toMatchObject({
      totalPaisa: 100_000,
      paidPaisa: 50_000,
      returnedPaisa: 10_000,
      purchaseOrder: { id: s.order.id },
      lines: [{ qtyMilli: 10_000, costPaisa: 10_000 }],
    });
    // Staff-only fields never leave: no stock value, no warnings, no staff names.
    expect(bill.body.data).not.toHaveProperty("warnings");
    expect(bill.body.data.lines[0]).not.toHaveProperty("netValuePaisa");
    expect(JSON.stringify(bill.body.data)).not.toContain("createdBy");

    const returns = await get("/purchase-returns");
    expect(returns.body.data).toHaveLength(1);
    const returned = await get(`/purchase-returns/${s.returnId}`);
    expect(returned.body.data).toMatchObject({ reason: "damaged", totalPaisa: 10_000 });
    expect(returned.body.data.lines[0]).not.toHaveProperty("stockCostPaisa");

    const payments = await get("/payments");
    expect(payments.body.data).toMatchObject([
      {
        id: s.paymentId,
        method: "cash",
        amountPaisa: 50_000,
        voided: false,
        allocations: [{ goodsReceiptId: s.bill.id, amountPaisa: 50_000 }],
      },
    ]);

    const ledger = await get("/ledger");
    expect(ledger.body.data).toMatchObject({ openingBalancePaisa: 0, closingBalancePaisa: 40_000 });
    expect(ledger.body.data.entries.map((entry: { type: string }) => entry.type)).toEqual([
      "purchase",
      "return",
      "payment",
    ]);
    const today = businessDateOf(new Date());
    const from = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
    const csv = await get(`/statement?from=${from}&to=${today}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).toContain("Closing balance");
    expect(csv.text).toContain("400.00");
    const statementPdf = await get(`/statement?from=${from}&to=${today}`);
    expect(statementPdf.status).toBe(200);
    expect(statementPdf.headers["content-type"]).toBe("application/pdf");

    // SUP-06 only when the owner shares it, and only with supplier.portal.manage.
    expect((await get("/products")).status).toBe(403);
    const manager = await staff(s.branch.id, ["supplier.view", "supplier.manage"]);
    expect(
      (
        await request(app)
          .patch(`/api/v1/suppliers/${s.supplier.id}`)
          .set(manager.headers)
          .send({ portalShowStock: true })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/suppliers/${s.supplier.id}`)
          .set(s.owner.headers)
          .send({ portalShowStock: true })
      ).status,
    ).toBe(200);
    const products = await get("/products");
    expect(products.status, JSON.stringify(products.body)).toBe(200);
    // The product's whole stock: 10 from this supplier − 1 returned + 10 from the other.
    expect(products.body.data).toMatchObject([
      { variantId: s.rice.variantId, supplierSku: "R-25", stockMilli: 19_000, sold30DaysMilli: 0 },
    ]);

    // A deactivated supplier loses the portal at once.
    await db.update(suppliers).set({ isActive: false }).where(eq(suppliers.id, s.supplier.id));
    expect((await get("/dashboard")).status).toBe(403);
    await db.update(suppliers).set({ isActive: true }).where(eq(suppliers.id, s.supplier.id));
  });

  it("is walled off by row-level security even when a query asks for everything (SUP-05)", async () => {
    const s = await portalScene();
    const seen = await asSupplier(s.supplier.id, async (tx) => {
      const orders = await tx.execute<{ id: string }>(sql`select id from purchase_orders`);
      const bills = await tx.execute<{ id: string }>(sql`select id from goods_receipts`);
      const ledger = await tx.execute<{ supplier_id: string }>(
        sql`select distinct supplier_id from supplier_ledger`,
      );
      const visibleSuppliers = await tx.execute<{ id: string }>(sql`select id from suppliers`);
      const stock = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from stock_levels`,
      );
      return {
        orders: orders.rows.map((row) => row.id),
        bills: bills.rows.map((row) => row.id),
        ledger: ledger.rows.map((row) => row.supplier_id),
        suppliers: visibleSuppliers.rows.map((row) => row.id),
        stock: stock.rows[0]?.n,
      };
    });
    expect(seen.orders).toEqual([s.order.id]);
    expect(seen.bills).toEqual([s.bill.id]);
    expect(seen.ledger).toEqual([s.supplier.id]);
    expect(seen.suppliers).toEqual([s.supplier.id]);
    // Stock is hidden until the owner shares it.
    expect(seen.stock).toBe(0);

    // Tables outside the portal, cost columns, and every write are refused by PostgreSQL.
    await expect(
      asSupplier(s.supplier.id, (tx) => tx.execute(sql`select id from customers limit 1`)),
    ).rejects.toThrow();
    await expect(
      asSupplier(s.supplier.id, (tx) =>
        tx.execute(sql`select avg_cost_paisa from variant_costs limit 1`),
      ),
    ).rejects.toThrow();
    await expect(
      asSupplier(s.supplier.id, (tx) => tx.execute(sql`select price_paisa from variants limit 1`)),
    ).rejects.toThrow();
    await expect(
      asSupplier(s.supplier.id, (tx) =>
        tx.update(purchaseOrders).set({ notes: "x" }).where(eq(purchaseOrders.id, s.order.id)),
      ),
    ).rejects.toThrow();
    // Without the setting nothing is visible.
    const none = await asSupplier(newId(), (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from purchase_orders`),
    );
    expect(none.rows[0]?.n).toBe(0);
    // The role and setting end with the transaction: the pool's next query is the app again.
    const after = await db.execute<{ role: string; supplier: string | null }>(
      sql`select current_user as role, nullif(current_setting('app.supplier_id', true), '') as supplier`,
    );
    expect(after.rows[0]?.role).not.toBe("supershop_supplier_portal");
    expect(after.rows[0]?.supplier ?? null).toBeNull();
  });
});
