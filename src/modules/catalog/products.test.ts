import { gtinCheckDigit, gtinKind, isInHouseBarcode } from "@supershop/shared";
import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  barcodes,
  locations,
  stockLevels,
  variantCosts,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildBrand,
  buildCategory,
  buildProduct,
  buildRole,
  buildSession,
  buildSetting,
  buildUnit,
  buildUser,
  buildVariant,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, token, headers: cookieHeaders(token) };
}

let eanSequence = 0;
/** A valid EAN-13 that no other test uses. */
function ean13(): string {
  eanSequence += 1;
  const body = `890${String(eanSequence).padStart(9, "0")}`;
  return `${body}${gtinCheckDigit(body)}`;
}

async function references() {
  const [category, brand, piece, carton, kilo] = await Promise.all([
    buildCategory(db),
    buildBrand(db),
    buildUnit(db),
    buildUnit(db),
    buildUnit(db, { allowsFraction: true }),
  ]);
  return { category, brand, piece, carton, kilo };
}

function productBody(
  refs: Awaited<ReturnType<typeof references>>,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: newId(),
    name: "Miniket Rice",
    categoryId: refs.category.id,
    brandId: refs.brand.id,
    baseUnitId: refs.piece.id,
    saleType: "piece",
    vatRateBp: 500,
    variants: [{ id: newId(), name: "Miniket Rice 5 kg", mrpPaisa: 52_000, pricePaisa: 50_000 }],
    ...overrides,
  };
}

