import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, files } from "../../db/schema";
import {
  buildBranch,
  buildBusiness,
  buildRole,
  buildSession,
  buildUser,
} from "../../test/builders";
import { actor as branchActor } from "../inventory/doc-test-helpers";
import { cookieHeaders } from "../../test/http";
import { detectType } from "./inspect";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

function photoWithExif(width = 2000, height = 1500): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 20, g: 120, b: 80 } } })
    .jpeg()
    .withExif({ IFD0: { ImageDescription: "secret shop location", Copyright: "camera owner" } })
    .toBuffer();
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");

function upload(
  headers: Record<string, string>,
  purpose: string,
  data: Buffer,
  filename: string,
  contentType: string,
) {
  return request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", purpose)
    .attach("file", data, { filename, contentType });
}

describe("detectType", () => {
  it("reads the signature, not the name", async () => {
    expect(detectType(await photoWithExif(4, 4))).toBe("jpeg");
    expect(
      detectType(
        await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
          .png()
          .toBuffer(),
      ),
    ).toBe("png");
    expect(
      detectType(
        await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
          .webp()
          .toBuffer(),
      ),
    ).toBe("webp");
    expect(detectType(PDF)).toBe("pdf");
    expect(detectType(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
  });
});

describe("POST /files", () => {
  it("re-encodes images to WebP, shrinks them and strips metadata", async () => {
    const owner = await actor({ roles: ["owner"] });
    const res = await upload(
      owner.headers,
      "business_logo",
      await photoWithExif(),
      "../../etc/logo.jpg",
      "image/jpeg",
    );
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      purpose: "business_logo",
      mime: "image/webp",
      width: 1024,
      height: 768,
      originalName: "logo.jpg",
    });
    expect(res.body.data.url).toMatch(/^\/api\/v1\/media\/[0-9a-f]{32}\.webp$/);

    const served = await request(app).get(res.body.data.url).buffer(true);
    expect(served.status).toBe(200);
    expect(served.headers["content-type"]).toBe("image/webp");
    expect(served.headers["cache-control"]).toContain("immutable");
    const metadata = await sharp(served.body as Buffer).metadata();
    expect(metadata.format).toBe("webp");
    expect(metadata.exif).toBeUndefined();

    const [row] = await db.select().from(files).where(eq(files.id, res.body.data.id));
    expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.entityId, res.body.data.id));
    expect(entry?.action).toBe("file.uploaded");
  });

  it("refuses files whose content is not an allowed type, whatever they claim", async () => {
    const owner = await actor({ roles: ["owner"] });
    const fake = await upload(
      owner.headers,
      "business_logo",
      Buffer.from("not really a png"),
      "logo.png",
      "image/png",
    );
    expect(fake.status).toBe(422);
    expect(fake.body.error.details.rule).toBe("FILE_REJECTED");
    const pdfAsLogo = await upload(
      owner.headers,
      "business_logo",
      PDF,
      "logo.pdf",
      "application/pdf",
    );
    expect(pdfAsLogo.body.error.details.rule).toBe("FILE_REJECTED");
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
    const damaged = await upload(
      owner.headers,
      "business_logo",
      broken,
      "broken.jpg",
      "image/jpeg",
    );
    expect(damaged.body.error.message).toContain("damaged");
  });

  it("enforces the size limit of the purpose", async () => {
    const owner = await actor({ roles: ["owner"] });
    const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024 + 10, 32)]);
    const res = await upload(owner.headers, "business_logo", big, "big.jpg", "image/jpeg");
    expect(res.status).toBe(422);
    expect(res.body.error.details.rule).toBe("FILE_REJECTED");
    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 10, 1);
    expect(
      (await upload(owner.headers, "document_attachment", tooBig, "x.pdf", "application/pdf"))
        .status,
    ).toBe(422);
  });

  it("validates the request and the uploader's permission", async () => {
    const owner = await actor({ roles: ["owner"] });
    const unknown = await upload(owner.headers, "avatar", PDF, "x.pdf", "application/pdf");
    expect(unknown.status).toBe(400);
    const noFile = await request(app)
      .post("/api/v1/files")
      .set(owner.headers)
      .field("purpose", "business_logo");
    expect(noFile.status).toBe(400);

    const manager = await actor({ roles: ["manager"] });
    const logo = await upload(
      manager.headers,
      "business_logo",
      await photoWithExif(10, 10),
      "logo.jpg",
      "image/jpeg",
    );
    expect(logo.status).toBe(403);
    const cashier = await actor({ roles: ["cashier"] });
    expect(
      (await upload(cashier.headers, "document_attachment", PDF, "x.pdf", "application/pdf"))
        .status,
    ).toBe(403);
  });
});

