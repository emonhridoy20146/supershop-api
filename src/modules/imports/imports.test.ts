import { gtinCheckDigit, type Permission } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  barcodes,
  brands,
  categories,
  importJobs,
  priceChanges,
  products,
  stockMovements,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildBusiness,
  buildRole,
  buildSession,
  buildUnit,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { expectLevelsMatchMovements } from "../purchasing/test-support";
import { assertSafeZip, parseCsv, writeCsv } from "./tabular";

const app = createApp();
const URL = "/api/v1/imports";

type Headers = Record<string, string>;

let branchId = "";
let owner: Headers = {};

async function staff(permissions: readonly Permission[]): Promise<Headers> {
  const role = await buildRole(db, { permissions });
  const { user } = await buildUser(db, { roles: [role], branchIds: [branchId] });
  const { token } = await buildSession(db, user.id);
  return cookieHeaders(token, branchId);
}

let codeSequence = 100_000_000;
/** A valid EAN-13 outside the in-house (04) and scale (2) ranges. */
function ean(): string {
  codeSequence += 1;
  const body = `590${codeSequence}`;
  return `${body}${gtinCheckDigit(body)}`;
}

const PRODUCT_HEADER = [
  "SKU",
  "Product name",
  "Variant name",
  "Category",
  "Brand",
  "Unit",
  "VAT %",
  "MRP (Tk)",
  "Price (Tk)",
  "Barcodes",
  "Track expiry",
];

function csv(header: readonly string[], rows: readonly (readonly string[])[]): Buffer {
  return writeCsv(header, rows);
}

function upload(headers: Headers, type: string, file: Buffer, name = "file.csv") {
  return request(app).post(URL).set(headers).field("type", type).attach("file", file, name);
}

function commit(headers: Headers, id: string, skipInvalid = false) {
  return request(app).post(`${URL}/${id}/commit`).set(headers).send({ skipInvalid });
}

async function productByName(name: string) {
  const [row] = await db.select().from(products).where(eq(products.name, name));
  return row;
}

beforeAll(async () => {
  await buildBusiness(db, { name: "Import Shop", defaultVatRateBp: 1500 });
  const branch = await buildBranch(db);
  branchId = branch.id;
  for (const unit of [
    { code: "pc", allowsFraction: false },
    { code: "kg", allowsFraction: true },
    { code: "l", allowsFraction: true },
  ]) {
    await buildUnit(db, unit);
  }
  const { user } = await buildUser(db, { roles: ["owner"] });
  const { token } = await buildSession(db, user.id);
  owner = cookieHeaders(token, branchId);
});

