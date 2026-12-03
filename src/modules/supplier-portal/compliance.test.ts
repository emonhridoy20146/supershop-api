import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { suppliers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier, systemRole, uniqueBranchCode } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, type Headers } from "../purchasing/test-support";
import { supplierUser } from "./test-helpers";

beforeAll(async () => {
  await systemRole(db, "supplier");
});
beforeEach(() => resetRateLimits());

const portalGet = (headers: Headers, path: string) =>
  request(app).get(`/api/v1/supplier-portal${path}`).set(headers);
const portalPost = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1/supplier-portal${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);

function thisMonth() {
  const today = businessDateOf(new Date());
  const [year, month] = today.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = today.slice(0, 8);
  return { from: `${prefix}01`, to: `${prefix}${String(last).padStart(2, "0")}`, today };
}

async function world() {
  const base = await scene();
  const item = await insertTestVariant(db, { pricePaisa: 20_000 });
  const id = newId();
  await api
    .createReceipt(base.owner.headers, {
      id,
      supplierId: base.supplier.id,
      lines: [{ variantId: item.variantId, qtyMilli: 100_000, costPaisa: 10_000 }],
    })
    .expect(201);
  await api.postReceipt(base.owner.headers, id, true).expect(200);
  const portal = await supplierUser(base.owner.headers, base.supplier.id);
  return { ...base, portal, receiptId: id };
}

