import { gtinCheckDigit } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { barcodes, variantBranch, variantCosts } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildCategory,
  buildProduct,
  buildRole,
  buildSession,
  buildUnit,
  buildUser,
  buildVariant,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

function ean13(body: string): string {
  return `${body}${gtinCheckDigit(body)}`;
}

const TOOTHPASTE_CODE = ean13("890100000001");
const CARTON_CODE = ean13("890100000002");

type Built = Awaited<ReturnType<typeof buildProduct>>;
let branch: Awaited<ReturnType<typeof buildBranch>>;
let otherBranch: Awaited<ReturnType<typeof buildBranch>>;
let toothpaste: Built;
let toothpasteLarge: Awaited<ReturnType<typeof buildVariant>>;
let rice: Built;
let pos: { headers: Record<string, string>; token: string };
let stockViewer: { headers: Record<string, string>; token: string };

async function actor(options: Parameters<typeof buildUser>[1]) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, token, headers: cookieHeaders(token) };
}

function search(headers: Record<string, string>, q: string, extra = "") {
  return request(app)
    .get(`/api/v1/catalog/search?q=${encodeURIComponent(q)}${extra}`)
    .set(headers);
}

beforeAll(async () => {
  branch = await buildBranch(db);
  otherBranch = await buildBranch(db);
  toothpaste = await buildProduct(db, {
    name: "Colgate Toothpaste",
    vatRateBp: 1500,
    variant: {
      name: "Colgate Toothpaste 100 g",
      sku: "COL-100",
      mrpPaisa: 9_500,
      pricePaisa: 9_000,
      barcode: TOOTHPASTE_CODE,
    },
  });
  toothpasteLarge = await buildVariant(db, toothpaste.product.id, {
    name: "Colgate Toothpaste 200 g",
    sku: "COL-200",
    pricePaisa: 17_000,
    sortOrder: 1,
  });
  await db.insert(barcodes).values({
    id: newId(),
    variantId: toothpaste.variant.id,
    code: CARTON_CODE,
    kind: "ean13",
    packQtyMilli: 12_000,
  });
  rice = await buildProduct(db, {
    name: "Miniket Rice",
    saleType: "weight",
    variant: { name: "Miniket Rice loose", sku: "RICE-LOOSE", pricePaisa: 7_200 },
  });
  await buildProduct(db, {
    name: "Recalled Noodles",
    status: "blocked",
    variant: { name: "Recalled Noodles 60 g", sku: "NOODLE-60", barcode: "RECALLED-60" },
  });
  // Filler so that matching is not trivially "everything".
  for (const name of ["Lifebuoy Soap", "Teer Soyabean Oil", "Fresh Sugar", "Ispahani Tea"]) {
    await buildProduct(db, { name });
  }
  await db.insert(variantBranch).values({
    id: newId(),
    variantId: toothpaste.variant.id,
    branchId: branch.id,
    pricePaisa: 8_800,
  });
  await db.insert(variantCosts).values({
    id: newId(),
    variantId: toothpaste.variant.id,
    branchId: branch.id,
    avgCostPaisa: 7_000,
    onHandMilli: 36_000,
  });
  pos = await actor({ roles: ["cashier"], branchIds: [branch.id] });
  stockViewer = await actor({
    roles: [await buildRole(db, { permissions: ["product.view", "stock.view"] })],
    branchIds: [branch.id],
  });
});

