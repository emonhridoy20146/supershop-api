import { MAX_PRODUCT_IMAGES } from "@supershop/shared";
import { and, asc, eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, files } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBusiness,
  buildCategory,
  buildProduct,
  buildSession,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

let shade = 0;
/** A photo with camera metadata; every call gives different pixels. */
function photo(width = 2400, height = 1800): Promise<Buffer> {
  shade = (shade + 17) % 255;
  return sharp({ create: { width, height, channels: 3, background: { r: shade, g: 90, b: 40 } } })
    .jpeg()
    .withExif({ IFD0: { ImageDescription: "shop back room" } })
    .toBuffer();
}

async function upload(headers: Record<string, string>, purpose = "catalog_image") {
  const res = await request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", purpose)
    .attach("file", await photo(), { filename: "photo.jpg", contentType: "image/jpeg" });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; url: string; mime: string; width: number; height: number };
}

function addImage(headers: Record<string, string>, productId: string, fileId: string) {
  return request(app).post(`/api/v1/products/${productId}/images`).set(headers).send({ fileId });
}

describe("product images (CAT-07)", () => {
  it("links uploaded WebP images to a product, in order, and serves them publicly", async () => {
    const owner = await actor({ roles: ["owner"] });
    const { product } = await buildProduct(db);
    const first = await upload(owner.headers);
    // Uploads are shrunk, re-encoded to WebP and public.
    expect(first).toMatchObject({ mime: "image/webp", width: 1600, height: 1200 });
    expect(first.url).toMatch(/^\/api\/v1\/media\//);
    const second = await upload(owner.headers);

    const added = await addImage(owner.headers, product.id, first.id);
    expect(added.status).toBe(201);
    expect(added.body.data).toEqual([
      {
        id: expect.any(String),
        fileId: first.id,
        url: first.url,
        width: 1600,
        height: 1200,
        sortOrder: 0,
      },
    ]);
    // Linking the same file again changes nothing.
    const again = await addImage(owner.headers, product.id, first.id);
    expect(again.status).toBe(200);
    expect(again.body.data).toHaveLength(1);
    const both = await addImage(owner.headers, product.id, second.id);
    expect(both.body.data.map((image: { fileId: string }) => image.fileId)).toEqual([
      first.id,
      second.id,
    ]);

    const [file] = await db.select().from(files).where(eq(files.id, first.id));
    expect(file).toMatchObject({ ownerType: "product", ownerId: product.id, visibility: "public" });
    const served = await request(app).get(first.url);
    expect(served.status).toBe(200);
    expect(served.headers["content-type"]).toBe("image/webp");

    const detail = await request(app).get(`/api/v1/products/${product.id}`).set(owner.headers);
    expect(detail.body.data.images).toHaveLength(2);
    const listed = await request(app)
      .get(`/api/v1/products?q=${encodeURIComponent(product.name)}`)
      .set(owner.headers);
    expect(listed.body.data[0].image).toEqual({ url: first.url });

    // Reorder: the second image becomes the cover.
    const [firstImage, secondImage] = both.body.data as { id: string }[];
    if (!firstImage || !secondImage) throw new Error("two images expected");
    const partial = await request(app)
      .put(`/api/v1/products/${product.id}/images/order`)
      .set(owner.headers)
      .send({ imageIds: [secondImage.id] });
    expect(partial.status).toBe(400);
    const twice = await request(app)
      .put(`/api/v1/products/${product.id}/images/order`)
      .set(owner.headers)
      .send({ imageIds: [secondImage.id, secondImage.id] });
    expect(twice.status).toBe(400);
    const reordered = await request(app)
      .put(`/api/v1/products/${product.id}/images/order`)
      .set(owner.headers)
      .send({ imageIds: [secondImage.id, firstImage.id] });
    expect(reordered.status).toBe(200);
    expect(
      reordered.body.data.map((image: { id: string; sortOrder: number }) => [
        image.id,
        image.sortOrder,
      ]),
    ).toEqual([
      [secondImage.id, 0],
      [firstImage.id, 1],
    ]);

    // Removing the cover closes the gap and frees the file.
    const removed = await request(app)
      .delete(`/api/v1/products/${product.id}/images/${secondImage.id}`)
      .set(owner.headers);
    expect(removed.status).toBe(200);
    expect(removed.body.data).toEqual([
      expect.objectContaining({ id: firstImage.id, sortOrder: 0 }),
    ]);
    const [freed] = await db.select().from(files).where(eq(files.id, second.id));
    expect(freed).toMatchObject({ ownerType: null, ownerId: null });
    const gone = await request(app)
      .delete(`/api/v1/products/${product.id}/images/${secondImage.id}`)
      .set(owner.headers);
    expect(gone.status).toBe(404);

    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "product"), eq(auditLog.entityId, product.id)))
      .orderBy(asc(auditLog.seq));
    expect(actions.map((row) => row.action)).toEqual([
      "product.image_added",
      "product.image_added",
      "product.images_reordered",
      "product.image_removed",
    ]);
  });

  it("takes only catalog images that nothing else uses", async () => {
    const owner = await actor({ roles: ["owner"] });
    await buildBusiness(db);
    const { product } = await buildProduct(db);
    const { product: other } = await buildProduct(db);

    const logo = await upload(owner.headers, "business_logo");
    const wrongPurpose = await addImage(owner.headers, product.id, logo.id);
    expect(wrongPurpose.status).toBe(400);
    expect(wrongPurpose.body.error.details[0].path).toBe("fileId");
    const unknown = await addImage(owner.headers, product.id, newId());
    expect(unknown.status).toBe(400);

    const image = await upload(owner.headers);
    expect((await addImage(owner.headers, product.id, image.id)).status).toBe(201);
    const stolen = await addImage(owner.headers, other.id, image.id);
    expect(stolen.status).toBe(400);
    expect(stolen.body.error.details[0].path).toBe("fileId");
    expect((await addImage(owner.headers, newId(), image.id)).status).toBe(404);

    // A category picture uses the same purpose and the same ownership rule.
    const categoryId = newId();
    const taken = await request(app)
      .post("/api/v1/categories")
      .set(owner.headers)
      .send({ id: categoryId, name: "Pictured", imageFileId: image.id });
    expect(taken.status).toBe(400);
    const picture = await upload(owner.headers);
    const category = await request(app)
      .post("/api/v1/categories")
      .set(owner.headers)
      .send({ id: categoryId, name: "Pictured", imageFileId: picture.id });
    expect(category.status).toBe(201);
    expect(category.body.data.image).toEqual({ id: picture.id, url: picture.url });
    const asProductImage = await addImage(owner.headers, product.id, picture.id);
    expect(asProductImage.status).toBe(400);
    const cleared = await request(app)
      .patch(`/api/v1/categories/${categoryId}`)
      .set(owner.headers)
      .send({ imageFileId: null });
    expect(cleared.body.data.image).toBeNull();
    // Once the category lets go of it, the file can be used again.
    const existing = await buildCategory(db);
    const moved = await request(app)
      .patch(`/api/v1/categories/${existing.id}`)
      .set(owner.headers)
      .send({ imageFileId: picture.id });
    expect(moved.body.data.image).toEqual({ id: picture.id, url: picture.url });
  });

  it(`stops at ${MAX_PRODUCT_IMAGES} images per product`, async () => {
    const owner = await actor({ roles: ["owner"] });
    const { product } = await buildProduct(db);
    for (let count = 0; count < MAX_PRODUCT_IMAGES; count += 1) {
      const image = await upload(owner.headers);
      expect((await addImage(owner.headers, product.id, image.id)).status).toBe(201);
    }
    const extra = await upload(owner.headers);
    const refused = await addImage(owner.headers, product.id, extra.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "MAX_IMAGES",
      max: MAX_PRODUCT_IMAGES,
    });
  }, 60_000);

  it("is closed to people without product.update, and only images are accepted", async () => {
    const owner = await actor({ roles: ["owner"] });
    const cashier = await actor({ roles: ["cashier"] });
    const { product } = await buildProduct(db);
    const image = await upload(owner.headers);

    const add = await addImage(cashier.headers, product.id, image.id);
    expect(add.status).toBe(403);
    expect(add.body.error.details.missing).toEqual(["product.update"]);
    const order = await request(app)
      .put(`/api/v1/products/${product.id}/images/order`)
      .set(cashier.headers)
      .send({ imageIds: [newId()] });
    expect(order.status).toBe(403);
    const remove = await request(app)
      .delete(`/api/v1/products/${product.id}/images/${newId()}`)
      .set(cashier.headers);
    expect(remove.status).toBe(403);

    // A cashier cannot upload catalog images either.
    const upload403 = await request(app)
      .post("/api/v1/files")
      .set(cashier.headers)
      .field("purpose", "catalog_image")
      .attach("file", await photo(40, 40), { filename: "p.jpg", contentType: "image/jpeg" });
    expect(upload403.status).toBe(403);
    const pdf = await request(app)
      .post("/api/v1/files")
      .set(owner.headers)
      .field("purpose", "catalog_image")
      .attach("file", Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1"), {
        filename: "photo.pdf",
        contentType: "application/pdf",
      });
    expect(pdf.status).toBe(422);
    expect(pdf.body.error.details.rule).toBe("FILE_REJECTED");
  });
});
