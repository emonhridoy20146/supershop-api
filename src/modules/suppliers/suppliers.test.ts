import { addBusinessDays, businessDateOf, paisa, type Permission } from "@supershop/shared";
import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  business,
  categories,
  goodsReceipts,
  locations,
  products,
  purchaseReturns,
  supplierAccounts,
  supplierBalances,
  supplierLedger,
  supplierProducts,
  units,
  variantPacks,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import {
  buildBranch,
  buildBusiness,
  buildRole,
  buildSession,
  buildSupplier,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import * as supplierLedgerService from "./supplier-ledger.service";
import { recordLastCost } from "./supplier-products.service";

const app = createApp();
const today = businessDateOf(new Date());
const BASE = "/api/v1/suppliers";

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

async function actorWith(permissions: readonly Permission[], branchIds?: readonly string[]) {
  const role = await buildRole(db, { permissions });
  return actor({ roles: [role], ...(branchIds ? { branchIds } : {}) });
}

let sequence = 0;
function createSupplier(headers: Record<string, string>, overrides: Record<string, unknown> = {}) {
  sequence += 1;
  return request(app)
    .post(BASE)
    .set(headers)
    .send({ id: newId(), name: `Supplier ${sequence}`, ...overrides });
}

function letters(value: number): string {
  return [...value.toString(26)]
    .map((digit) => String.fromCharCode(97 + parseInt(digit, 26)))
    .join("");
}

/**
 * A sellable SKU with a carton pack, inserted directly: the catalog module has its own tests and
 * this file must not depend on it.
 */
async function buildVariant(options: { allowsFraction?: boolean } = {}) {
  sequence += 1;
  const tag = sequence;
  const [unit] = await db
    .insert(units)
    .values({
      id: newId(),
      code: `u${letters(tag)}`,
      name: `Unit ${tag}`,
      allowsFraction: options.allowsFraction ?? false,
    })
    .returning();
  const [packUnit] = await db
    .insert(units)
    .values({ id: newId(), code: `c${letters(tag)}`, name: `Carton ${tag}`, allowsFraction: false })
    .returning();
  const [category] = await db
    .insert(categories)
    .values({ id: newId(), name: `Category ${tag}`, slug: `category-${tag}`, depth: 1 })
    .returning();
  if (!unit || !packUnit || !category) throw new Error("buildVariant: reference rows failed");
  const [product] = await db
    .insert(products)
    .values({
      id: newId(),
      name: `Product ${tag}`,
      slug: `product-${tag}`,
      categoryId: category.id,
      baseUnitId: unit.id,
      saleType: options.allowsFraction ? "weight" : "piece",
      vatRateBp: 1500,
    })
    .returning();
  if (!product) throw new Error("buildVariant: product failed");
  const [variant] = await db
    .insert(variants)
    .values({
      id: newId(),
      productId: product.id,
      sku: `SKU-${tag}`,
      name: `Variant ${tag}`,
      pricePaisa: 12_000,
      isDefault: true,
    })
    .returning();
  if (!variant) throw new Error("buildVariant: variant failed");
  const [pack] = await db
    .insert(variantPacks)
    .values({ id: newId(), variantId: variant.id, unitId: packUnit.id, factorMilli: 12_000 })
    .returning();
  if (!pack) throw new Error("buildVariant: pack failed");
  return { product, variant, pack, packUnit };
}

const bankAccount = {
  type: "bank",
  bankName: "Sonali Bank",
  branchName: "Gazipur",
  accountName: "Rahim Traders",
  accountNo: "1234567890123",
  routingNo: "200330521",
};
const walletAccount = {
  type: "mfs",
  provider: "bkash",
  accountName: "Rahim",
  accountNo: "01712345678",
};

const terms = {
  supplierSku: null,
  packId: null,
  minOrderMilli: null,
  leadTimeDays: null,
  isPreferred: false,
};

function ledgerRows(supplierId: string) {
  return db
    .select()
    .from(supplierLedger)
    .where(eq(supplierLedger.supplierId, supplierId))
    .orderBy(asc(supplierLedger.createdAt), asc(supplierLedger.id));
}

describe("suppliers (PUR-01)", () => {
  it("creates idempotently, generates gap-free codes and refuses duplicates", async () => {
    const owner = await actor({ roles: ["owner"] });
    const id = newId();
    const body = {
      id,
      name: "Rahim Traders",
      legalName: "Rahim Traders Ltd.",
      contactPerson: "Abdur Rahim",
      phone: "01712-345678",
      email: "Sales@Rahim.example",
      address: "Station Road, Gazipur",
      bin: "000123456-0102",
      tin: "123456789012",
      paymentTermsDays: 30,
    };
    const first = await request(app).post(BASE).set(owner.headers).send(body);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      id,
      code: "S00001",
      name: "Rahim Traders",
      phone: "01712345678",
      email: "sales@rahim.example",
      bin: "0001234560102",
      paymentTermsDays: 30,
      isActive: true,
      balancePaisa: 0,
      accounts: [],
    });

    const again = await request(app).post(BASE).set(owner.headers).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.code).toBe("S00001");
    const mismatch = await request(app)
      .post(BASE)
      .set(owner.headers)
      .send({ ...body, name: "Somebody else" });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.details.reason).toBe("ID_MISMATCH");

    const second = await createSupplier(owner.headers);
    expect(second.body.data.code).toBe("S00002");
    const custom = await createSupplier(owner.headers, { code: "acme-01" });
    expect(custom.body.data.code).toBe("ACME-01");
    const duplicate = await createSupplier(owner.headers, { code: "ACME-01" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });
    // A refused create uses no number, and a hand-made code in the same form moves the series on.
    await createSupplier(owner.headers, { code: "S00007" });
    expect((await createSupplier(owner.headers)).body.data.code).toBe("S00008");

    const created = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "supplier.created"), eq(auditLog.entityId, id)));
    expect(created).toHaveLength(1);
    expect(created[0]?.after).toMatchObject({ code: "S00001", openingBalancePaisa: 0 });
  });

  it("gives different codes to suppliers created at the same time", async () => {
    const owner = await actor({ roles: ["owner"] });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => createSupplier(owner.headers)),
    );
    expect(results.map((res) => res.status)).toEqual(Array.from({ length: 8 }, () => 201));
    const codes = results.map((res) => res.body.data.code as string);
    expect(new Set(codes).size).toBe(8);
  });

  it("searches by name, code and phone, filters by status and sorts", async () => {
    const owner = await actor({ roles: ["owner"] });
    const alpha = await createSupplier(owner.headers, {
      name: "Zeta Agro Foods",
      code: "ZAF-1",
      phone: "01898765432",
    });
    const beta = await createSupplier(owner.headers, { name: "Agro Beta Mills", code: "ABM-1" });
    await request(app)
      .post(`${BASE}/${beta.body.data.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed down" });

    const byName = await request(app).get(`${BASE}?q=agro&status=all&sort=name`).set(owner.headers);
    expect(byName.body.data.map((row: { code: string }) => row.code)).toEqual(["ABM-1", "ZAF-1"]);
    expect(byName.body.meta).toMatchObject({ page: 1, total: 2 });
    const descending = await request(app)
      .get(`${BASE}?q=agro&status=all&sort=-code`)
      .set(owner.headers);
    expect(descending.body.data.map((row: { code: string }) => row.code)).toEqual([
      "ZAF-1",
      "ABM-1",
    ]);
    const activeOnly = await request(app).get(`${BASE}?q=agro`).set(owner.headers);
    expect(activeOnly.body.data.map((row: { id: string }) => row.id)).toEqual([alpha.body.data.id]);
    const byCode = await request(app).get(`${BASE}?q=abm&status=inactive`).set(owner.headers);
    expect(byCode.body.data).toHaveLength(1);
    const byPhone = await request(app).get(`${BASE}?q=01898-765`).set(owner.headers);
    expect(byPhone.body.data.map((row: { id: string }) => row.id)).toEqual([alpha.body.data.id]);
    const badSort = await request(app).get(`${BASE}?sort=phone`).set(owner.headers);
    expect(badSort.status).toBe(400);
  });

  it("updates with a stale check, audits before and after, and deactivates with a reason", async () => {
    const owner = await actor({ roles: ["owner"] });
    const created = await createSupplier(owner.headers, { paymentTermsDays: 7 });
    const { id, updatedAt } = created.body.data as { id: string; updatedAt: string };

    const updated = await request(app)
      .patch(`${BASE}/${id}`)
      .set(owner.headers)
      .send({ paymentTermsDays: 45, notes: "Delivers on Sundays", ifUnmodifiedSince: updatedAt });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ paymentTermsDays: 45, notes: "Delivers on Sundays" });
    const stale = await request(app)
      .patch(`${BASE}/${id}`)
      .set(owner.headers)
      .send({ paymentTermsDays: 60, ifUnmodifiedSince: updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");
    const codeChange = await request(app)
      .patch(`${BASE}/${id}`)
      .set(owner.headers)
      .send({ code: "NEW" });
    expect(codeChange.status).toBe(400);

    const noReason = await request(app)
      .post(`${BASE}/${id}/deactivate`)
      .set(owner.headers)
      .send({});
    expect(noReason.status).toBe(400);
    const off = await request(app)
      .post(`${BASE}/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Quality problems" });
    expect(off.body.data.isActive).toBe(false);
    const on = await request(app).post(`${BASE}/${id}/activate`).set(owner.headers);
    expect(on.body.data.isActive).toBe(true);

    const rows = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "supplier"), eq(auditLog.entityId, id)))
      .orderBy(asc(auditLog.seq));
    expect(rows.map((row) => row.action)).toEqual([
      "supplier.created",
      "supplier.updated",
      "supplier.deactivated",
      "supplier.activated",
    ]);
    expect(rows[1]?.before).toMatchObject({ paymentTermsDays: 7 });
    expect(rows[1]?.after).toMatchObject({ paymentTermsDays: 45 });
    expect(rows[2]?.reason).toBe("Quality problems");

    const missing = await request(app).get(`${BASE}/${newId()}`).set(owner.headers);
    expect(missing.status).toBe(404);
  });

  it("answers 403 without the permission of each route group", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await createSupplier(owner.headers, { accounts: [bankAccount] });
    const id = supplier.body.data.id as string;
    const accountId = supplier.body.data.accounts[0].id as string;
    const { variant } = await buildVariant();

    const cashier = await actor({ roles: ["cashier"] });
    expect((await request(app).get(BASE).set(cashier.headers)).status).toBe(403);
    expect((await request(app).get(`${BASE}/${id}`).set(cashier.headers)).status).toBe(403);
    expect((await request(app).get(`${BASE}/${id}/products`).set(cashier.headers)).status).toBe(
      403,
    );
    expect(
      (
        await request(app)
          .get(`/api/v1/supplier-products?variantId=${variant.id}`)
          .set(cashier.headers)
      ).status,
    ).toBe(403);
    expect((await request(app).get(BASE)).status).toBe(401);

    // Viewers read the master data but change nothing and do not see the ledger.
    const viewer = await actorWith(["supplier.view"]);
    expect((await request(app).get(`${BASE}/${id}`).set(viewer.headers)).status).toBe(200);
    expect((await createSupplier(viewer.headers)).status).toBe(403);
    const denied = [
      await request(app).patch(`${BASE}/${id}`).set(viewer.headers).send({ name: "Renamed" }),
      await request(app).post(`${BASE}/${id}/deactivate`).set(viewer.headers).send({ reason: "x" }),
      await request(app).post(`${BASE}/${id}/activate`).set(viewer.headers),
      await request(app)
        .post(`${BASE}/${id}/accounts`)
        .set(viewer.headers)
        .send({ id: newId(), ...walletAccount }),
      await request(app)
        .patch(`${BASE}/${id}/accounts/${accountId}`)
        .set(viewer.headers)
        .send({ accountName: "Renamed" }),
      await request(app).post(`${BASE}/${id}/accounts/${accountId}/deactivate`).set(viewer.headers),
      await request(app)
        .put(`${BASE}/${id}/products/${variant.id}`)
        .set(viewer.headers)
        .send(terms),
      await request(app).delete(`${BASE}/${id}/products/${variant.id}`).set(viewer.headers),
      await request(app).get(`${BASE}/${id}/ledger`).set(viewer.headers),
    ];
    expect(denied.map((res) => res.status)).toEqual(denied.map(() => 403));
    expect(denied.at(-1)?.body.error.details.missing).toEqual(["supplier_payment.view"]);
    expect((await request(app).get(`${BASE}/${id}`).set(owner.headers)).body.data.name).toBe(
      supplier.body.data.name,
    );
  });
});