describe("import files (CAT-11)", () => {
  it("reads quoted CSV fields and refuses files it cannot read safely", async () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,"two\nlines",3')).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["1", "two\nlines", "3"],
    ]);
    // A cell that a spreadsheet would run as a formula is written with a leading quote.
    expect(writeCsv(["Name"], [["=HYPERLINK(1)"], ["-5"], ["Plain"]]).toString("utf8")).toBe(
      "\ufeffName\r\n'=HYPERLINK(1)\r\n'-5\r\nPlain\r\n",
    );
    const notText = await upload(owner, "products", Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    expect(notText.status).toBe(422);
    expect(notText.body.error.details.rule).toBe("FILE_REJECTED");
    // A ZIP whose part claims 10 bytes but inflates to far more is refused before exceljs.
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Sheet").addRow(["SKU"]);
    const real = Buffer.from(await workbook.xlsx.writeBuffer());
    expect(() => assertSafeZip(real)).not.toThrow();
    const lying = Buffer.from(real);
    const directory = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lying.writeUInt32LE(10, directory + 24);
    expect(() => assertSafeZip(lying)).toThrow(/expands|damaged/);
    const broken = await upload(
      owner,
      "products",
      Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(40)]),
      "x.xlsx",
    );
    expect(broken.status).toBe(422);
    expect(broken.body.error.details.rule).toBe("FILE_REJECTED");
    const header = await upload(
      owner,
      "products",
      csv(["Product name", "Colour"], [["Rice", "red"]]),
    );
    expect(header.status).toBe(201);
    expect(header.body.data).toMatchObject({ status: "preview", validCount: 0 });
    expect(header.body.data.errors).toEqual(
      expect.arrayContaining([
        { row: 1, column: "Colour", message: 'Unknown column "Colour"' },
        { row: 1, column: "category", message: "The column Category is missing" },
      ]),
    );
  });

  it("serves templates with the columns and instructions", async () => {
    const plain = await request(app).get(`${URL}/templates/products?format=csv`).set(owner);
    expect(plain.status).toBe(200);
    expect(plain.headers["content-type"]).toMatch(/text\/csv/);
    expect(parseCsv(plain.text.replace(/^\ufeff/, ""))[0]).toContain("Product name");
    const sheet = await request(app)
      .get(`${URL}/templates/opening_stock`)
      .set(owner)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(sheet.status).toBe(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(sheet.body as unknown as ExcelJS.Buffer);
    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual([
      "Opening stock",
      "Instructions",
    ]);
    const cashier = await staff(["product.view"]);
    expect((await request(app).get(`${URL}/templates/products`).set(cashier)).status).toBe(403);
    const stockOnly = await staff(["stock.view", "stock.import"]);
    expect((await request(app).get(`${URL}/templates/products`).set(stockOnly)).status).toBe(403);
  });
});