describe("GET /catalog/search (CAT-14)", () => {
  it("finds a SKU by its barcode, with the quantity one scan sells", async () => {
    const unit = await search(pos.headers, TOOTHPASTE_CODE);
    expect(unit.status).toBe(200);
    expect(unit.body.data).toEqual([
      {
        variantId: toothpaste.variant.id,
        productId: toothpaste.product.id,
        sku: "COL-100",
        productName: "Colgate Toothpaste",
        variantName: "Colgate Toothpaste 100 g",
        matchedBy: "barcode",
        barcode: TOOTHPASTE_CODE,
        packQtyMilli: 1_000,
        saleType: "piece",
        unitCode: toothpaste.unit.code,
        status: "active",
        sellable: true,
        vatRateBp: 1500,
        mrpPaisa: 9_500,
        // No acting branch: the base price.
        pricePaisa: 9_000,
      },
    ]);
    const carton = await search(pos.headers, CARTON_CODE);
    expect(carton.body.data).toEqual([
      expect.objectContaining({
        variantId: toothpaste.variant.id,
        matchedBy: "barcode",
        barcode: CARTON_CODE,
        packQtyMilli: 12_000,
      }),
    ]);
  });

  it("finds a SKU by its SKU code, in any letter case", async () => {
    const res = await search(pos.headers, "col-200");
    expect(res.body.data).toEqual([
      expect.objectContaining({
        variantId: toothpasteLarge.id,
        matchedBy: "sku",
        barcode: null,
        packQtyMilli: 1_000,
        pricePaisa: 17_000,
      }),
    ]);
    const weighed = await search(pos.headers, "RICE-LOOSE");
    expect(weighed.body.data[0]).toMatchObject({ saleType: "weight", unitCode: rice.unit.code });
  });

  it("finds products by part of a name and by a misspelt name", async () => {
    const partial = await search(pos.headers, "colga");
    expect(partial.body.data.map((hit: { sku: string }) => hit.sku)).toEqual([
      "COL-100",
      "COL-200",
    ]);
    expect(partial.body.data[0]).toMatchObject({ matchedBy: "name", barcode: TOOTHPASTE_CODE });

    for (const typo of ["colgat tothpaste", "Cologate toothpast", "tooth paste colgate"]) {
      const res = await search(pos.headers, typo);
      expect(
        res.body.data.map((hit: { sku: string }) => hit.sku),
        typo,
      ).toEqual(["COL-100", "COL-200"]);
    }
    const misspeltRice = await search(pos.headers, "minikit rise");
    expect(misspeltRice.body.data.map((hit: { sku: string }) => hit.sku)).toEqual(["RICE-LOOSE"]);

    // Words narrow the result to the SKU that has them all.
    const narrowed = await search(pos.headers, "colgate 200");
    expect(narrowed.body.data.map((hit: { sku: string }) => hit.sku)).toEqual(["COL-200"]);
    const limited = await search(pos.headers, "colgate", "&limit=1");
    expect(limited.body.data).toHaveLength(1);
    const nothing = await search(pos.headers, "zzzzqqqq");
    expect(nothing.body.data).toEqual([]);
    // LIKE wildcards are plain text.
    const wildcard = await search(pos.headers, "%");
    expect(wildcard.body.data).toEqual([]);
  });

  it("finds a product by one of its search words, misspelt or not (CAT-26)", async () => {
    const owner = await actor({ roles: ["owner"] });
    const refs = {
      category: await buildCategory(db),
      unit: await buildUnit(db),
    };
    const created = await request(app)
      .post("/api/v1/products")
      .set(owner.headers)
      .send({
        id: newId(),
        name: "Potato Diamond",
        categoryId: refs.category.id,
        baseUnitId: refs.unit.id,
        saleType: "piece",
        vatRateBp: 0,
        searchAliases: ["alu", "gol alu"],
        variants: [{ id: newId(), name: "Loose", pricePaisa: 4000 }],
      });
    expect(created.status).toBe(201);
    for (const q of ["alu", "gol alu", "aloo diamond"]) {
      const found = await request(app)
        .get(`/api/v1/catalog/search?q=${encodeURIComponent(q)}`)
        .set(owner.headers);
      expect(found.status).toBe(200);
      expect(found.body.data.map((hit: { productName: string }) => hit.productName)).toContain(
        "Potato Diamond",
      );
    }
  });

  it("prices in the acting branch and shows stock only with stock.view", async () => {
    const inBranch = await search(cookieHeaders(pos.token, branch.id), TOOTHPASTE_CODE);
    expect(inBranch.body.data[0]).toMatchObject({ pricePaisa: 8_800, mrpPaisa: 9_500 });
    expect(inBranch.body.data[0]).not.toHaveProperty("onHandMilli");

    const withStock = await search(cookieHeaders(stockViewer.token, branch.id), "colgate");
    expect(
      withStock.body.data.map((hit: { sku: string; pricePaisa: number; onHandMilli: number }) => [
        hit.sku,
        hit.pricePaisa,
        hit.onHandMilli,
      ]),
    ).toEqual([
      ["COL-100", 8_800, 36_000],
      ["COL-200", 17_000, 0],
    ]);
    // Without a branch there is no stock to show, even with the permission.
    const noBranch = await search(stockViewer.headers, "COL-100");
    expect(noBranch.body.data[0]).not.toHaveProperty("onHandMilli");
    expect(JSON.stringify(withStock.body)).not.toMatch(/cost/i);

    const foreign = await search(cookieHeaders(pos.token, otherBranch.id), "colgate");
    expect(foreign.status).toBe(403);
  });

  it("leaves blocked and unlisted SKUs out of name results but identifies them by code", async () => {
    const byName = await search(pos.headers, "recalled noodles");
    expect(byName.body.data).toEqual([]);
    const backOffice = await search(pos.headers, "recalled noodles", "&includeInactive=true");
    expect(backOffice.body.data).toEqual([
      expect.objectContaining({ sku: "NOODLE-60", status: "blocked", sellable: false }),
    ]);
    // A scan of a blocked item tells the cashier why it cannot be sold.
    const scanned = await search(pos.headers, "RECALLED-60");
    expect(scanned.body.data).toEqual([
      expect.objectContaining({ matchedBy: "barcode", status: "blocked", sellable: false }),
    ]);

    await db.insert(variantBranch).values({
      id: newId(),
      variantId: rice.variant.id,
      branchId: branch.id,
      isListed: false,
    });
    const unlisted = await search(cookieHeaders(pos.token, branch.id), "miniket");
    expect(unlisted.body.data).toEqual([]);
    const elsewhere = await search(pos.headers, "miniket");
    expect(elsewhere.body.data).toHaveLength(1);
    const bySku = await search(cookieHeaders(pos.token, branch.id), "RICE-LOOSE");
    expect(bySku.body.data[0]).toMatchObject({ status: "active", sellable: false });
  });

  it("uses the trigram indexes for name search", async () => {
    await db.transaction(async (tx) => {
      // Tiny test tables would be scanned; switch that off to see which index the plan can use.
      await tx.execute(sql`set local enable_seqscan = off`);
      const plan = await tx.execute<{ "QUERY PLAN": string }>(
        sql`explain select id from variants where name ilike '%colga%' or 'colga' <% name`,
      );
      expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "variants_name_trgm_idx",
      );
      const productPlan = await tx.execute<{ "QUERY PLAN": string }>(
        sql`explain select id from products where name ilike '%colga%' or 'colga' <% name`,
      );
      expect(productPlan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "products_name_trgm_idx",
      );
    });
  });

  it("validates the query and needs product.view", async () => {
    expect((await search(pos.headers, "")).status).toBe(400);
    expect((await search(pos.headers, "soap", "&limit=500")).status).toBe(400);
    const nobody = await actor({ roles: [await buildRole(db, { permissions: ["stock.view"] })] });
    const res = await search(nobody.headers, "soap");
    expect(res.status).toBe(403);
    expect(res.body.error.details.missing).toEqual(["product.view"]);
    const lookup = await request(app)
      .get(`/api/v1/catalog/barcodes/${TOOTHPASTE_CODE}`)
      .set(nobody.headers);
    expect(lookup.status).toBe(403);
    expect((await request(app).get("/api/v1/catalog/search?q=soap")).status).toBe(401);
  });
});