describe("supplier deductions and claims (SUP-09)", () => {
  it("shows fees, claims and allowances deducted, what is accrued, and takes claim answers", async () => {
    const { owner, supplier, portal } = await world();
    const month = thisMonth();
    const termId = newId();
    await post(owner.headers, "/supplier-terms", {
      id: termId,
      supplierId: supplier.id,
      type: "listing_fee",
      name: "Shelf listing, new range",
      config: { amountPaisa: 500_000, period: "once" },
      validFrom: month.from,
    }).expect(201);
    const run = await post(owner.headers, "/rebates/accrue", {
      periodFrom: month.from,
      periodTo: month.to,
      supplierId: supplier.id,
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const accrual = run.body.data.accrued[0];
    await post(owner.headers, `/rebates/${accrual.id}/settle`, {
      id: newId(),
      amountPaisa: 200_000,
    }).expect(200);

    // A damage claim the supplier accepts for less in the portal; staff settle it.
    const claimId = newId();
    await post(owner.headers, "/supplier-claims", {
      id: claimId,
      supplierId: supplier.id,
      type: "damage",
      amountPaisa: 50_000,
      description: "Five cartons crushed",
    }).expect(201);
    const open = await portalGet(portal, "/claims");
    expect(open.body.data).toEqual([
      expect.objectContaining({ id: claimId, status: "raised", category: "return_claim" }),
    ]);
    const tooMuch = await portalPost(portal, `/claims/${claimId}/accept`, {
      acceptedPaisa: 60_000,
    });
    expect(tooMuch.status).toBe(400);
    const accepted = await portalPost(portal, `/claims/${claimId}/accept`, {
      acceptedPaisa: 40_000,
      note: "One carton was crushed in your store",
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.data).toMatchObject({ status: "accepted", acceptedPaisa: 40_000 });
    await post(owner.headers, `/supplier-claims/${claimId}/settle`, {
      debitNoteId: newId(),
    }).expect(200);
    // A second claim the supplier rejects.
    const rejectedId = newId();
    await post(owner.headers, "/supplier-claims", {
      id: rejectedId,
      supplierId: supplier.id,
      type: "short_supply",
      amountPaisa: 10_000,
      description: "One case short",
    }).expect(201);
    const rejected = await portalPost(portal, `/claims/${rejectedId}/reject`, {
      reason: "Signed for in full by your store",
    });
    expect(rejected.body.data.status).toBe("rejected");
    // An allowance agreed outside a claim.
    await post(owner.headers, "/debit-notes", {
      id: newId(),
      supplierId: supplier.id,
      amountPaisa: 10_000,
      reason: "Late delivery allowance",
    }).expect(201);

    const view = await portalGet(portal, `/deductions?from=${month.from}&to=${month.today}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body.data.totals).toMatchObject({
      listing_fee: 200_000,
      return_claim: 40_000,
      other: 10_000,
      goods_returned: 0,
    });
    expect(view.body.data.totalPaisa).toBe(250_000);
    expect(view.body.data.pendingAccruals).toEqual([
      expect.objectContaining({ id: accrual.id, category: "listing_fee", openPaisa: 300_000 }),
    ]);
    expect(view.body.data.openClaims).toEqual([]);
    expect(view.body.data.lines.map((line: { description: string }) => line.description)).toContain(
      "Late delivery allowance",
    );

    // Another supplier cannot answer this supplier's claims.
    const other = await buildSupplier(db);
    const outsider = await supplierUser(owner.headers, other.id);
    const raised = newId();
    await post(owner.headers, "/supplier-claims", {
      id: raised,
      supplierId: supplier.id,
      type: "expiry",
      amountPaisa: 5_000,
      description: "Expired on arrival",
    }).expect(201);
    expect((await portalPost(outsider, `/claims/${raised}/reject`, { reason: "No" })).status).toBe(
      404,
    );
    expect((await portalGet(outsider, "/claims")).body.data).toEqual([]);
  });
});

describe("withholding certificates in the portal (SUP-10)", () => {
  it("lists the supplier's own certificates and gives the PDF", async () => {
    const { owner, supplier, portal } = await world();
    await db.update(suppliers).set({ bin: "0001234567890" }).where(eq(suppliers.id, supplier.id));
    const branchId = newId();
    await post(owner.headers, "/branches", {
      id: branchId,
      code: uniqueBranchCode(),
      name: "Certificate branch",
    }).expect(201);
    const headers = { ...owner.headers, "x-branch-id": branchId };
    const bankId = newId();
    await post(headers, "/cash-accounts", {
      id: bankId,
      type: "bank",
      name: "Payments",
      branchId,
      bankName: "Sonali Bank",
      accountNo: "0123456789",
      openingBalancePaisa: 5_000_000,
    }).expect(201);
    await request(app)
      .put("/api/v1/settings/purchasing.withholdingEnabled")
      .set(headers)
      .send({ value: true })
      .expect(200);
    const ruleId = newId();
    await post(headers, "/withholding-rules", {
      id: ruleId,
      type: "vds",
      name: "Supply VDS",
      rateBp: 500,
      appliesTo: { scope: "suppliers", supplierIds: [supplier.id], service: "Supply" },
      validFrom: "2026-07-01",
    }).expect(201);
    const paid = await post(headers, "/supplier-payments", {
      id: newId(),
      supplierId: supplier.id,
      method: "bank",
      cashAccountId: bankId,
      amountPaisa: 200_000,
      reference: `TRX-${newId().slice(-6)}`,
      withholdingRuleIds: [ruleId],
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);

    const listed = await portalGet(portal, "/certificates?type=vds");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({
        type: "vds",
        rateBp: 500,
        amountPaisa: 10_000,
        basePaisa: 200_000,
      }),
    ]);
    const certificate = listed.body.data[0];
    expect(certificate.certificateNo).toMatch(/^VDS/);
    const pdf = await portalGet(portal, `/certificates/${certificate.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    const outsider = await supplierUser(owner.headers, (await buildSupplier(db)).id);
    expect((await portalGet(outsider, `/certificates/${certificate.id}/pdf`)).status).toBe(404);
    expect((await portalGet(outsider, "/certificates")).body.data).toEqual([]);
  });
});

describe("supplier compliance profile (SUP-14)", () => {
  it("lets the supplier ask for updates that purchasing verifies", async () => {
    const { owner, supplier, portal } = await world();
    const today = businessDateOf(new Date());
    const profile = await portalGet(portal, "/compliance");
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    expect(profile.body.data.items.find((item: { item: string }) => item.item === "bsti")).toEqual({
      item: "bsti",
      number: null,
      expiresOn: null,
      state: "missing",
    });

    const badDocs = await portalPost(portal, "/compliance/requests", {
      id: newId(),
      changes: { bstiLicenceNo: "BSTI-1" },
      documentIds: [newId()],
    });
    expect(badDocs.body.error.details[0].path).toBe("documentIds");

    const requestId = newId();
    const asked = await portalPost(portal, "/compliance/requests", {
      id: requestId,
      changes: {
        bstiLicenceNo: "BSTI-77-2026",
        bstiExpiresOn: addBusinessDays(today, 10),
        psrValidUntil: "2027-06-30",
      },
      note: "Licence renewed",
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.data).toMatchObject({
      status: "submitted",
      current: { bstiLicenceNo: null, bstiExpiresOn: null, psrValidUntil: null },
    });
    const second = await portalPost(portal, "/compliance/requests", {
      id: newId(),
      changes: { tin: "123456789012" },
    });
    expect(second.body.error.details.rule).toBe("COMPLIANCE_REQUEST_STATE");
    expect((await portalGet(portal, "/compliance")).body.data.pendingRequestId).toBe(requestId);

    // Purchasing approves: the supplier's details change.
    const waiting = await get(
      owner.headers,
      `/supplier-compliance-requests?status=submitted&supplierId=${supplier.id}`,
    );
    expect(waiting.body.data.map((row: { id: string }) => row.id)).toEqual([requestId]);
    const approved = await post(
      owner.headers,
      `/supplier-compliance-requests/${requestId}/decide`,
      {
        decision: "approve",
      },
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data.status).toBe("approved");
    const [row] = await db.select().from(suppliers).where(eq(suppliers.id, supplier.id));
    expect(row).toMatchObject({ bstiLicenceNo: "BSTI-77-2026", psrValidUntil: "2027-06-30" });
    const staffView = await get(owner.headers, `/suppliers/${supplier.id}/compliance`);
    expect(staffView.status, JSON.stringify(staffView.body)).toBe(200);
    expect(
      staffView.body.data.items.find((item: { item: string }) => item.item === "bsti").state,
    ).toBe("expiring");

    // A rejection needs a reason; a waiting request can be withdrawn instead.
    const next = newId();
    await portalPost(portal, "/compliance/requests", {
      id: next,
      changes: { bin: "0009998887776" },
    }).expect(201);
    expect(
      (
        await post(owner.headers, `/supplier-compliance-requests/${next}/decide`, {
          decision: "reject",
        })
      ).status,
    ).toBe(400);
    const rejected = await post(owner.headers, `/supplier-compliance-requests/${next}/decide`, {
      decision: "reject",
      note: "The BIN certificate shows another number",
    });
    expect(rejected.body.data.status).toBe("rejected");
    const last = newId();
    await portalPost(portal, "/compliance/requests", {
      id: last,
      changes: { tin: "123456789012" },
    }).expect(201);
    const withdrawn = await portalPost(portal, `/compliance/requests/${last}/withdraw`);
    expect(withdrawn.body.data.status).toBe("withdrawn");
    expect(
      (await portalGet(portal, "/compliance/requests")).body.data.map(
        (r: { status: string }) => r.status,
      ),
    ).toEqual(["withdrawn", "rejected", "approved"]);
  });
});