function post(headers: Record<string, string>, path: string, body?: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1${path}`)
    .set(headers)
    .send(body ?? {});
}

describe("products (CAT-02, 03, 04, 05, 16)", () => {
  it("creates a product with SKUs, barcodes and packs in one go, idempotently", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = await references();
    const printed = ean13();
    const cartonCode = ean13();
    const body = productBody(refs, {
      name: "Lux Soap",
      hsCode: "3401.11",
      trackExpiry: true,
      shelfLifeDays: 730,
      countryOfOrigin: "bd",
      bstiLicenceNo: "BSTI-1234",
      storageCondition: "cool_dry",
      variants: [
        {
          id: newId(),
          name: "Lux Soap 100 g",
          attributes: { size: "100 g" },
          mrpPaisa: 6_000,
          pricePaisa: 5_500,
          barcodes: [{ code: printed }, { generate: true }],
          packs: [
            {
              id: newId(),
              unitId: refs.carton.id,
              factorMilli: 48_000,
              isPurchaseDefault: true,
              barcode: cartonCode,
            },
          ],
        },
        {
          id: newId(),
          sku: "lux-150",
          name: "Lux Soap 150 g",
          mrpPaisa: null,
          pricePaisa: 8_000,
          barcodes: [{ generate: true }],
        },
      ],
    });
    const created = await post(owner.headers, "/products", body);
    expect(created.status).toBe(201);
    const product = created.body.data;
    expect(product).toMatchObject({
      name: "Lux Soap",
      slug: "lux-soap",
      status: "active",
      saleType: "piece",
      vatRateBp: 500,
      hsCode: "340111",
      trackExpiry: true,
      shelfLifeDays: 730,
      countryOfOrigin: "BD",
      bstiLicenceNo: "BSTI-1234",
      storageCondition: "cool_dry",
      category: { id: refs.category.id, path: [refs.category.name] },
      brand: { id: refs.brand.id },
      baseUnit: { id: refs.piece.id, allowsFraction: false },
      images: [],
    });
    const [first, second] = product.variants;
    // The first SKU is the default when none is flagged; its SKU continues the P-series.
    expect(first).toMatchObject({
      isDefault: true,
      sku: "P000001",
      mrpPaisa: 6_000,
      pricePaisa: 5_500,
    });
    expect(second).toMatchObject({ isDefault: false, sku: "LUX-150", mrpPaisa: null });
    expect(first.branch).toBeUndefined();
    expect(first.cost).toBeUndefined();

    const unitCodes = first.barcodes.filter((barcode: { packId: unknown }) => !barcode.packId);
    expect(unitCodes).toHaveLength(2);
    expect(unitCodes[0]).toMatchObject({ code: printed, kind: "ean13", isPrimary: true });
    // Generated codes are valid in-house EAN-13s.
    expect(unitCodes[1].kind).toBe("inhouse");
    expect(isInHouseBarcode(unitCodes[1].code)).toBe(true);
    expect(gtinKind(unitCodes[1].code)).toBe("ean13");
    expect(second.barcodes[0].code).not.toBe(unitCodes[1].code);
    expect(isInHouseBarcode(second.barcodes[0].code)).toBe(true);

    expect(first.packs).toEqual([
      expect.objectContaining({
        unit: expect.objectContaining({ id: refs.carton.id }),
        factorMilli: 48_000,
        isPurchaseDefault: true,
        isActive: true,
      }),
    ]);
    const packBarcode = first.barcodes.find((barcode: { packId: unknown }) => barcode.packId);
    expect(packBarcode).toMatchObject({
      code: cartonCode,
      packQtyMilli: 48_000,
      packId: first.packs[0].id,
      isPrimary: false,
    });

    const again = await post(owner.headers, "/products", body);
    expect(again.status).toBe(200);
    expect(again.body.data.variants).toHaveLength(2);
    expect(await db.$count(variants, eq(variants.productId, product.id))).toBe(2);
    const mismatch = await post(owner.headers, "/products", { ...body, name: "Other" });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.details.reason).toBe("ID_MISMATCH");

    const audit = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "product"), eq(auditLog.entityId, product.id)));
    expect(audit.map((row) => row.action)).toEqual(["product.created"]);

    // The next generated SKU continues the series.
    const next = await post(owner.headers, "/products", productBody(refs, { name: "Dove Soap" }));
    expect(next.body.data.variants[0].sku).toBe("P000002");
    expect(next.body.data.slug).toBe("dove-soap");

    const listed = await request(app)
      .get(`/api/v1/products?q=lux&categoryId=${refs.category.id}`)
      .set(owner.headers);
    expect(listed.body.meta.total).toBe(1);
    expect(listed.body.data[0]).toMatchObject({
      id: product.id,
      variantCount: 2,
      defaultVariant: { sku: "P000001", pricePaisa: 5_500, mrpPaisa: 6_000, barcode: printed },
      image: null,
    });
    const byBarcode = await request(app).get(`/api/v1/products?q=${cartonCode}`).set(owner.headers);
    expect(byBarcode.body.data.map((row: { id: string }) => row.id)).toEqual([product.id]);
  });

  it("refuses duplicate SKUs and barcodes, wrong check digits and prices above the MRP", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = await references();
    const code = ean13();
    const first = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        name: "Original",
        variants: [
          { id: newId(), sku: "ORIG-1", name: "Original", pricePaisa: 1_000, barcodes: [{ code }] },
        ],
      }),
    );
    expect(first.status).toBe(201);

    const sameSku = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        name: "Copy",
        variants: [{ id: newId(), sku: "orig-1", name: "Copy", pricePaisa: 1_000 }],
      }),
    );
    expect(sameSku.status).toBe(409);
    expect(sameSku.body.error.details).toMatchObject({
      reason: "DUPLICATE",
      field: "variants.0.sku",
    });

    const sameBarcode = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        name: "Copy",
        variants: [{ id: newId(), name: "Copy", pricePaisa: 1_000, barcodes: [{ code }] }],
      }),
    );
    expect(sameBarcode.status).toBe(409);
    expect(sameBarcode.body.error.details).toMatchObject({
      reason: "DUPLICATE",
      field: "variants.0.barcodes.0.code",
    });
    // Nothing of the refused product was kept.
    const copies = await request(app).get("/api/v1/products?q=Copy").set(owner.headers);
    expect(copies.body.meta.total).toBe(0);

    const wrongDigit = `${code.slice(0, 12)}${(Number(code[12]) + 1) % 10}`;
    const badCheck = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        variants: [
          { id: newId(), name: "Bad", pricePaisa: 1_000, barcodes: [{ code: wrongDigit }] },
        ],
      }),
    );
    expect(badCheck.status).toBe(400);
    expect(badCheck.body.error.details[0].path).toBe("variants.0.barcodes.0.code");

    const aboveMrp = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        variants: [{ id: newId(), name: "Dear", mrpPaisa: 10_000, pricePaisa: 10_001 }],
      }),
    );
    expect(aboveMrp.status).toBe(400);
    expect(aboveMrp.body.error.details[0]).toMatchObject({ path: "variants.0.pricePaisa" });

    const floatPrice = await post(
      owner.headers,
      "/products",
      productBody(refs, { variants: [{ id: newId(), name: "Float", pricePaisa: 99.5 }] }),
    );
    expect(floatPrice.status).toBe(400);
  });

  it("gives concurrent requests different generated SKUs and barcodes", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = await references();
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        post(
          owner.headers,
          "/products",
          productBody(refs, {
            name: `Parallel product ${index}`,
            variants: [
              {
                id: newId(),
                name: `Parallel ${index}`,
                pricePaisa: 1_000,
                barcodes: [{ generate: true }],
              },
            ],
          }),
        ),
      ),
    );
    expect(responses.map((res) => res.status)).toEqual(Array(6).fill(201));
    const skus = responses.map((res) => res.body.data.variants[0].sku as string);
    const codes = responses.map((res) => res.body.data.variants[0].barcodes[0].code as string);
    expect(new Set(skus).size).toBe(6);
    expect(new Set(codes).size).toBe(6);
    expect(skus.every((sku) => /^P\d{6}$/.test(sku))).toBe(true);
    expect(codes.every((code) => isInHouseBarcode(code))).toBe(true);
  });

  it("checks sale type against the unit, whole pieces and active master data", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = await references();

    const pieceByKilo = await post(
      owner.headers,
      "/products",
      productBody(refs, { baseUnitId: refs.kilo.id }),
    );
    expect(pieceByKilo.status).toBe(422);
    expect(pieceByKilo.body.error.details.rule).toBe("SALE_TYPE_UNIT");
    const weightByPiece = await post(
      owner.headers,
      "/products",
      productBody(refs, { saleType: "weight" }),
    );
    expect(weightByPiece.body.error.details.rule).toBe("SALE_TYPE_UNIT");

    const halfPiece = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        variants: [
          {
            id: newId(),
            name: "Half",
            pricePaisa: 1_000,
            barcodes: [{ generate: true, packQtyMilli: 1_500 }],
          },
        ],
      }),
    );
    expect(halfPiece.status).toBe(400);
    expect(halfPiece.body.error.details[0].path).toBe("variants.0.barcodes.0.packQtyMilli");

    // Loose goods by weight take fractional pack barcodes.
    const loose = await post(
      owner.headers,
      "/products",
      productBody(refs, {
        name: "Loose Lentils",
        baseUnitId: refs.kilo.id,
        saleType: "weight",
        variants: [
          {
            id: newId(),
            name: "Loose Lentils",
            pricePaisa: 14_000,
            barcodes: [{ generate: true, packQtyMilli: 500 }],
          },
        ],
      }),
    );
    expect(loose.status).toBe(201);
    expect(loose.body.data.variants[0].barcodes[0].packQtyMilli).toBe(500);

    const closedCategory = await buildCategory(db, { isActive: false });
    const inClosed = await post(
      owner.headers,
      "/products",
      productBody(refs, { categoryId: closedCategory.id }),
    );
    expect(inClosed.body.error.details.rule).toBe("CATEGORY_INACTIVE");
    const closedBrand = await buildBrand(db, { isActive: false });
    const withClosedBrand = await post(
      owner.headers,
      "/products",
      productBody(refs, { brandId: closedBrand.id }),
    );
    expect(withClosedBrand.body.error.details.rule).toBe("BRAND_INACTIVE");
    const closedUnit = await buildUnit(db, { isActive: false });
    const withClosedUnit = await post(
      owner.headers,
      "/products",
      productBody(refs, { baseUnitId: closedUnit.id }),
    );
    expect(withClosedUnit.body.error.details.rule).toBe("UNIT_INACTIVE");
    const unknownCategory = await post(
      owner.headers,
      "/products",
      productBody(refs, { categoryId: newId() }),
    );
    expect(unknownCategory.status).toBe(400);
    expect(unknownCategory.body.error.details[0].path).toBe("categoryId");
  });

  it("edits details and status with a reason; expiry tracking locks while there is stock", async () => {
    const owner = await actor({ roles: ["owner"] });
    const branch = await buildBranch(db);
    const { product, variant } = await buildProduct(db);
    const other = await buildCategory(db);

    // By default a VAT-rate change needs joint approval (AUTH-16, D-189) …
    const jointly = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(owner.headers)
      .send({ vatRateBp: 750 });
    expect(jointly.status).toBe(422);
    expect(jointly.body.error.details).toMatchObject({
      rule: "VAT_RATE_APPROVAL",
      field: "vatRateBp",
    });
    // … and a shop that turns it off edits the rate with the rest of the product.
    await buildSetting(db, "sales.vatRateApproval", false);

    const edited = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(owner.headers)
      .send({
        name: "Renamed product",
        categoryId: other.id,
        vatRateBp: 750,
        allergens: "Contains nuts",
        isOnline: true,
        ifUnmodifiedSince: product.updatedAt.toISOString(),
      });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      name: "Renamed product",
      category: { id: other.id },
      vatRateBp: 750,
      allergens: "Contains nuts",
      isOnline: true,
    });
    const stale = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(owner.headers)
      .send({ name: "Old tab", ifUnmodifiedSince: product.updatedAt.toISOString() });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");
    // Base unit and sale type are fixed at creation.
    const reshape = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(owner.headers)
      .send({ saleType: "weight" });
    expect(reshape.status).toBe(400);
    // The selling price is not a field of the product or SKU editors.
    const reprice = await request(app)
      .patch(`/api/v1/variants/${variant.id}`)
      .set(owner.headers)
      .send({ pricePaisa: 1 });
    expect(reprice.status).toBe(400);

    const [location] = await db
      .select()
      .from(locations)
      .where(and(eq(locations.branchId, branch.id), eq(locations.isDefault, true)));
    if (!location) throw new Error("no default location");
    await db.insert(stockLevels).values({
      id: newId(),
      branchId: branch.id,
      variantId: variant.id,
      locationId: location.id,
      qtyMilli: 3_000,
    });
    const locked = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(owner.headers)
      .send({ trackExpiry: true });
    expect(locked.status).toBe(422);
    expect(locked.body.error.details.rule).toBe("TRACK_EXPIRY_LOCKED");

    const noReason = await post(owner.headers, `/products/${product.id}/status`, {
      status: "blocked",
    });
    expect(noReason.status).toBe(400);
    const blocked = await post(owner.headers, `/products/${product.id}/status`, {
      status: "blocked",
      reason: "Recalled by the supplier",
    });
    expect(blocked.body.data).toMatchObject({
      status: "blocked",
      statusReason: "Recalled by the supplier",
    });
    const blockedOnly = await request(app)
      .get("/api/v1/products?status=blocked&pageSize=100")
      .set(owner.headers);
    expect(blockedOnly.body.data.map((row: { id: string }) => row.id)).toContain(product.id);
    const activeOnly = await request(app)
      .get("/api/v1/products?status=active&pageSize=100")
      .set(owner.headers);
    expect(activeOnly.body.data.map((row: { id: string }) => row.id)).not.toContain(product.id);

    const audit = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "product"), eq(auditLog.entityId, product.id)))
      .orderBy(asc(auditLog.seq));
    expect(audit.map((row) => row.action)).toEqual(["product.updated", "product.status_changed"]);
    expect(audit[0]?.before).toMatchObject({ name: product.name, vatRateBp: 1500 });
    expect(audit[0]?.after).toMatchObject({ name: "Renamed product", vatRateBp: 750 });
    expect(audit[1]).toMatchObject({
      reason: "Recalled by the supplier",
      before: { status: "active" },
      after: { status: "blocked" },
    });
  });

  it("filters the list by category subtree and the other filters, in a stable order", async () => {
    const owner = await actor({ roles: ["owner"] });
    const top = await buildCategory(db);
    const sub = await buildCategory(db, { parentId: top.id });
    const brand = await buildBrand(db);
    const inTop = await buildProduct(db, { categoryId: top.id, name: "Zeta filter item" });
    const inSub = await buildProduct(db, {
      categoryId: sub.id,
      name: "Alpha filter item",
      brandId: brand.id,
      isOnline: true,
    });
    await buildProduct(db, { name: "Unrelated filter item" });

    const subtree = await request(app)
      .get(`/api/v1/products?categoryId=${top.id}`)
      .set(owner.headers);
    expect(subtree.body.data.map((row: { id: string }) => row.id)).toEqual([
      inSub.product.id,
      inTop.product.id,
    ]);
    expect(subtree.body.meta).toEqual({ page: 1, pageSize: 25, total: 2 });
    const descending = await request(app)
      .get(`/api/v1/products?categoryId=${top.id}&sort=-name&pageSize=1`)
      .set(owner.headers);
    expect(descending.body.data.map((row: { id: string }) => row.id)).toEqual([inTop.product.id]);
    const online = await request(app)
      .get(`/api/v1/products?categoryId=${top.id}&isOnline=true&brandId=${brand.id}`)
      .set(owner.headers);
    expect(online.body.data.map((row: { id: string }) => row.id)).toEqual([inSub.product.id]);
    const unknownFilter = await request(app).get("/api/v1/products?colour=red").set(owner.headers);
    expect(unknownFilter.status).toBe(400);
  });

  it("is closed to people without the product permissions", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const refs = await references();
    const { product } = await buildProduct(db);
    expect((await request(app).get("/api/v1/products").set(cashier.headers)).status).toBe(200);
    const create = await post(cashier.headers, "/products", productBody(refs));
    expect(create.status).toBe(403);
    expect(create.body.error.details.missing).toEqual(["product.create"]);
    const edit = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(cashier.headers)
      .send({ name: "Mine" });
    expect(edit.status).toBe(403);
    const status = await post(cashier.headers, `/products/${product.id}/status`, {
      status: "blocked",
      reason: "No",
    });
    expect(status.status).toBe(403);
    expect(status.body.error.details.missing).toEqual(["product.update"]);
    expect((await request(app).get(`/api/v1/products/${product.id}`)).status).toBe(401);
  });
});

describe("variants, barcodes and packs (CAT-02, 03, 05, 13)", () => {
  it("adds a SKU idempotently and guards its price against the MRP", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { product, variant } = await buildProduct(db);
    const body = { id: newId(), name: "Family pack", mrpPaisa: 30_000, pricePaisa: 28_000 };

    const dear = await post(owner.headers, `/products/${product.id}/variants`, {
      ...body,
      id: newId(),
      pricePaisa: 30_001,
    });
    expect(dear.status).toBe(422);
    expect(dear.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      mrpPaisa: 30_000,
      pricePaisa: 30_001,
    });

    const created = await post(owner.headers, `/products/${product.id}/variants`, body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      productId: product.id,
      isDefault: false,
      sortOrder: 1,
      pricePaisa: 28_000,
    });
    expect(created.body.data.sku).toMatch(/^P\d{6}$/);
    const again = await post(owner.headers, `/products/${product.id}/variants`, body);
    expect(again.status).toBe(200);
    expect(await db.$count(variants, eq(variants.productId, product.id))).toBe(2);

    // Making it the default takes the flag from the old default.
    const promoted = await request(app)
      .patch(`/api/v1/variants/${body.id}`)
      .set(owner.headers)
      .send({ isDefault: true, attributes: { size: "Family" } });
    expect(promoted.body.data).toMatchObject({ isDefault: true, attributes: { size: "Family" } });
    const old = await request(app).get(`/api/v1/variants/${variant.id}`).set(owner.headers);
    expect(old.body.data.isDefault).toBe(false);

    // Lowering the MRP below the price in force is refused; raising or clearing it is fine.
    const lowMrp = await request(app)
      .patch(`/api/v1/variants/${body.id}`)
      .set(owner.headers)
      .send({ mrpPaisa: 27_999 });
    expect(lowMrp.status).toBe(422);
    expect(lowMrp.body.error.details).toMatchObject({
      rule: "PRICE_ABOVE_MRP",
      pricePaisa: 28_000,
      mrpPaisa: 27_999,
    });
    const exactMrp = await request(app)
      .patch(`/api/v1/variants/${body.id}`)
      .set(owner.headers)
      .send({ mrpPaisa: 28_000 });
    expect(exactMrp.body.data.mrpPaisa).toBe(28_000);

    const audit = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "variant"), eq(auditLog.entityId, body.id)))
      .orderBy(asc(auditLog.seq));
    expect(audit.map((row) => row.action)).toEqual([
      "variant.created",
      "variant.updated",
      "variant.updated",
    ]);
  });

  it("keeps one active SKU and never blocks the default one", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { product, variant } = await buildProduct(db);

    const last = await post(owner.headers, `/variants/${variant.id}/status`, {
      status: "discontinued",
      reason: "Old size",
    });
    expect(last.status).toBe(422);
    expect(last.body.error.details.rule).toBe("LAST_VARIANT");

    const second = await buildVariant(db, product.id);
    const blockDefault = await post(owner.headers, `/variants/${variant.id}/status`, {
      status: "blocked",
      reason: "Old size",
    });
    expect(blockDefault.body.error.details.rule).toBe("LAST_VARIANT");
    const blocked = await post(owner.headers, `/variants/${second.id}/status`, {
      status: "blocked",
      reason: "Damaged batch",
    });
    expect(blocked.status).toBe(200);
    expect(blocked.body.data.status).toBe("blocked");
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "variant.status_changed"), eq(auditLog.entityId, second.id)));
    expect(entry).toMatchObject({ reason: "Damaged batch", after: { status: "blocked" } });
  });

  it("adds and removes barcodes: unique among active codes, one primary, never deleted", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { variant } = await buildProduct(db);
    const { variant: otherVariant } = await buildProduct(db);
    const code = ean13();
    const firstId = newId();

    const first = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: firstId,
      code,
    });
    expect(first.status).toBe(201);
    expect(first.body.data.barcodes).toEqual([
      expect.objectContaining({
        id: firstId,
        code,
        kind: "ean13",
        isPrimary: true,
        isActive: true,
      }),
    ]);
    const again = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: firstId,
      code,
    });
    expect(again.status).toBe(200);
    expect(again.body.data.barcodes).toHaveLength(1);

    const taken = await post(owner.headers, `/variants/${otherVariant.id}/barcodes`, {
      id: newId(),
      code,
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "code" });
    const badDigit = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: newId(),
      code: `${code.slice(0, 12)}${(Number(code[12]) + 5) % 10}`,
    });
    expect(badDigit.status).toBe(400);
    const both = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: newId(),
      code: ean13(),
      generate: true,
    });
    expect(both.status).toBe(400);
    const fraction = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: newId(),
      generate: true,
      packQtyMilli: 2_500,
    });
    expect(fraction.status).toBe(400);
    expect(fraction.body.error.details[0].path).toBe("packQtyMilli");

    const generatedId = newId();
    const generated = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: generatedId,
      generate: true,
      isPrimary: true,
    });
    expect(generated.status).toBe(201);
    const inHouse = generated.body.data.barcodes.find(
      (barcode: { id: string }) => barcode.id === generatedId,
    );
    expect(inHouse).toMatchObject({ kind: "inhouse", isPrimary: true });
    expect(isInHouseBarcode(inHouse.code)).toBe(true);
    expect(
      generated.body.data.barcodes.filter((barcode: { isPrimary: boolean }) => barcode.isPrimary),
    ).toHaveLength(1);

    // Removing the primary promotes the remaining unit barcode; the row stays, inactive.
    const removed = await request(app)
      .delete(`/api/v1/variants/${variant.id}/barcodes/${generatedId}`)
      .set(owner.headers);
    expect(removed.status).toBe(200);
    expect(removed.body.data.barcodes).toEqual([
      expect.objectContaining({ id: firstId, isPrimary: true, isActive: true }),
      expect.objectContaining({ id: generatedId, isPrimary: false, isActive: false }),
    ]);
    expect(await db.$count(barcodes, eq(barcodes.id, generatedId))).toBe(1);

    // A removed code is free for another SKU.
    await request(app)
      .delete(`/api/v1/variants/${variant.id}/barcodes/${firstId}`)
      .set(owner.headers)
      .expect(200);
    const reused = await post(owner.headers, `/variants/${otherVariant.id}/barcodes`, {
      id: newId(),
      code,
    });
    expect(reused.status).toBe(201);
    const foreign = await request(app)
      .delete(`/api/v1/variants/${otherVariant.id}/barcodes/${firstId}`)
      .set(owner.headers);
    expect(foreign.status).toBe(404);

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "variant"), eq(auditLog.entityId, variant.id)))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "barcode.added",
      "barcode.added",
      "barcode.removed",
      "barcode.removed",
    ]);
  });

  it("manages pack units with their barcodes and the purchase default", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { variant, unit } = await buildProduct(db);
    const carton = await buildUnit(db);
    const dozen = await buildUnit(db);
    const cartonId = newId();
    const cartonCode = ean13();
    const body = {
      id: cartonId,
      unitId: carton.id,
      factorMilli: 24_000,
      isPurchaseDefault: true,
      barcode: cartonCode,
    };

    const added = await post(owner.headers, `/variants/${variant.id}/packs`, body);
    expect(added.status).toBe(201);
    expect(added.body.data.packs).toEqual([
      expect.objectContaining({ id: cartonId, factorMilli: 24_000, isPurchaseDefault: true }),
    ]);
    expect(added.body.data.barcodes).toEqual([
      expect.objectContaining({ code: cartonCode, packQtyMilli: 24_000, packId: cartonId }),
    ]);
    expect((await post(owner.headers, `/variants/${variant.id}/packs`, body)).status).toBe(200);

    const sameShape = await post(owner.headers, `/variants/${variant.id}/packs`, {
      ...body,
      id: newId(),
      barcode: null,
    });
    expect(sameShape.status).toBe(409);
    expect(sameShape.body.error.details).toMatchObject({ reason: "DUPLICATE", packId: cartonId });
    const half = await post(owner.headers, `/variants/${variant.id}/packs`, {
      id: newId(),
      unitId: dozen.id,
      factorMilli: 12_500,
    });
    expect(half.status).toBe(400);
    const ownUnit = await post(owner.headers, `/variants/${variant.id}/packs`, {
      id: newId(),
      unitId: unit.id,
      factorMilli: 12_000,
    });
    expect(ownUnit.status).toBe(400);
    expect(ownUnit.body.error.details[0].path).toBe("unitId");

    // A second default pack takes the role over.
    const dozenId = newId();
    const second = await post(owner.headers, `/variants/${variant.id}/packs`, {
      id: dozenId,
      unitId: dozen.id,
      factorMilli: 12_000,
      isPurchaseDefault: true,
    });
    const defaults = second.body.data.packs.filter(
      (pack: { isPurchaseDefault: boolean }) => pack.isPurchaseDefault,
    );
    expect(defaults.map((pack: { id: string }) => pack.id)).toEqual([dozenId]);
    const back = await request(app)
      .patch(`/api/v1/variants/${variant.id}/packs/${cartonId}`)
      .set(owner.headers)
      .send({ isPurchaseDefault: true });
    expect(
      back.body.data.packs
        .filter((pack: { isPurchaseDefault: boolean }) => pack.isPurchaseDefault)
        .map((pack: { id: string }) => pack.id),
    ).toEqual([cartonId]);

    // A barcode tied to a pack sells exactly the pack's quantity.
    const wrongQty = await post(owner.headers, `/variants/${variant.id}/barcodes`, {
      id: newId(),
      generate: true,
      packId: dozenId,
      packQtyMilli: 6_000,
    });
    expect(wrongQty.status).toBe(400);
    expect(wrongQty.body.error.details[0].path).toBe("packQtyMilli");

    const closed = await post(
      owner.headers,
      `/variants/${variant.id}/packs/${cartonId}/deactivate`,
    );
    expect(closed.status).toBe(200);
    expect(
      closed.body.data.packs.find((pack: { id: string }) => pack.id === cartonId),
    ).toMatchObject({ isActive: false, isPurchaseDefault: false });
    // Its barcode stops scanning with it.
    expect(
      closed.body.data.barcodes.find((barcode: { code: string }) => barcode.code === cartonCode),
    ).toMatchObject({ isActive: false });
    const reopened = await post(
      owner.headers,
      `/variants/${variant.id}/packs/${cartonId}/activate`,
    );
    expect(
      reopened.body.data.packs.find((pack: { id: string }) => pack.id === cartonId),
    ).toMatchObject({ isActive: true });

    // A unit used by an active pack cannot be deactivated.
    const unitInUse = await post(owner.headers, `/units/${dozen.id}/deactivate`, {
      reason: "Unused",
    });
    expect(unitInUse.body.error.details).toMatchObject({ rule: "UNIT_IN_USE", activePacks: 1 });
  });

  it("keeps branch settings inside the actor's branches (CAT-08)", async () => {
    const mine = await buildBranch(db);
    const theirs = await buildBranch(db);
    const role = await buildRole(db, { permissions: ["product.view", "product.update"] });
    const editor = await actor({ roles: [role], branchIds: [mine.id] });
    const { product, variant } = await buildProduct(db);
    const url = (branchId: string) => `/api/v1/variants/${variant.id}/branches/${branchId}`;

    const initial = await request(app).get(url(mine.id)).set(editor.headers);
    expect(initial.status).toBe(200);
    expect(initial.body.data).toEqual({
      branchId: mine.id,
      isListed: true,
      overridePricePaisa: null,
      groupPricePaisa: null,
      effectivePricePaisa: variant.pricePaisa,
      minQtyMilli: null,
      maxQtyMilli: null,
      reorderQtyMilli: null,
      legalMaxQtyMilli: null,
      onHandMilli: 0,
      updatedAt: null,
    });

    const settings = {
      isListed: false,
      minQtyMilli: 5_000,
      maxQtyMilli: 40_000,
      reorderQtyMilli: 24_000,
    };
    const saved = await request(app).put(url(mine.id)).set(editor.headers).send(settings);
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ ...settings, branchId: mine.id });
    const stale = await request(app)
      .put(url(mine.id))
      .set(editor.headers)
      .send({ ...settings, ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    const upsideDown = await request(app)
      .put(url(mine.id))
      .set(editor.headers)
      .send({ ...settings, minQtyMilli: 50_000 });
    expect(upsideDown.status).toBe(400);
    const fractionOfMilli = await request(app)
      .put(url(mine.id))
      .set(editor.headers)
      .send({ ...settings, minQtyMilli: 1.5 });
    expect(fractionOfMilli.status).toBe(400);

    // Another branch's settings can be neither read nor written.
    expect((await request(app).get(url(theirs.id)).set(editor.headers)).status).toBe(403);
    const foreign = await request(app).put(url(theirs.id)).set(editor.headers).send(settings);
    expect(foreign.status).toBe(403);

    // `branch` appears on SKUs only when the request names a branch, which must be the actor's.
    const plain = await request(app).get(`/api/v1/products/${product.id}`).set(editor.headers);
    expect(plain.body.data.variants[0].branch).toBeUndefined();
    const inBranch = await request(app)
      .get(`/api/v1/products/${product.id}`)
      .set(cookieHeaders(editor.token, mine.id));
    expect(inBranch.body.data.variants[0].branch).toMatchObject({ ...settings, branchId: mine.id });
    const inForeign = await request(app)
      .get(`/api/v1/products/${product.id}`)
      .set(cookieHeaders(editor.token, theirs.id));
    expect(inForeign.status).toBe(403);
    const badHeader = await request(app)
      .get(`/api/v1/variants/${variant.id}`)
      .set({ ...editor.headers, "X-Branch-Id": "not-an-id" });
    expect(badHeader.status).toBe(400);
    expect(badHeader.body.error.details[0].path).toBe("header.x-branch-id");

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "variant.branch_updated"), eq(auditLog.entityId, variant.id)));
    expect(entry).toMatchObject({ branchId: mine.id, before: null, after: settings });
  });

  it("shows cost only to callers with cost.view", async () => {
    const branch = await buildBranch(db);
    const { product, variant } = await buildProduct(db);
    await db.insert(variantCosts).values({
      id: newId(),
      variantId: variant.id,
      branchId: branch.id,
      avgCostPaisa: 7_250,
      lastCostPaisa: 7_400,
      onHandMilli: 12_000,
    });
    const viewer = await actor({
      roles: [await buildRole(db, { permissions: ["product.view"] })],
      branchIds: [branch.id],
    });
    const costViewer = await actor({
      roles: [await buildRole(db, { permissions: ["product.view", "cost.view"] })],
      branchIds: [branch.id],
    });

    const without = await request(app)
      .get(`/api/v1/products/${product.id}`)
      .set(cookieHeaders(viewer.token, branch.id));
    expect(without.status).toBe(200);
    expect(without.body.data.variants[0].cost).toBeUndefined();
    expect(JSON.stringify(without.body)).not.toMatch(/cost/i);
    expect(without.body.data.variants[0].branch.onHandMilli).toBe(12_000);

    const withCost = await request(app)
      .get(`/api/v1/variants/${variant.id}`)
      .set(cookieHeaders(costViewer.token, branch.id));
    expect(withCost.body.data.cost).toEqual({
      branchId: branch.id,
      avgCostPaisa: 7_250,
      lastCostPaisa: 7_400,
    });
    // Cost belongs to a branch: without one there is nothing to show.
    const noBranch = await request(app)
      .get(`/api/v1/variants/${variant.id}`)
      .set(costViewer.headers);
    expect(noBranch.body.data.cost).toBeUndefined();
  });

  it("is closed to people without product.update", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const { product, variant } = await buildProduct(db);
    const branchId = cashier.branchIds[0] ?? "";
    expect(
      (await request(app).get(`/api/v1/variants/${variant.id}`).set(cashier.headers)).status,
    ).toBe(200);
    const attempts = await Promise.all([
      post(cashier.headers, `/products/${product.id}/variants`, {
        id: newId(),
        name: "Mine",
        pricePaisa: 1,
      }),
      request(app).patch(`/api/v1/variants/${variant.id}`).set(cashier.headers).send({ name: "X" }),
      post(cashier.headers, `/variants/${variant.id}/status`, { status: "blocked", reason: "x" }),
      post(cashier.headers, `/variants/${variant.id}/barcodes`, { id: newId(), generate: true }),
      request(app)
        .delete(`/api/v1/variants/${variant.id}/barcodes/${newId()}`)
        .set(cashier.headers),
      post(cashier.headers, `/variants/${variant.id}/packs`, {
        id: newId(),
        unitId: newId(),
        factorMilli: 12_000,
      }),
      request(app)
        .put(`/api/v1/variants/${variant.id}/branches/${branchId}`)
        .set(cashier.headers)
        .send({ isListed: false, minQtyMilli: null, maxQtyMilli: null, reorderQtyMilli: null }),
    ]);
    for (const res of attempts) {
      expect(res.status).toBe(403);
      expect(res.body.error.details.missing).toEqual(["product.update"]);
    }
  });
});

describe("compliance fields and search words (CAT-19, CAT-20, CAT-26)", () => {
  it("stores the BFSA registration, the restricted class and the search words", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = await references();
    const body = productBody(refs, {
      name: "Potato",
      bfsaNo: "BFSA-2026-0042",
      bfsaValidUntil: "2027-12-31",
      restrictedClass: null,
      searchAliases: ["alu", "Aloo", "batata"],
    });
    const created = await post(owner.headers, "/products", body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      bfsaNo: "BFSA-2026-0042",
      bfsaValidUntil: "2027-12-31",
      restrictedClass: null,
      searchAliases: ["alu", "Aloo", "batata"],
    });
    const twice = await post(owner.headers, "/products", {
      ...productBody(refs),
      searchAliases: ["chal", "CHAL"],
    });
    expect(twice.status).toBe(400);
    expect(twice.body.error.details[0].path).toBe("searchAliases");

    const patched = await request(app)
      .patch(`/api/v1/products/${body.id}`)
      .set(owner.headers)
      .send({ restrictedClass: "banned_packaging", searchAliases: ["alu"] });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({
      restrictedClass: "banned_packaging",
      searchAliases: ["alu"],
      bfsaNo: "BFSA-2026-0042",
    });
    const listed = await request(app).get("/api/v1/products?q=Potato").set(owner.headers);
    expect(listed.body.data[0]).toMatchObject({ restrictedClass: "banned_packaging" });
    const [row] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, body.id), eq(auditLog.action, "product.updated")));
    expect(row?.before).toMatchObject({
      restrictedClass: null,
      searchAliases: ["alu", "Aloo", "batata"],
    });
    expect(row?.after).toMatchObject({
      restrictedClass: "banned_packaging",
      searchAliases: ["alu"],
    });
    const unknown = await request(app)
      .patch(`/api/v1/products/${body.id}`)
      .set(owner.headers)
      .send({ restrictedClass: "alcohol" });
    expect(unknown.status).toBe(400);
  });
});