describe("GET /catalog/barcodes/:code", () => {
  it("returns the SKU of an active barcode, or 404", async () => {
    const found = await request(app)
      .get(`/api/v1/catalog/barcodes/${CARTON_CODE}`)
      .set(cookieHeaders(pos.token, branch.id));
    expect(found.status).toBe(200);
    expect(found.body.data).toMatchObject({
      variantId: toothpaste.variant.id,
      matchedBy: "barcode",
      packQtyMilli: 12_000,
      pricePaisa: 8_800,
    });
    const missing = await request(app)
      .get("/api/v1/catalog/barcodes/0000000000000")
      .set(pos.headers);
    expect(missing.status).toBe(404);
    // A name is not a barcode.
    const name = await request(app).get("/api/v1/catalog/barcodes/colgate").set(pos.headers);
    expect(name.status).toBe(404);
  });
});

describe("POST /catalog/scan (CAT-24)", () => {
  it("reads GS1 DataMatrix and Digital Link codes for receiving, and plain barcodes", async () => {
    const gtin = `0${TOOTHPASTE_CODE}`;
    const scan = (code: string) =>
      request(app).post("/api/v1/catalog/scan").set(pos.headers).send({ code });
    const matrix = await scan(`01${gtin}17271231\u001d10LOT-77\u001d21SN0001`);
    expect(matrix.status).toBe(200);
    expect(matrix.body.data.match).toMatchObject({ variantId: toothpaste.variant.id });
    expect(matrix.body.data.gs1).toMatchObject({
      gtin,
      batch: "LOT-77",
      expiryDate: "2027-12-31",
      serial: "SN0001",
    });
    const link = await scan(`https://id.example.com/01/${gtin}/10/B9?17=280630`);
    expect(link.body.data.match).toMatchObject({ variantId: toothpaste.variant.id });
    expect(link.body.data.gs1).toMatchObject({ batch: "B9", expiryDate: "2028-06-30" });

    const plain = await scan(TOOTHPASTE_CODE);
    expect(plain.body.data).toMatchObject({
      match: { variantId: toothpaste.variant.id },
      gs1: null,
    });
    const unknown = await scan(`01${ean13("0890199999999").padStart(14, "0")}10X`);
    expect(unknown.body.data.match).toBeNull();
    expect(unknown.body.data.gs1).toMatchObject({ batch: "X" });
  });
});