describe("product import (CAT-11)", () => {
  it("previews without writing, then commits all or only the valid rows", async () => {
    const codes = [ean(), ean(), ean()];
    const file = csv(PRODUCT_HEADER, [
      [
        "",
        "Miniket Rice",
        "1 kg",
        "Grocery > Rice",
        "Fresh",
        "pc",
        "",
        "95.00",
        "90.00",
        codes[0] ?? "",
        "no",
      ],
      [
        "",
        "Miniket Rice",
        "5 kg",
        "Grocery > Rice",
        "Fresh",
        "pc",
        "",
        "460",
        "450.50",
        `${codes[1]}|${codes[2]}`,
        "no",
      ],
      ["", "Soybean Oil", "", "Grocery > Oil", "", "l", "7.5", "", "185", "", ""],
      ["", "Bad Price", "", "Grocery > Rice", "", "pc", "", "10", "12", "", ""],
      ["", "No Unit", "", "Grocery > Rice", "", "box", "", "", "12", "", ""],
      ["", "Twin Code", "", "Grocery > Rice", "", "pc", "", "", "12", codes[0] ?? "", ""],
    ]);
    const previewed = await upload(owner, "products", file, "first.csv");
    expect(previewed.status).toBe(201);
    const job = previewed.body.data;
    expect(job).toMatchObject({
      type: "products",
      status: "preview",
      fileName: "first.csv",
      branch: null,
      rowCount: 6,
      validCount: 3,
      errorCount: 3,
      summary: {
        productsCreated: 2,
        variantsCreated: 3,
        categoriesCreated: 3,
        brandsCreated: 1,
        barcodesAdded: 3,
      },
    });
    expect(job.errors).toEqual([
      { row: 5, column: "price", message: "The price cannot be above the MRP" },
      { row: 6, column: "unit", message: "There is no unit with the code box" },
      { row: 7, column: "barcodes", message: `The barcode ${codes[0]} is also on row 2` },
    ]);
    // A preview writes nothing but the job.
    expect(await productByName("Miniket Rice")).toBeUndefined();
    expect(await db.select().from(categories)).toEqual([]);

    const refused = await commit(owner, job.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({ rule: "IMPORT_HAS_ERRORS", errorCount: 3 });
    expect(await productByName("Miniket Rice")).toBeUndefined();

    const committed = await commit(owner, job.id, true);
    expect(committed.status).toBe(200);
    expect(committed.body.data).toMatchObject({ status: "committed", validCount: 3 });
    const rice = await productByName("Miniket Rice");
    expect(rice).toMatchObject({ saleType: "piece", vatRateBp: 1500, trackExpiry: false });
    const riceVariants = await db
      .select()
      .from(variants)
      .where(eq(variants.productId, rice?.id ?? ""));
    expect(
      riceVariants
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((variant) => [variant.name, variant.mrpPaisa, variant.pricePaisa, variant.isDefault]),
    ).toEqual([
      ["1 kg", 9500, 9000, true],
      ["5 kg", 46_000, 45_050, false],
    ]);
    expect(riceVariants.every((variant) => /^P\d{6}$/.test(variant.sku))).toBe(true);
    const oil = await productByName("Soybean Oil");
    expect(oil).toMatchObject({ saleType: "volume", vatRateBp: 750, brandId: null });
    const riceCodes = await db
      .select()
      .from(barcodes)
      .where(eq(barcodes.code, codes[0] ?? ""));
    expect(riceCodes).toMatchObject([{ isPrimary: true, packQtyMilli: 1000, kind: "ean13" }]);
    const tree = await db.select().from(categories);
    expect(tree.map((row) => [row.name, row.depth]).sort()).toEqual([
      ["Grocery", 1],
      ["Oil", 2],
      ["Rice", 2],
    ]);
    expect((await db.select().from(brands)).map((row) => row.name)).toEqual(["Fresh"]);
    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, job.id))
    ).map((row) => row.action);
    expect(actions).toEqual(["import.previewed", "import.committed"]);
    const [stored] = await db.select().from(importJobs).where(eq(importJobs.id, job.id));
    expect(stored?.payload).toBeNull();

    // Committing again changes nothing; a committed import cannot be discarded.
    const again = await commit(owner, job.id, true);
    expect(again.status).toBe(200);
    expect(await db.select().from(products)).toHaveLength(2);
    expect((await request(app).post(`${URL}/${job.id}/discard`).set(owner).send({})).status).toBe(
      409,
    );
  });

  it("updates SKUs from an edited export: prices through the price history, barcodes added", async () => {
    const exported = await request(app).get("/api/v1/exports/products?format=csv").set(owner);
    expect(exported.status).toBe(200);
    expect(exported.headers["content-disposition"]).toMatch(/attachment; filename="products-/);
    const [header = [], ...rows] = parseCsv(exported.text.replace(/^\ufeff/, "")).filter(
      (row) => row.length > 1,
    );
    expect(rows).toHaveLength(3);
    const column = (name: string) => header.indexOf(name);
    const fiveKg = rows.find((row) => row[column("Variant name")] === "5 kg") ?? [];
    expect(fiveKg[column("Price (Tk)")]).toBe("450.50");
    expect(fiveKg[column("VAT %")]).toBe("15");
    const added = ean();
    const edited = rows.map((row) =>
      row === fiveKg
        ? row.map((cell, index) =>
            index === column("Price (Tk)")
              ? "440.00"
              : index === column("MRP (Tk)")
                ? "455.00"
                : index === column("Barcodes")
                  ? `${cell}|${added}`
                  : cell,
          )
        : row,
    );
    // Someone without the right to change prices sees that row refused.
    const editor = await staff([
      "product.view",
      "product.create",
      "product.update",
      "product.import",
    ]);
    const limited = await upload(editor, "products", csv(header, edited));
    expect(limited.body.data.errors).toEqual([
      {
        row: rows.indexOf(fiveKg) + 2,
        column: "price",
        message: "This changes the price, and you may not change prices; leave it as it is",
      },
    ]);

    const previewed = await upload(owner, "products", csv(header, edited), "edited.csv");
    expect(previewed.body.data).toMatchObject({
      validCount: 3,
      errorCount: 0,
      summary: {
        productsCreated: 0,
        variantsUpdated: 1,
        pricesChanged: 1,
        barcodesAdded: 1,
        rowsUnchanged: 2,
      },
    });
    expect((await commit(owner, previewed.body.data.id)).status).toBe(200);
    const sku = fiveKg[column("SKU")] ?? "";
    // An imported price is a request like any other; a second person approves it (AUTH-16).
    const [requested] = await db
      .select()
      .from(priceChanges)
      .innerJoin(variants, eq(variants.id, priceChanges.variantId))
      .where(eq(variants.sku, sku));
    expect(requested?.price_changes.status).toBe("pending_approval");
    const checker = await staff(["product.price.approve"]);
    await request(app)
      .post(`/api/v1/price-changes/${requested?.price_changes.id ?? ""}/approve`)
      .set(checker)
      .expect(200);
    const [variant] = await db.select().from(variants).where(eq(variants.sku, sku));
    expect(variant).toMatchObject({ pricePaisa: 44_000, mrpPaisa: 45_500 });
    const history = await db
      .select()
      .from(priceChanges)
      .where(eq(priceChanges.variantId, variant?.id ?? ""));
    expect(history).toMatchObject([
      {
        oldPricePaisa: 45_050,
        newPricePaisa: 44_000,
        status: "applied",
        reason: "Import edited.csv",
      },
    ]);
    expect(
      await db
        .select()
        .from(barcodes)
        .where(and(eq(barcodes.variantId, variant?.id ?? ""), eq(barcodes.isActive, true))),
    ).toHaveLength(3);
  });

  it("never changes the unit of a product, and creates categories only for those who may", async () => {
    const [rice] = await db.select().from(variants).where(eq(variants.name, "1 kg"));
    const sku = rice?.sku ?? "";
    const unitChange = await upload(
      owner,
      "products",
      csv(PRODUCT_HEADER, [
        [sku, "Miniket Rice", "1 kg", "Grocery > Rice", "Fresh", "kg", "", "95", "90", "", "no"],
      ]),
    );
    expect(unitChange.body.data.errors).toEqual([
      { row: 2, column: "unit", message: "The unit of an existing product cannot change" },
    ]);
    const editor = await staff([
      "product.view",
      "product.create",
      "product.update",
      "product.import",
    ]);
    const newCategory = await upload(
      editor,
      "products",
      csv(PRODUCT_HEADER, [
        ["", "Lentils", "", "Grocery > Pulses", "", "pc", "", "", "120", "", ""],
      ]),
    );
    expect(newCategory.body.data.errors).toEqual([
      {
        row: 2,
        column: "category",
        message: "There is no category Grocery > Pulses, and you may not create categories",
      },
    ]);
    // A new row with the name of an existing product joins it as a variant.
    const joined = await upload(
      editor,
      "products",
      csv(PRODUCT_HEADER, [
        ["", "Miniket Rice", "25 kg", "Grocery > Rice", "Fresh", "pc", "", "", "2200", "", ""],
      ]),
    );
    expect(joined.body.data).toMatchObject({
      errorCount: 0,
      summary: { productsCreated: 0, variantsCreated: 1 },
    });
  });

  it("checks the file again at commit: a barcode taken since the preview blocks it", async () => {
    const code = ean();
    const previewed = await upload(
      owner,
      "products",
      csv(PRODUCT_HEADER, [
        ["", "Late Biscuit", "", "Grocery > Snacks", "", "pc", "", "", "20", code, ""],
      ]),
    );
    expect(previewed.body.data.errorCount).toBe(0);
    const [other] = await db.select().from(variants).where(eq(variants.name, "1 kg"));
    await db.insert(barcodes).values({
      id: newId(),
      variantId: other?.id ?? "",
      code,
      kind: "ean13",
      packQtyMilli: 1000,
      isPrimary: false,
    });
    const refused = await commit(owner, previewed.body.data.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.errors[0]).toMatchObject({ row: 2, column: "barcodes" });
    expect(await productByName("Late Biscuit")).toBeUndefined();

    // An expired preview cannot be committed; a discarded one neither.
    const later = await upload(
      owner,
      "products",
      csv(PRODUCT_HEADER, [
        ["", "Late Cake", "", "Grocery > Snacks", "", "pc", "", "", "20", "", ""],
      ]),
    );
    await db
      .update(importJobs)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(importJobs.id, later.body.data.id));
    const expired = await commit(owner, later.body.data.id);
    expect(expired.status).toBe(422);
    expect(expired.body.error.details.rule).toBe("IMPORT_EXPIRED");
    const discarded = await request(app)
      .post(`${URL}/${later.body.data.id}/discard`)
      .set(owner)
      .send({});
    expect(discarded.body.data.status).toBe("discarded");
    expect((await commit(owner, later.body.data.id)).status).toBe(409);
  });

  it("imports 500 products end to end (phase 2 exit check)", async () => {
    const header = [
      "Product name",
      "Variant name",
      "Category",
      "Brand",
      "Unit",
      "MRP (Tk)",
      "Price (Tk)",
      "Barcodes",
    ];
    const rows = Array.from({ length: 500 }, (_, index) => [
      `Bulk product ${index + 1}`,
      "Standard",
      `Bulk > Aisle ${(index % 10) + 1}`,
      `Maker ${(index % 25) + 1}`,
      index % 3 === 0 ? "kg" : "pc",
      `${100 + index}.00`,
      `${95 + index}.50`,
      ean(),
    ]);
    const started = Date.now();
    const previewed = await upload(owner, "products", csv(header, rows), "bulk.csv");
    expect(previewed.body.data).toMatchObject({ rowCount: 500, validCount: 500, errorCount: 0 });
    const committed = await commit(owner, previewed.body.data.id);
    expect(committed.status).toBe(200);
    expect(committed.body.data.summary).toMatchObject({
      productsCreated: 500,
      variantsCreated: 500,
      categoriesCreated: 11,
      brandsCreated: 25,
      barcodesAdded: 500,
    });
    const [count] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(products)
      .where(sql`${products.name} like 'Bulk product %'`);
    expect(count?.n).toBe(500);
    const weighed = await productByName("Bulk product 4");
    expect(weighed?.saleType).toBe("weight");
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 120_000);

  it("lists and reads imports by permission", async () => {
    const listed = await request(app).get(`${URL}?type=products&pageSize=2`).set(owner);
    expect(listed.status).toBe(200);
    expect(listed.body.meta).toMatchObject({ page: 1, pageSize: 2 });
    expect(listed.body.meta.total).toBeGreaterThan(2);
    const stockOnly = await staff(["stock.view", "stock.import"]);
    const theirs = await request(app).get(URL).set(stockOnly);
    expect(theirs.body.data.every((job: { type: string }) => job.type === "opening_stock")).toBe(
      true,
    );
    const id = listed.body.data[0].id as string;
    expect((await request(app).get(`${URL}/${id}`).set(stockOnly)).status).toBe(404);
  });
  it("counts only the categories that valid rows create", async () => {
    const tag = newId().slice(-6);
    const file = csv(PRODUCT_HEADER, [
      ["", `Good ${tag}`, "", `Known ${tag}`, "", "pc", "", "", "20", "", ""],
      // Invalid in several ways, alone in a category no valid row uses.
      ["", `Bad ${tag}`, "", `Orphan ${tag} > Child`, "", "pc", "", "10", "12", "", ""],
      ["", `No unit ${tag}`, "", `Orphan2 ${tag}`, "", "crate", "", "", "12", "", ""],
      ["", `Twin ${tag}`, "", `Orphan3 ${tag}`, "", "pc", "", "", "12", "123", ""],
      ["", `Unreadable ${tag}`, "", `Orphan4 ${tag}`, "", "pc", "abc", "", "x12", "", "maybe"],
    ]);
    const previewed = await upload(owner, "products", file, "orphan.csv");
    expect(previewed.body.data).toMatchObject({ validCount: 1, errorCount: 4 });
    expect(previewed.body.data.summary).toMatchObject({ productsCreated: 1, categoriesCreated: 1 });
    const committed = await commit(owner, previewed.body.data.id, true);
    expect(committed.status).toBe(200);
    expect(committed.body.data.summary).toMatchObject({ productsCreated: 1, categoriesCreated: 1 });
    const orphan = await db
      .select()
      .from(categories)
      .where(sql`${categories.name} like ${`Orphan%${tag}%`}`);
    expect(orphan).toEqual([]);
  });
});

