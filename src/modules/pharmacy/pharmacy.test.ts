import { addBusinessDays, businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { dispenseEntries, locations, stockLevels, suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildBranch,
  buildCategory,
  buildUnit,
  buildProduct,
  buildRole,
  buildSupplier,
  buildTerminal,
  systemRole,
} from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";

const app = createApp();
type Headers = Record<string, string>;
const today = businessDateOf(new Date());

async function scene() {
  resetRateLimits();
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const pharmacistRole = await buildRole(db, {
    permissions: ["pharmacy.view", "pharmacy.dispense"],
  });
  const pharmacist = await actor(
    {
      roles: [await systemRole(db, "cashier"), pharmacistRole],
      branchIds: [branch.id],
    },
    branch.id,
  );
  for (const who of [cashier, pharmacist, manager]) {
    const till = await buildTerminal(db, { branchId: branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(who.headers)
      .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
      .expect(201);
  }
  const drug = (drugClass: "otc" | "prescription") =>
    buildProduct(db, {
      trackExpiry: true,
      vatRateBp: 0,
      drugClass,
      genericName: drugClass === "otc" ? "Paracetamol" : "Azithromycin",
      variant: { pricePaisa: 5000 },
    });
  const otc = await drug("otc");
  const rx = await drug("prescription");
  await openStock(
    app,
    owner.headers,
    [otc, rx].map((built) => ({
      variantId: built.variant.id,
      qtyMilli: 20_000,
      unitCostPaisa: 3000,
      batchNo: "B-1",
      expiryDate: addBusinessDays(today, 365),
    })),
  );
  return { branch, owner, manager, cashier, pharmacist, otc, rx };
}

async function sell(
  headers: Headers,
  lines: { variantId: string; qtyMilli: number }[],
  prescriptionId: string | null = null,
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const cartLines = lines.map((line) => ({ id: newId(), ...line }));
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: null,
      lines: cartLines,
      payments: [{ method: "cash", amountPaisa: 100_000 }] as never,
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer: null },
    catalog.rules,
  );
  return request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      lines: cartLines,
      payments: [{ method: "cash", amountPaisa: 100_000 }],
      expectedTotalPaisa: priced.totals.totalPaisa,
      prescriptionId,
    });
}

function setting(headers: Headers, key: string, value: unknown) {
  return request(app).put(`/api/v1/settings/${key}`).set(headers).send({ value }).expect(200);
}