describe("opening balance and supplier statement", () => {
  it("posts a positive opening balance as a credit and a negative one as a debit", async () => {
    const owner = await actor({ roles: ["owner"] });
    const openingDate = addBusinessDays(today, -10);

    const owed = await createSupplier(owner.headers, {
      openingBalancePaisa: 1_250_075,
      openingBalanceDate: openingDate,
    });
    expect(owed.status).toBe(201);
    expect(owed.body.data.balancePaisa).toBe(1_250_075);
    const owedRows = await ledgerRows(owed.body.data.id);
    expect(owedRows).toHaveLength(1);
    expect(owedRows[0]).toMatchObject({
      type: "opening",
      businessDate: openingDate,
      branchId: null,
      refType: "supplier",
      refId: owed.body.data.id,
      creditPaisa: 1_250_075,
      debitPaisa: 0,
      balanceAfterPaisa: 1_250_075,
      createdBy: owner.user.id,
    });

    // The supplier owes us (an advance carried over): a debit, a negative balance, dated today.
    const advance = await createSupplier(owner.headers, { openingBalancePaisa: -40_000 });
    expect(advance.body.data.balancePaisa).toBe(-40_000);
    const advanceRows = await ledgerRows(advance.body.data.id);
    expect(advanceRows[0]).toMatchObject({
      businessDate: today,
      creditPaisa: 0,
      debitPaisa: 40_000,
      balanceAfterPaisa: -40_000,
    });
    const [cached] = await db
      .select()
      .from(supplierBalances)
      .where(eq(supplierBalances.supplierId, advance.body.data.id));
    expect(cached?.balancePaisa).toBe(-40_000);

    // The retried create posts nothing more.
    const retried = await request(app).post(BASE).set(owner.headers).send({
      id: owed.body.data.id,
      name: owed.body.data.name,
      openingBalancePaisa: 1_250_075,
      openingBalanceDate: openingDate,
    });
    expect(retried.status).toBe(200);
    expect(await ledgerRows(owed.body.data.id)).toHaveLength(1);

    const none = await createSupplier(owner.headers);
    expect(await ledgerRows(none.body.data.id)).toHaveLength(0);

    const statement = await request(app)
      .get(`${BASE}/${owed.body.data.id}/ledger`)
      .set(owner.headers);
    expect(statement.status).toBe(200);
    expect(statement.body.data).toMatchObject({
      supplier: { id: owed.body.data.id, code: owed.body.data.code },
      openingBalancePaisa: 0,
      closingBalancePaisa: 1_250_075,
    });
    expect(statement.body.data.entries).toHaveLength(1);
    expect(statement.body.data.entries[0]).toMatchObject({
      type: "opening",
      branch: null,
      ref: { type: "supplier", id: owed.body.data.id, number: null },
      creditPaisa: 1_250_075,
      balanceAfterPaisa: 1_250_075,
    });

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(
        and(eq(auditLog.action, "supplier.created"), eq(auditLog.entityId, owed.body.data.id)),
      );
    expect(audit?.after).toMatchObject({
      openingBalancePaisa: 1_250_075,
      openingBalanceDate: openingDate,
    });
  });

  it("refuses an opening balance in a locked period or in the future, creating nothing", async () => {
    const owner = await actor({ roles: ["owner"] });
    const lockDate = addBusinessDays(today, -30);
    const shop = await buildBusiness(db);
    await db.update(business).set({ periodLockDate: lockDate }).where(eq(business.id, shop.id));
    try {
      const id = newId();
      const refused = await createSupplier(owner.headers, {
        id,
        openingBalancePaisa: 5_000,
        openingBalanceDate: lockDate,
      });
      expect(refused.status).toBe(422);
      expect(refused.body.error.details).toMatchObject({
        rule: "PERIOD_LOCKED",
        periodLockDate: lockDate,
      });
      expect((await request(app).get(`${BASE}/${id}`).set(owner.headers)).status).toBe(404);
      expect(await ledgerRows(id)).toHaveLength(0);

      const open = await createSupplier(owner.headers, {
        openingBalancePaisa: 5_000,
        openingBalanceDate: addBusinessDays(lockDate, 1),
      });
      expect(open.status).toBe(201);
    } finally {
      await db.update(business).set({ periodLockDate: null }).where(eq(business.id, shop.id));
    }

    const future = await createSupplier(owner.headers, {
      openingBalancePaisa: 5_000,
      openingBalanceDate: addBusinessDays(today, 1),
    });
    expect(future.status).toBe(400);
    expect(future.body.error.details[0].path).toBe("openingBalanceDate");
    const fraction = await createSupplier(owner.headers, { openingBalancePaisa: 10.5 });
    expect(fraction.status).toBe(400);
  });

  it("builds the statement for a date range with document numbers and a running balance", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branchA = await buildBranch(db);
    const branchB = await buildBranch(db);
    const supplier = await createSupplier(owner.headers, {
      openingBalancePaisa: 500_000,
      openingBalanceDate: addBusinessDays(today, -10),
    });
    const supplierId = supplier.body.data.id as string;
    const locationOf = async (branchId: string) => {
      const [location] = await db.select().from(locations).where(eq(locations.branchId, branchId));
      if (!location) throw new Error("branch has no location");
      return location.id;
    };
    const receiptId = newId();
    await db.insert(goodsReceipts).values({
      id: receiptId,
      branchId: branchA.id,
      supplierId,
      number: `GRN-${branchA.code}-0001`,
      status: "posted",
      businessDate: addBusinessDays(today, -5),
      locationId: await locationOf(branchA.id),
      subtotalPaisa: 1_000_000,
      totalPaisa: 1_000_000,
      supplierBinStatus: "missing",
      vatClaimable: false,
      postedAt: new Date(),
      postedBy: owner.user.id,
    });
    const returnId = newId();
    await db.insert(purchaseReturns).values({
      id: returnId,
      branchId: branchB.id,
      supplierId,
      number: `PRN-${branchB.code}-0001`,
      status: "posted",
      reason: "damaged",
      businessDate: addBusinessDays(today, -1),
      locationId: await locationOf(branchB.id),
      totalPaisa: 100_000,
      postedAt: new Date(),
      postedBy: owner.user.id,
    });
    const context = systemContext("statement-test");
    const paymentId = newId();
    await db.transaction(async (tx) => {
      await supplierLedgerService.post(tx, context, {
        supplierId,
        branchId: branchA.id,
        businessDate: addBusinessDays(today, -5),
        type: "purchase",
        refType: "goods_receipt",
        refId: receiptId,
        creditPaisa: paisa(1_000_000),
      });
      await supplierLedgerService.post(tx, context, {
        supplierId,
        branchId: branchA.id,
        businessDate: addBusinessDays(today, -3),
        type: "payment",
        refType: "supplier_payment",
        refId: paymentId,
        debitPaisa: paisa(400_000),
        note: "Cheque 1182",
      });
      await supplierLedgerService.post(tx, context, {
        supplierId,
        branchId: branchB.id,
        businessDate: addBusinessDays(today, -1),
        type: "return",
        refType: "purchase_return",
        refId: returnId,
        debitPaisa: paisa(100_000),
      });
    });

    const full = await request(app).get(`${BASE}/${supplierId}/ledger`).set(owner.headers);
    expect(full.body.meta).toMatchObject({ page: 1, pageSize: 50, total: 4 });
    expect(full.body.data).toMatchObject({
      openingBalancePaisa: 0,
      closingBalancePaisa: 1_000_000,
    });
    expect(
      full.body.data.entries.map(
        (entry: { type: string; balanceAfterPaisa: number; ref: { number: string | null } }) => [
          entry.type,
          entry.balanceAfterPaisa,
          entry.ref.number,
        ],
      ),
    ).toEqual([
      ["opening", 500_000, null],
      ["purchase", 1_500_000, `GRN-${branchA.code}-0001`],
      ["payment", 1_100_000, null],
      ["return", 1_000_000, `PRN-${branchB.code}-0001`],
    ]);
    expect(full.body.data.entries[1].branch).toEqual({ id: branchA.id, code: branchA.code });
    expect(full.body.data.entries[2]).toMatchObject({
      debitPaisa: 400_000,
      creditPaisa: 0,
      note: "Cheque 1182",
      ref: { type: "supplier_payment", id: paymentId },
    });

    const range = await request(app)
      .get(
        `${BASE}/${supplierId}/ledger?from=${addBusinessDays(today, -4)}&to=${addBusinessDays(today, -2)}`,
      )
      .set(owner.headers);
    expect(range.body.data).toMatchObject({
      openingBalancePaisa: 1_500_000,
      closingBalancePaisa: 1_100_000,
    });
    expect(range.body.data.entries.map((entry: { type: string }) => entry.type)).toEqual([
      "payment",
    ]);
    expect(range.body.meta.total).toBe(1);

    // The second page continues the running balance of the first.
    const page2 = await request(app)
      .get(`${BASE}/${supplierId}/ledger?page=2&pageSize=3`)
      .set(owner.headers);
    expect(page2.body.data.entries).toHaveLength(1);
    expect(page2.body.data.entries[0]).toMatchObject({
      type: "return",
      balanceAfterPaisa: 1_000_000,
    });
    expect(page2.body.data.closingBalancePaisa).toBe(1_000_000);

    // A back-dated entry takes its place by business date; the statement still adds up.
    await db.transaction((tx) =>
      supplierLedgerService.post(tx, context, {
        supplierId,
        branchId: branchA.id,
        businessDate: addBusinessDays(today, -4),
        type: "adjustment",
        refType: "supplier",
        refId: newId(),
        creditPaisa: paisa(25_000),
      }),
    );
    const backdated = await request(app).get(`${BASE}/${supplierId}/ledger`).set(owner.headers);
    expect(
      backdated.body.data.entries.map((entry: { type: string; balanceAfterPaisa: number }) => [
        entry.type,
        entry.balanceAfterPaisa,
      ]),
    ).toEqual([
      ["opening", 500_000],
      ["purchase", 1_500_000],
      ["adjustment", 1_525_000],
      ["payment", 1_125_000],
      ["return", 1_025_000],
    ]);
    expect(backdated.body.data.closingBalancePaisa).toBe(1_025_000);
    const supplierNow = await request(app).get(`${BASE}/${supplierId}`).set(owner.headers);
    expect(supplierNow.body.data.balancePaisa).toBe(1_025_000);

    const badRange = await request(app)
      .get(`${BASE}/${supplierId}/ledger?from=${today}&to=${addBusinessDays(today, -1)}`)
      .set(owner.headers);
    expect(badRange.status).toBe(400);
    const unknown = await request(app).get(`${BASE}/${newId()}/ledger`).set(owner.headers);
    expect(unknown.status).toBe(404);

    // A branch-scoped accountant sees the entries and the balance of their own branch only.
    const scoped = await actorWith(["supplier.view", "supplier_payment.view"], [branchB.id]);
    const own = await request(app).get(`${BASE}/${supplierId}/ledger`).set(scoped.headers);
    expect(own.body.data.entries.map((entry: { type: string }) => entry.type)).toEqual(["return"]);
    expect(own.body.data).toMatchObject({ openingBalancePaisa: 0, closingBalancePaisa: -100_000 });
    expect(own.body.meta.total).toBe(1);
    const ownView = await request(app).get(`${BASE}/${supplierId}`).set(scoped.headers);
    expect(ownView.body.data.balancePaisa).toBe(-100_000);
    const ownList = await request(app)
      .get(`${BASE}?q=${encodeURIComponent(supplier.body.data.code as string)}`)
      .set(scoped.headers);
    expect(ownList.body.data[0].balancePaisa).toBe(-100_000);
  });

  it("shows the balance only with supplier_payment.view", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await createSupplier(owner.headers, { openingBalancePaisa: 90_000 });
    const id = supplier.body.data.id as string;
    const code = supplier.body.data.code as string;

    const manager = await actorWith(["supplier.view", "supplier.manage"]);
    const one = await request(app).get(`${BASE}/${id}`).set(manager.headers);
    expect(one.status).toBe(200);
    expect(one.body.data).not.toHaveProperty("balancePaisa");
    const listed = await request(app).get(`${BASE}?q=${code}`).set(manager.headers);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).not.toHaveProperty("balancePaisa");
    // Not in the answers of their own changes either.
    const edited = await request(app)
      .patch(`${BASE}/${id}`)
      .set(manager.headers)
      .send({ notes: "Call before delivery" });
    expect(edited.status).toBe(200);
    expect(edited.body.data).not.toHaveProperty("balancePaisa");
    const made = await createSupplier(manager.headers, { openingBalancePaisa: 1_000 });
    expect(made.status).toBe(201);
    expect(made.body.data).not.toHaveProperty("balancePaisa");

    const accountant = await actor({ roles: ["owner"] });
    const seen = await request(app).get(`${BASE}?q=${code}`).set(accountant.headers);
    expect(seen.body.data[0].balancePaisa).toBe(90_000);
  });
});

