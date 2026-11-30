import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { branchScene, openStock } from "./doc-test-helpers";
import { insertTestVariant } from "./test-helpers";

const app = createApp();

describe("Mushak-6.5 transfer challan (VAT-10)", () => {
  it("numbers a challan at dispatch and prints it with quantities and values", async () => {
    const a = await branchScene();
    const b = await branchScene();
    const { variantId } = await insertTestVariant(db);
    await openStock(app, a.owner.headers, [{ variantId, qtyMilli: 10_000, unitCostPaisa: 1_250 }]);
    const created = await request(app)
      .post("/api/v1/transfers")
      .set(a.keeper.headers)
      .send({
        id: newId(),
        fromBranchId: a.branch.id,
        toBranchId: b.branch.id,
        lines: [{ variantId, qtyMilli: 4_000 }],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.data.id as string;
    expect(created.body.data.challanNo).toBeNull();
    const early = await request(app).get(`/api/v1/transfers/${id}/challan`).set(a.keeper.headers);
    expect(early.status).toBe(409);

    const dispatched = await request(app)
      .post(`/api/v1/transfers/${id}/dispatch`)
      .set(a.keeper.headers)
      .send({
        vehicleNo: "Dhaka Metro-Ta 11-2233",
        carrierName: "Rahim Transport",
        lines: [{ itemId: created.body.data.lines[0].id, qtyMilli: 4_000 }],
      });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    expect(dispatched.body.data.challanNo).toMatch(/^TC/);
    expect(dispatched.body.data).toMatchObject({
      vehicleNo: "Dhaka Metro-Ta 11-2233",
      carrierName: "Rahim Transport",
    });

    // The receiving branch can print it too (the goods arrive with it).
    const challan = await request(app).get(`/api/v1/transfers/${id}/challan`).set(b.keeper.headers);
    expect(challan.status, JSON.stringify(challan.body)).toBe(200);
    expect(challan.body.data).toMatchObject({
      transferId: id,
      challanNo: dispatched.body.data.challanNo,
      from: { code: a.branch.code },
      to: { code: b.branch.code },
      vehicleNo: "Dhaka Metro-Ta 11-2233",
      lines: [{ lineNo: 1, qtyMilli: 4_000, unitValuePaisa: 1_250, valuePaisa: 5_000 }],
      totalValuePaisa: 5_000,
      issuedBy: { id: a.keeper.id },
    });

    const pdf = await request(app)
      .get(`/api/v1/transfers/${id}/challan.pdf`)
      .set(a.keeper.headers)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");

    const outsider = await branchScene();
    const hidden = await request(app)
      .get(`/api/v1/transfers/${id}/challan`)
      .set(outsider.keeper.headers);
    expect(hidden.status).toBe(404);
  });
});