describe("pharmacy (7.X1)", () => {
  it("sells medicines only with the module on, a drug licence, a pharmacist and a prescription", async () => {
    const world = await scene();
    const { owner, cashier, pharmacist, manager, otc, rx, branch } = world;

    // Off by default: every medicine is blocked, even over the counter.
    const catalog = (await request(app).get("/api/v1/pos/catalog").set(cashier.headers)).body.data;
    const item = catalog.items.find(
      (candidate: { variantId: string }) => candidate.variantId === rx.variant.id,
    );
    expect(item).toMatchObject({ drugClass: "prescription" });
    expect(item.saleBlockedReason).toContain("pharmacy counter is off");
    expect(
      (await sell(cashier.headers, [{ variantId: otc.variant.id, qtyMilli: 1000 }])).status,
    ).toBe(422);
    const record = (body: object = {}) =>
      request(app)
        .post("/api/v1/pharmacy/prescriptions")
        .set(pharmacist.headers)
        .send({
          id: newId(),
          branchId: branch.id,
          patientName: "Rahima Begum",
          patientAge: 42,
          prescriberName: "Dr. Karim",
          prescriberRegNo: "A-12345",
          issuedOn: today,
          items: [{ variantId: rx.variant.id, qtyMilli: 2000 }],
          ...body,
        });
    expect((await record()).body.error.details.rule).toBe("PHARMACY_UNAVAILABLE");

    // On, but no drug licence yet.
    await setting(owner.headers, "pharmacy.enabled", true);
    const status = await request(app)
      .get(`/api/v1/pharmacy/status?branchId=${branch.id}`)
      .set(owner.headers);
    expect(status.body.data).toMatchObject({ enabled: true, canSell: false, licence: null });
    const licence = await request(app)
      .post("/api/v1/compliance/licences")
      .set(owner.headers)
      .send({
        id: newId(),
        kind: "drug_licence",
        title: "Retail drug licence",
        number: "DL-0042",
        branchId: branch.id,
        expiresOn: addBusinessDays(today, 200),
      });
    expect(licence.status, JSON.stringify(licence.body)).toBe(201);
    expect(
      (await request(app).get(`/api/v1/pharmacy/status?branchId=${branch.id}`).set(owner.headers))
        .body.data,
    ).toMatchObject({ canSell: true, reason: null, licence: { number: "DL-0042" } });

    // OTC sells at any counter; prescription-only needs a pharmacist and a prescription.
    expect(
      (await sell(cashier.headers, [{ variantId: otc.variant.id, qtyMilli: 1000 }])).status,
    ).toBe(201);
    const byCashier = await sell(cashier.headers, [{ variantId: rx.variant.id, qtyMilli: 1000 }]);
    expect(byCashier.body.error.details.rule).toBe("PHARMACIST_REQUIRED");
    const without = await sell(pharmacist.headers, [{ variantId: rx.variant.id, qtyMilli: 1000 }]);
    expect(without.body.error.details.rule).toBe("PRESCRIPTION_REQUIRED");

    expect((await record({ issuedOn: addBusinessDays(today, -40) })).body.error.details.rule).toBe(
      "PRESCRIPTION_INVALID",
    );
    const script = await record();
    expect(script.status, JSON.stringify(script.body)).toBe(201);
    expect(script.body.data).toMatchObject({
      status: "open",
      validUntil: addBusinessDays(today, 29),
      items: [{ prescribedMilli: 2000, dispensedMilli: 0, remainingMilli: 2000 }],
    });
    expect(script.body.data.items[0].variant.unitCode).toEqual(expect.any(String));
    const scriptId = script.body.data.id as string;

    const tooMuch = await sell(
      pharmacist.headers,
      [{ variantId: rx.variant.id, qtyMilli: 3000 }],
      scriptId,
    );
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "PRESCRIPTION_INVALID",
      remainingMilli: 2000,
    });
    const sold = await sell(
      pharmacist.headers,
      [{ variantId: rx.variant.id, qtyMilli: 2000 }],
      scriptId,
    );
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const again = await sell(
      pharmacist.headers,
      [{ variantId: rx.variant.id, qtyMilli: 1000 }],
      scriptId,
    );
    expect(again.body.error.details.rule).toBe("PRESCRIPTION_INVALID");
    const done = await request(app)
      .get(`/api/v1/pharmacy/prescriptions/${scriptId}`)
      .set(pharmacist.headers);
    expect(done.body.data).toMatchObject({ status: "dispensed" });
    expect(
      (
        await request(app)
          .post(`/api/v1/pharmacy/prescriptions/${scriptId}/cancel`)
          .set(pharmacist.headers)
          .send({ reason: "Entered twice" })
      ).body.error.details.rule,
    ).toBe("PRESCRIPTION_INVALID");

    // A return goes to the damaged location and gives the quantity back to the prescription.
    const line = sold.body.data.lines[0];
    const back = await request(app)
      .post(`/api/v1/sales/${sold.body.data.id}/returns`)
      .set(manager.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: line.id, qtyMilli: 1000, restock: true }],
        reason: "Wrong strength",
      });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const damaged = await db.select().from(locations).where(eq(locations.branchId, branch.id));
    const damagedId = damaged.find((row) => row.type === "damaged")?.id;
    const levels = await db
      .select()
      .from(stockLevels)
      .where(eq(stockLevels.variantId, rx.variant.id));
    expect(levels.find((level) => level.locationId === damagedId)?.qtyMilli).toBe(1000);

    const registerRes = await request(app)
      .get(`/api/v1/pharmacy/register?prescriptionId=${scriptId}&sort=dispensedAt`)
      .set(manager.headers);
    expect(registerRes.status).toBe(200);
    expect(
      registerRes.body.data.map((row: { kind: string; qtyMilli: number }) => [
        row.kind,
        row.qtyMilli,
      ]),
    ).toEqual([
      ["sale", 2000],
      ["return", -1000],
    ]);
    expect(registerRes.body.data[0]).toMatchObject({
      drugClass: "prescription",
      prescription: { patientName: "Rahima Begum", prescriberRegNo: "A-12345" },
      sale: { invoiceNo: sold.body.data.invoiceNo },
    });
    const reopened = await request(app)
      .get(`/api/v1/pharmacy/prescriptions/${scriptId}`)
      .set(pharmacist.headers);
    expect(reopened.body.data.items[0]).toMatchObject({
      dispensedMilli: 1000,
      remainingMilli: 1000,
    });

    // The register is append-only.
    await expect(db.delete(dispenseEntries)).rejects.toThrow();

    // A cashier without the module's permissions cannot record prescriptions.
    expect(
      (await request(app).post("/api/v1/pharmacy/prescriptions").set(cashier.headers).send({}))
        .status,
    ).toBe(403);
  });

  it("receives medicines with a batch, enough shelf life, and from a licensed supplier", async () => {
    const world = await scene();
    const { owner, rx, branch } = world;
    const supplier = await buildSupplier(db);
    const receive = (line: object) =>
      request(app)
        .post("/api/v1/goods-receipts")
        .set(owner.headers)
        .send({
          id: newId(),
          supplierId: supplier.id,
          lines: [
            {
              variantId: rx.variant.id,
              qtyMilli: 10_000,
              costPaisa: 30_000,
              batchNo: "AZ-77",
              expiryDate: addBusinessDays(today, 400),
              ...line,
            },
          ],
        });
    const post = async (line: object = {}) => {
      const draft = await receive(line);
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);
      return request(app)
        .post(`/api/v1/goods-receipts/${draft.body.data.id}/post`)
        .set(owner.headers)
        .send({ acknowledgeWarnings: true });
    };
    expect((await post()).body.error.details.rule).toBe("SUPPLIER_DRUG_LICENCE");
    await db
      .update(suppliers)
      .set({ drugLicenceNo: "DL-W-9", drugLicenceExpiresOn: addBusinessDays(today, 30) })
      .where(eq(suppliers.id, supplier.id));
    expect((await post({ batchNo: null })).body.error.details.rule).toBe("BATCH_REQUIRED");
    const short = await post({ expiryDate: addBusinessDays(today, 30) });
    expect(short.body.error.details).toMatchObject({ rule: "SHORT_SHELF_LIFE", minDays: 90 });
    const ok = await post();
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.status).toBe("posted");
    expect(branch.id).toBeTruthy();
  });

  it("keeps a product's drug details and Bangla name (7.X1, 7.X2)", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const unit = await buildUnit(db);
    const category = await buildCategory(db);
    const body = {
      id: newId(),
      name: "Napa 500",
      nameBn: "নাপা ৫০০",
      categoryId: category.id,
      baseUnitId: unit.id,
      saleType: "piece",
      vatRateBp: 0,
      drug: { drugClass: "otc", genericName: "Paracetamol", strength: "500 mg" },
      variants: [{ id: newId(), name: "Strip of 10", pricePaisa: 1200 }],
    };
    const refused = await request(app).post("/api/v1/products").set(owner.headers).send(body);
    expect(refused.status).toBe(400);
    const created = await request(app)
      .post("/api/v1/products")
      .set(owner.headers)
      .send({ ...body, trackExpiry: true });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      nameBn: "নাপা ৫০০",
      drug: {
        drugClass: "otc",
        genericName: "Paracetamol",
        strength: "500 mg",
        dosageForm: null,
        dgdaRegNo: null,
      },
    });
    const variantId = created.body.data.variants[0].id as string;
    const variant = await request(app).get(`/api/v1/variants/${variantId}`).set(owner.headers);
    expect(variant.body.data.productNameBn).toBe("নাপা ৫০০");
    const listed = await request(app)
      .get(`/api/v1/products?q=${encodeURIComponent(created.body.data.name as string)}`)
      .set(owner.headers);
    expect(listed.body.data[0].drug).toMatchObject({ drugClass: expect.any(String) });
    const off = await request(app)
      .patch(`/api/v1/products/${created.body.data.id}`)
      .set(owner.headers)
      .send({ drug: null });
    expect(off.status).toBe(200);
    expect(off.body.data.drug).toBeNull();
  });
});
