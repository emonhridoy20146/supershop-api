import request from "supertest";
import { describe, expect, it } from "vitest";
import { newId } from "../../lib/ids";
import { app, scene, supplierBalance, type Headers } from "../purchasing/test-support";
import { setOwnerMayApproveOwn } from "../../test/owner-self-approval";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

describe("supplier payment batches (PAY-08, PAY-09)", () => {
  it("chooses rails, exports the bank file, and applies the bank's return file", async () => {
    const { owner, approver, branch } = await scene();
    const headers = { ...owner.headers, "x-branch-id": branch.id };
    const limits = await request(app).get("/api/v1/payment-batches/rail-limits").set(headers);
    expect(limits.body.data).toEqual({
      rtgsMinPaisa: 10_000_000,
      npsbMaxPaisa: 50_000_000,
      beftnMaxPaisa: 5_000_000_000,
    });
    const approverHeaders = { ...approver.headers, "x-branch-id": branch.id };
    const bankId = newId();
    await post(headers, "/cash-accounts", {
      id: bankId,
      type: "bank",
      name: "Operating account",
      branchId: branch.id,
      bankName: "Dutch-Bangla Bank",
      accountNo: "1101234567890",
      openingBalancePaisa: 100_000_000,
    }).expect(201);
    const supplier = async (name: string, withBank: boolean) => {
      const id = newId();
      const created = await post(headers, "/suppliers", {
        id,
        name,
        openingBalancePaisa: 50_000_000,
        accounts: withBank
          ? [
              {
                type: "bank",
                bankName: "Sonali Bank",
                branchName: "Motijheel",
                accountName: name,
                accountNo: `0200${id.replace(/\D/g, "").slice(-9)}`,
                routingNo: "200270431",
                isDefault: true,
              },
            ]
          : [],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return id;
    };
    const rice = await supplier("Rice mill", true);
    const oil = await supplier("Oil refinery", true);
    const noBank = await supplier("Cash only", false);

    const refused = await post(headers, "/payment-batches", {
      id: newId(),
      cashAccountId: bankId,
      lines: [{ supplierId: noBank, amountPaisa: 100_000 }],
    });
    expect(refused.body.error.details).toMatchObject({
      rule: "PAYEE_ACCOUNT_MISSING",
      supplierIds: [noBank],
    });

    // ৳20,000 normal → BEFTN; ৳3,000 urgent → NPSB; ৳1,50,000 urgent → RTGS.
    const batchId = newId();
    const created = await post(headers, "/payment-batches", {
      id: batchId,
      cashAccountId: bankId,
      lines: [
        { supplierId: rice, amountPaisa: 2_000_000 },
        { supplierId: rice, amountPaisa: 300_000, urgency: "urgent" },
        { supplierId: oil, amountPaisa: 15_000_000, urgency: "urgent" },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const batch = created.body.data;
    expect(batch.lines.map((line: { rail: string }) => line.rail)).toEqual([
      "beftn",
      "npsb",
      "rtgs",
    ]);
    expect(batch).toMatchObject({ status: "draft", totalPaisa: 17_300_000 });
    expect(batch.byRail.rtgs).toEqual({ count: 1, amountPaisa: 15_000_000 });

    // Approval is someone else's; nothing is paid before the export.
    // D-272: with the owner's exemption switched off, the owner is a maker like anyone else.
    await setOwnerMayApproveOwn(owner.headers, false);
    expect(
      (await post(headers, `/payment-batches/${batchId}/approve`)).body.error.details.rule,
    ).toBe("SELF_APPROVAL");
    expect((await get(approverHeaders, `/payment-batches/${batchId}/file`)).status).toBe(422);
    await post(approverHeaders, `/payment-batches/${batchId}/approve`).expect(200);
    expect(await supplierBalance(rice)).toBe(50_000_000);

    const file = await get(approverHeaders, `/payment-batches/${batchId}/file?format=generic`);
    expect(file.status).toBe(200);
    expect(file.text.split("\r\n")[0]).toBe(
      "Reference,Payment Type,Beneficiary Name,Beneficiary Account,Beneficiary Bank,Routing Number,Amount,Value Date,Remarks",
    );
    expect(file.text).toContain(`${batch.lines[2].reference},RTGS,Oil refinery`);
    expect(file.text).toContain("150000.00");
    expect(await supplierBalance(rice)).toBe(50_000_000 - 2_300_000);
    expect(await supplierBalance(oil)).toBe(50_000_000 - 15_000_000);
    // Another layout of the same batch pays nobody again.
    const dbbl = await get(approverHeaders, `/payment-batches/${batchId}/file?format=dbbl`);
    expect(dbbl.text.split("\r\n")[0]).toContain("Debit A/C");
    expect(dbbl.text).toContain("1101234567890");
    expect(await supplierBalance(rice)).toBe(50_000_000 - 2_300_000);

    // The bank's return file: one paid, one returned (account closed), one unknown reference.
    const csv = [
      "Customer Reference,Status,Return Reason",
      `${batch.lines[0].reference},Success,`,
      `${batch.lines[1].reference},Rejected,Account closed`,
      "PB-NOT-OURS-1,Success,",
    ].join("\n");
    const returned = await request(app)
      .post(`/api/v1/payment-batches/${batchId}/returns/file`)
      .set(headers)
      .attach("file", Buffer.from(csv), { filename: "return.csv", contentType: "text/csv" });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.meta.unknownReferences).toEqual(["PB-NOT-OURS-1"]);
    expect(returned.body.data.lines.map((line: { status: string }) => line.status)).toEqual([
      "paid",
      "returned",
      "sent",
    ]);
    expect(returned.body.data.lines[1].returnReason).toBe("Account closed");
    expect(returned.body.data.status).toBe("exported");
    // The returned transfer is owed again.
    expect(await supplierBalance(rice)).toBe(50_000_000 - 2_000_000);

    const settled = await post(headers, `/payment-batches/${batchId}/returns`, {
      lines: [{ reference: batch.lines[2].reference, status: "paid" }],
    });
    expect(settled.body.data.status).toBe("settled");
    const listed = await get(headers, "/payment-batches?status=settled");
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([batchId]);
  });
});