describe("payout accounts (PAY-10)", () => {
  it("refuses a bank account without a 9-digit routing number", async () => {
    const owner = await actor({ roles: ["owner"] });
    const withoutRouting = {
      type: "bank",
      bankName: "Sonali Bank",
      branchName: "Gazipur",
      accountName: "Rahim Traders",
      accountNo: "1234567890123",
    };
    const onCreate = await createSupplier(owner.headers, { accounts: [withoutRouting] });
    expect(onCreate.status).toBe(400);
    expect(onCreate.body.error.details.map((issue: { path: string }) => issue.path)).toContain(
      "accounts.0.routingNo",
    );

    const supplier = await createSupplier(owner.headers);
    const id = supplier.body.data.id as string;
    const missing = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...withoutRouting });
    expect(missing.status).toBe(400);
    expect(missing.body.error.details[0].path).toBe("routingNo");
    const short = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...bankAccount, routingNo: "20033052" });
    expect(short.status).toBe(400);
    const walletWithRouting = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...walletAccount, routingNo: "200330521" });
    expect(walletWithRouting.status).toBe(400);
    expect(await db.$count(supplierAccounts, eq(supplierAccounts.supplierId, id))).toBe(0);

    const ok = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...bankAccount, routingNo: "200-330-521" });
    expect(ok.status).toBe(201);
    expect(ok.body.data.accounts[0]).toMatchObject({
      type: "bank",
      provider: "Sonali Bank",
      branchName: "Gazipur",
      accountNo: "1234567890123",
      routingNo: "200330521",
      isDefault: true,
      isActive: true,
    });
  });

  it("keeps exactly one default among the active accounts", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await createSupplier(owner.headers, {
      accounts: [bankAccount, { ...walletAccount, isDefault: true }],
    });
    expect(supplier.status).toBe(201);
    const id = supplier.body.data.id as string;
    type Account = {
      id: string;
      type: string;
      provider: string;
      isDefault: boolean;
      isActive: boolean;
    };
    const defaultsOf = (accounts: Account[]) =>
      accounts.filter((account) => account.isActive && account.isDefault).map((a) => a.id);
    const initial = supplier.body.data.accounts as Account[];
    const bank = initial.find((account) => account.type === "bank");
    const wallet = initial.find((account) => account.type === "mfs");
    if (!bank || !wallet) throw new Error("accounts missing");
    expect(defaultsOf(initial)).toEqual([wallet.id]);

    // Without a flagged account the first one is the default.
    const unflagged = await createSupplier(owner.headers, {
      accounts: [bankAccount, walletAccount],
    });
    expect(
      (unflagged.body.data.accounts as Account[]).filter((a) => a.isDefault).map((a) => a.type),
    ).toEqual(["bank"]);
    const twoDefaults = await createSupplier(owner.headers, {
      accounts: [
        { ...bankAccount, isDefault: true },
        { ...walletAccount, isDefault: true },
      ],
    });
    expect(twoDefaults.status).toBe(400);
    const listedTwice = await createSupplier(owner.headers, {
      accounts: [bankAccount, bankAccount],
    });
    expect(listedTwice.status).toBe(400);
    expect(listedTwice.body.error.details[0].path).toBe("accounts.1.accountNo");

    // Making another account the default clears the previous one in the same change.
    const switched = await request(app)
      .patch(`${BASE}/${id}/accounts/${bank.id}`)
      .set(owner.headers)
      .send({ isDefault: true, branchName: "Tongi" });
    expect(switched.status).toBe(200);
    expect(defaultsOf(switched.body.data.accounts)).toEqual([bank.id]);

    // A new account flagged as default takes over; an unflagged one does not.
    const nagadId = newId();
    const nagad = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: nagadId, ...walletAccount, provider: "nagad", isDefault: true });
    expect(nagad.status).toBe(201);
    expect(defaultsOf(nagad.body.data.accounts)).toEqual([nagadId]);
    const repeated = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: nagadId, ...walletAccount, provider: "nagad", isDefault: true });
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.accounts).toHaveLength(3);
    const sameAccount = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...walletAccount, provider: "nagad" });
    expect(sameAccount.status).toBe(409);
    expect(sameAccount.body.error.details).toMatchObject({
      reason: "DUPLICATE",
      field: "accountNo",
    });
    const rocket = await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...walletAccount, provider: "rocket" });
    expect(defaultsOf(rocket.body.data.accounts)).toEqual([nagadId]);

    const walletBranch = await request(app)
      .patch(`${BASE}/${id}/accounts/${wallet.id}`)
      .set(owner.headers)
      .send({ branchName: "Tongi" });
    expect(walletBranch.status).toBe(400);
    expect(walletBranch.body.error.details[0].path).toBe("branchName");

    // Removing the default hands it to the oldest remaining account.
    const removed = await request(app)
      .post(`${BASE}/${id}/accounts/${nagadId}/deactivate`)
      .set(owner.headers);
    expect(removed.status).toBe(200);
    const after = removed.body.data.accounts as Account[];
    expect(after.find((account) => account.id === nagadId)).toMatchObject({
      isActive: false,
      isDefault: false,
    });
    expect(defaultsOf(after)).toHaveLength(1);
    expect(defaultsOf(after)).toEqual([bank.id]);
    const editRemoved = await request(app)
      .patch(`${BASE}/${id}/accounts/${nagadId}`)
      .set(owner.headers)
      .send({ accountName: "Old" });
    expect(editRemoved.status).toBe(409);
    expect(editRemoved.body.error.details.reason).toBe("INVALID_STATE");

    // An account of another supplier is not found under this one.
    const other = await createSupplier(owner.headers, { accounts: [walletAccount] });
    const foreign = await request(app)
      .patch(`${BASE}/${id}/accounts/${other.body.data.accounts[0].id}`)
      .set(owner.headers)
      .send({ isDefault: true });
    expect(foreign.status).toBe(404);

    const stored = await db
      .select()
      .from(supplierAccounts)
      .where(and(eq(supplierAccounts.supplierId, id), eq(supplierAccounts.isActive, true)));
    expect(stored.filter((row) => row.isDefault)).toHaveLength(1);
  });

  it("keeps full account numbers out of the audit log (last four digits only)", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await createSupplier(owner.headers, { accounts: [bankAccount] });
    const id = supplier.body.data.id as string;
    const accountId = supplier.body.data.accounts[0].id as string;
    await request(app)
      .post(`${BASE}/${id}/accounts`)
      .set(owner.headers)
      .send({ id: newId(), ...walletAccount });
    await request(app)
      .patch(`${BASE}/${id}/accounts/${accountId}`)
      .set(owner.headers)
      .send({ accountName: "Rahim Traders Ltd." });
    await request(app).post(`${BASE}/${id}/accounts/${accountId}/deactivate`).set(owner.headers);

    const rows = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "supplier"), eq(auditLog.entityId, id)))
      .orderBy(asc(auditLog.seq));
    expect(rows.map((row) => row.action)).toEqual([
      "supplier.created",
      "supplier.account_added",
      "supplier.account_updated",
      "supplier.account_removed",
    ]);
    const text = JSON.stringify(rows.map((row) => [row.before, row.after]));
    expect(text).not.toContain(bankAccount.accountNo);
    expect(text).not.toContain(walletAccount.accountNo);
    expect(rows[0]?.after).toMatchObject({ accounts: [{ accountNoLast4: "0123", type: "bank" }] });
    expect(rows[1]?.after).toMatchObject({ accountNoLast4: "5678", provider: "bkash" });
    expect(rows[2]?.before).toMatchObject({ accountName: "Rahim Traders" });
    expect(rows[2]?.after).toMatchObject({ accountName: "Rahim Traders Ltd." });
    expect(rows[3]?.after).toMatchObject({ isActive: false });
  });
});