describe("private files", () => {
  it("serve only to permitted users, as a sandboxed download, never as public media", async () => {
    const uploaderRole = await buildRole(db, {
      permissions: ["grn.view", "grn.create", "supplier.view"],
    });
    const uploader = await actor({ roles: [uploaderRole] });
    const res = await upload(
      uploader.headers,
      "document_attachment",
      PDF,
      "Supplier bill 12.pdf",
      "application/pdf",
    );
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      mime: "application/pdf",
      url: `/api/v1/files/${res.body.data.id}/content`,
    });

    const mine = await request(app).get(res.body.data.url).set(uploader.headers);
    expect(mine.status).toBe(200);
    expect(mine.headers["content-disposition"]).toContain("attachment");
    expect(mine.headers["content-disposition"]).toContain("Supplier%20bill%2012.pdf");
    expect(mine.headers["content-security-policy"]).toContain("sandbox");
    expect(mine.headers["cache-control"]).toBe("private, no-store");

    const stranger = await actor({ roles: ["manager"] });
    expect((await request(app).get(res.body.data.url).set(stranger.headers)).status).toBe(404);
    expect(
      (await request(app).get(`/api/v1/files/${res.body.data.id}`).set(stranger.headers)).status,
    ).toBe(404);
    const owner = await actor({ roles: ["owner"] });
    expect((await request(app).get(res.body.data.url).set(owner.headers)).status).toBe(200);
    expect((await request(app).get(res.body.data.url)).status).toBe(401);

    const [row] = await db.select().from(files).where(eq(files.id, res.body.data.id));
    expect((await request(app).get(`/api/v1/media/${row?.storageKey}`)).status).toBe(404);
  });

  it("answers unknown or malformed media keys with 404", async () => {
    expect((await request(app).get("/api/v1/media/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    expect((await request(app).get(`/api/v1/media/${"a".repeat(32)}.webp`)).status).toBe(404);
  });
});

describe("business logo", () => {
  it("links an uploaded logo to the business and shows it in /auth/me", async () => {
    await buildBusiness(db);
    const owner = await actor({ roles: ["owner"] });
    const uploaded = await upload(
      owner.headers,
      "business_logo",
      await photoWithExif(300, 300),
      "logo.jpg",
      "image/jpeg",
    );
    const res = await request(app)
      .patch("/api/v1/business")
      .set(owner.headers)
      .send({ logoFileId: uploaded.body.data.id });
    expect(res.body.data.logo).toEqual({ id: uploaded.body.data.id, url: uploaded.body.data.url });
    const [row] = await db.select().from(files).where(eq(files.id, uploaded.body.data.id));
    expect(row).toMatchObject({ ownerType: "business" });
    const me = await request(app).get("/api/v1/auth/me").set(owner.headers);
    expect(me.body.data.business.logoUrl).toBe(uploaded.body.data.url);
  });
});

describe("customer display and payment QR pictures (CFD-02, CFD-04)", () => {
  it("sets a branch's display pictures and merchant QR codes and sends them to the counter", async () => {
    const branch = await buildBranch(db);
    const owner = await branchActor({ roles: ["owner"] }, branch.id);
    const cashier = await branchActor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const picture = await sharp({
      create: { width: 40, height: 30, channels: 3, background: "#123456" },
    })
      .png()
      .toBuffer();
    const logo = await upload(owner.headers, "display_image", picture, "logo.png", "image/png");
    expect(logo.status).toBe(201);
    const qr = await upload(owner.headers, "payment_qr", picture, "bkash.png", "image/png");
    expect(qr.status).toBe(201);
    // A cashier cannot upload display pictures.
    expect(
      (await upload(cashier.headers, "payment_qr", picture, "x.png", "image/png")).status,
    ).toBe(403);

    const put = (key: string, value: unknown) =>
      request(app)
        .put(`/api/v1/settings/${key}`)
        .set(owner.headers)
        .send({ value, branchId: branch.id });
    // A file of another kind (or none) is refused.
    const wrong = await put("payments.qrImages", [{ method: "bkash", fileId: logo.body.data.id }]);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details).toMatchObject([{ path: "value.0.fileId" }]);
    expect((await put("display.logoFileId", logo.body.data.id)).status).toBe(200);
    expect((await put("display.idleImageFileIds", [logo.body.data.id])).status).toBe(200);
    expect(
      (await put("payments.qrImages", [{ method: "bkash", fileId: qr.body.data.id }])).status,
    ).toBe(200);

    const catalog = (await request(app).get("/api/v1/pos/catalog").set(cashier.headers)).body.data;
    expect(catalog.display).toEqual({
      logo: { fileId: logo.body.data.id, url: logo.body.data.url },
      idleImages: [{ fileId: logo.body.data.id, url: logo.body.data.url }],
      idleImageSeconds: 8,
    });
    expect(catalog.payments.qrImages).toEqual([
      { method: "bkash", fileId: qr.body.data.id, url: qr.body.data.url },
    ]);
  });
});