describe("opening stock import (INV-10)", () => {
  it("finds SKUs by SKU or barcode, previews, and posts through the stock ledger", async () => {
    const [kg] = await db.select().from(variants).where(eq(variants.name, "1 kg"));
    const [unitCode] = await db
      .select()
      .from(barcodes)
      .where(and(eq(barcodes.variantId, kg?.id ?? ""), eq(barcodes.isPrimary, true)));
    const [fiveKg] = await db.select().from(variants).where(eq(variants.name, "5 kg"));
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Stock");
    sheet.addRow([
      "SKU",
      "Barcode",
      "Location",
      "Quantity",
      "Unit cost (Tk)",
      "Batch no.",
      "Expiry date",
    ]);
    sheet.addRow(["", unitCode?.code ?? "", "", 12, 80.5, "", ""]);
    sheet.addRow([
      fiveKg?.sku ?? "",
      "",
      "back",
      "3",
      "400",
      "B-1",
      new Date(Date.UTC(2099, 5, 30)),
    ]);
    sheet.addRow([fiveKg?.sku ?? "", "", "", 1.5, "400", "", ""]);
    sheet.addRow(["NOPE-1", "", "", 1, 1, "", ""]);
    const file = Buffer.from(await workbook.xlsx.writeBuffer());

    // The branch is the acting branch.
    const noBranch = { ...owner };
    delete noBranch["X-Branch-Id"];
    expect((await upload(noBranch, "opening_stock", file, "stock.xlsx")).status).toBe(400);

    const clerk = await staff(["stock.view", "stock.import"]);
    const previewed = await upload(clerk, "opening_stock", file, "stock.xlsx");
    expect(previewed.status).toBe(201);
    expect(previewed.body.data).toMatchObject({
      type: "opening_stock",
      branch: { id: branchId },
      rowCount: 4,
      validCount: 2,
      errorCount: 2,
      summary: { lines: 2, variants: 2 },
    });
    // The value of the stock is cost data.
    expect(previewed.body.data.summary.valuePaisa).toBeUndefined();
    expect(previewed.body.data.errors).toEqual([
      { row: 4, column: "qty", message: `${fiveKg?.sku} is counted in whole pieces` },
      { row: 5, column: "sku", message: "There is no SKU NOPE-1" },
    ]);
    const ownerView = await request(app).get(`${URL}/${previewed.body.data.id}`).set(owner);
    // 12 × ৳80.50 + 3 × ৳400.00.
    expect(ownerView.body.data.summary.valuePaisa).toBe(96_600 + 120_000);

    const committed = await commit(clerk, previewed.body.data.id, true);
    expect(committed.status).toBe(200);
    const movements = await db
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.refId, previewed.body.data.id));
    expect(movements.map((movement) => [movement.type, movement.qtyMilli]).sort()).toEqual([
      ["opening", 12_000],
      ["opening", 3000],
    ]);
    expect(await expectLevelsMatchMovements(kg?.id ?? "")).toBe(12_000);
    expect(await expectLevelsMatchMovements(fiveKg?.id ?? "")).toBe(3000);
    expect((await commit(clerk, previewed.body.data.id, true)).status).toBe(200);
    expect(
      await db
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.refId, previewed.body.data.id)),
    ).toHaveLength(2);
  });
});