describe("supplier products (PUR-02, PUR-10)", () => {
  it("stores a supplier's terms for a SKU and lists them with variant and pack", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await createSupplier(owner.headers);
    const id = supplier.body.data.id as string;
    const { variant, product, pack, packUnit } = await buildVariant();
    const other = await buildVariant();

    const put = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({
        supplierSku: "RT-0042",
        packId: pack.id,
        minOrderMilli: 24_000,
        leadTimeDays: 3,
        isPreferred: true,
      });
    expect(put.status).toBe(201);
    expect(put.body.data).toMatchObject({
      variant: { id: variant.id, sku: variant.sku, name: variant.name, productName: product.name },
      supplierSku: "RT-0042",
      pack: { id: pack.id, unitCode: packUnit.code, factorMilli: 12_000 },
      minOrderMilli: 24_000,
      leadTimeDays: 3,
      isPreferred: true,
      lastCostPaisa: null,
      lastCostAt: null,
    });

    const changed = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, supplierSku: "RT-0043", ifUnmodifiedSince: put.body.data.updatedAt });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({
      supplierSku: "RT-0043",
      pack: null,
      minOrderMilli: null,
    });
    const stale = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, ifUnmodifiedSince: put.body.data.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");

    // The pack must be an active pack of this very SKU.
    const foreignPack = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, packId: other.pack.id });
    expect(foreignPack.status).toBe(400);
    expect(foreignPack.body.error.details[0].path).toBe("packId");
    await db.update(variantPacks).set({ isActive: false }).where(eq(variantPacks.id, pack.id));
    const inactivePack = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, packId: pack.id });
    expect(inactivePack.status).toBe(400);

    // Piece SKUs are ordered in whole units; weighed SKUs in any quantity.
    const fractional = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, minOrderMilli: 1_500 });
    expect(fractional.status).toBe(400);
    expect(fractional.body.error.details[0].path).toBe("minOrderMilli");
    const weighed = await buildVariant({ allowsFraction: true });
    const byWeight = await request(app)
      .put(`${BASE}/${id}/products/${weighed.variant.id}`)
      .set(owner.headers)
      .send({ ...terms, minOrderMilli: 2_500 });
    expect(byWeight.status).toBe(201);
    const zero = await request(app)
      .put(`${BASE}/${id}/products/${weighed.variant.id}`)
      .set(owner.headers)
      .send({ ...terms, minOrderMilli: 0 });
    expect(zero.status).toBe(400);

    const unknownVariant = await request(app)
      .put(`${BASE}/${id}/products/${newId()}`)
      .set(owner.headers)
      .send(terms);
    expect(unknownVariant.status).toBe(404);

    const listed = await request(app).get(`${BASE}/${id}/products?sort=sku`).set(owner.headers);
    expect(listed.body.meta.total).toBe(2);
    expect(listed.body.data.map((row: { variant: { id: string } }) => row.variant.id)).toEqual(
      [variant, weighed.variant].sort((a, b) => (a.sku < b.sku ? -1 : 1)).map((row) => row.id),
    );
    const searched = await request(app).get(`${BASE}/${id}/products?q=rt-0043`).set(owner.headers);
    expect(searched.body.data).toHaveLength(1);

    // Removing is soft: the row leaves the list and comes back when the terms are set again.
    const removed = await request(app)
      .delete(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers);
    expect(removed.status).toBe(204);
    const afterRemove = await request(app).get(`${BASE}/${id}/products`).set(owner.headers);
    expect(afterRemove.body.meta.total).toBe(1);
    const inactive = await request(app)
      .get(`${BASE}/${id}/products?status=inactive`)
      .set(owner.headers);
    expect(inactive.body.data.map((row: { variant: { id: string } }) => row.variant.id)).toEqual([
      variant.id,
    ]);
    expect(
      (await request(app).delete(`${BASE}/${id}/products/${variant.id}`).set(owner.headers)).status,
    ).toBe(404);
    const back = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send(terms);
    expect(back.status).toBe(200);
    expect(await db.$count(supplierProducts, eq(supplierProducts.variantId, variant.id))).toBe(1);

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "supplier"), eq(auditLog.entityId, id)))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "supplier.created",
      "supplier.product_updated",
      "supplier.product_updated",
      "supplier.product_updated",
      "supplier.product_removed",
      "supplier.product_updated",
    ]);

    // A deactivated supplier takes no new terms.
    await request(app)
      .post(`${BASE}/${id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed" });
    const closed = await request(app)
      .put(`${BASE}/${id}/products/${variant.id}`)
      .set(owner.headers)
      .send(terms);
    expect(closed.status).toBe(422);
    expect(closed.body.error.details.rule).toBe("SUPPLIER_INACTIVE");
  });

  it("keeps one preferred supplier per SKU: preferring another switches in one change", async () => {
    const owner = await actor({ roles: ["owner"] });
    const first = await createSupplier(owner.headers, { name: "Alpha Supply" });
    const second = await createSupplier(owner.headers, { name: "Beta Supply" });
    const { variant } = await buildVariant();
    const url = (supplierId: string) => `${BASE}/${supplierId}/products/${variant.id}`;

    const a = await request(app)
      .put(url(first.body.data.id))
      .set(owner.headers)
      .send({ ...terms, isPreferred: true });
    expect(a.body.data.isPreferred).toBe(true);
    const b = await request(app)
      .put(url(second.body.data.id))
      .set(owner.headers)
      .send({ ...terms, isPreferred: true });
    expect(b.status).toBe(201);
    expect(b.body.data.isPreferred).toBe(true);

    const rows = await db
      .select()
      .from(supplierProducts)
      .where(eq(supplierProducts.variantId, variant.id));
    expect(rows.filter((row) => row.isPreferred).map((row) => row.supplierId)).toEqual([
      second.body.data.id,
    ]);
    const [audit] = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "supplier.product_updated"),
          eq(auditLog.entityId, second.body.data.id),
        ),
      );
    expect(audit?.after).toMatchObject({
      isPreferred: true,
      replacedPreferredSupplierIds: [first.body.data.id],
    });

    const suppliersOfSku = await request(app)
      .get(`/api/v1/supplier-products?variantId=${variant.id}`)
      .set(owner.headers);
    expect(suppliersOfSku.status).toBe(200);
    expect(
      suppliersOfSku.body.data.map((row: { supplier: { name: string }; isPreferred: boolean }) => [
        row.supplier.name,
        row.isPreferred,
      ]),
    ).toEqual([
      ["Beta Supply", true],
      ["Alpha Supply", false],
    ]);
    expect(suppliersOfSku.body.data[0].supplier).toMatchObject({
      id: second.body.data.id,
      code: second.body.data.code,
      isActive: true,
    });

    // Two people preferring different suppliers at once still leave exactly one.
    const racing = await Promise.all(
      [first, second, first, second].map((supplier) =>
        request(app)
          .put(url(supplier.body.data.id))
          .set(owner.headers)
          .send({ ...terms, isPreferred: true }),
      ),
    );
    expect(racing.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    const afterRace = await db
      .select()
      .from(supplierProducts)
      .where(
        and(eq(supplierProducts.variantId, variant.id), eq(supplierProducts.isPreferred, true)),
      );
    expect(afterRace).toHaveLength(1);

    const missingVariant = await request(app)
      .get(`/api/v1/supplier-products?variantId=${newId()}`)
      .set(owner.headers);
    expect(missingVariant.status).toBe(404);
    const noVariant = await request(app).get("/api/v1/supplier-products").set(owner.headers);
    expect(noVariant.status).toBe(400);
  });

  it("records the last cost from receipts and shows it only with cost.view", async () => {
    const owner = await actor({ roles: ["owner"] });
    const supplier = await buildSupplier(db);
    const { variant } = await buildVariant();
    const unlisted = await buildVariant();
    await request(app)
      .put(`${BASE}/${supplier.id}/products/${variant.id}`)
      .set(owner.headers)
      .send({ ...terms, supplierSku: "X-1" });

    const earlier = new Date("2026-11-01T06:00:00.000Z");
    const later = new Date("2026-11-20T06:00:00.000Z");
    await db.transaction(async (tx) => {
      await recordLastCost(tx, supplier.id, variant.id, paisa(9_550), later);
      // An older receipt posted late does not replace the newer cost.
      await recordLastCost(tx, supplier.id, variant.id, paisa(8_000), earlier);
      // A SKU the supplier was not listed for gets listed by its first receipt.
      await recordLastCost(tx, supplier.id, unlisted.variant.id, paisa(120_000), later);
    });

    const withCost = await request(app)
      .get(`${BASE}/${supplier.id}/products?sort=sku`)
      .set(owner.headers);
    expect(withCost.body.meta.total).toBe(2);
    const mine = withCost.body.data.find(
      (row: { variant: { id: string } }) => row.variant.id === variant.id,
    );
    expect(mine).toMatchObject({
      supplierSku: "X-1",
      lastCostPaisa: 9_550,
      lastCostAt: later.toISOString(),
    });
    const added = withCost.body.data.find(
      (row: { variant: { id: string } }) => row.variant.id === unlisted.variant.id,
    );
    expect(added).toMatchObject({ lastCostPaisa: 120_000, isPreferred: false, supplierSku: null });

    // Purchasing staff without cost.view manage the list but never receive the cost.
    const buyer = await actorWith(["supplier.view", "supplier.manage"]);
    const withoutCost = await request(app)
      .get(`${BASE}/${supplier.id}/products`)
      .set(buyer.headers);
    expect(withoutCost.body.data).toHaveLength(2);
    for (const row of withoutCost.body.data as Record<string, unknown>[]) {
      expect(row).not.toHaveProperty("lastCostPaisa");
      expect(row).toHaveProperty("lastCostAt");
    }
    const bySku = await request(app)
      .get(`/api/v1/supplier-products?variantId=${variant.id}`)
      .set(buyer.headers);
    expect(bySku.body.data).toHaveLength(1);
    expect(bySku.body.data[0]).not.toHaveProperty("lastCostPaisa");
    const saved = await request(app)
      .put(`${BASE}/${supplier.id}/products/${variant.id}`)
      .set(buyer.headers)
      .send({ ...terms, leadTimeDays: 2 });
    expect(saved.status).toBe(200);
    expect(saved.body.data).not.toHaveProperty("lastCostPaisa");
    expect(JSON.stringify(withoutCost.body)).not.toContain("9550");

    // Editing the terms keeps the cost.
    const [row] = await db
      .select()
      .from(supplierProducts)
      .where(
        and(
          eq(supplierProducts.supplierId, supplier.id),
          eq(supplierProducts.variantId, variant.id),
        ),
      );
    expect(row).toMatchObject({ lastCostPaisa: 9_550, leadTimeDays: 2 });
  });
});
