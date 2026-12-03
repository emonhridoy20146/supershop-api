import { businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const patch = (headers: Headers, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

describe("legal entities (ORG-13)", () => {
  it("keeps companies with their own BIN; branches, documents and accounts follow them", async () => {
    const { owner, branch } = await scene();
    const listed = await get(owner.headers, "/legal-entities");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const main = listed.body.data.find((row: { isDefault: boolean }) => row.isDefault);
    // The main entity carries the business profile's identity.
    expect(main).toMatchObject({ code: "MAIN", bin: "123456789", isActive: true });

    const foodsId = newId();
    const foods = await post(owner.headers, "/legal-entities", {
      id: foodsId,
      code: "fd",
      name: "SuperShop Foods",
      legalName: "SuperShop Foods Limited",
      bin: "000987654",
      vatRegistered: true,
    });
    expect(foods.status, JSON.stringify(foods.body)).toBe(201);
    expect(foods.body.data).toMatchObject({ code: "FD", isDefault: false, branchCount: 0 });
    // Codes, names and BINs are each the entity's own.
    const again = (body: object) =>
      post(owner.headers, "/legal-entities", { id: newId(), name: "Other", code: "OT", ...body });
    expect((await again({ code: "FD" })).body.error.details[0].path).toBe("code");
    expect((await again({ bin: "123456789" })).body.error.details[0].path).toBe("bin");
    expect((await again({ vatRegistered: true })).body.error.details[0].path).toBe("bin");
    const clerk = await staff(branch.id, ["business.view", "business.update"]);
    expect((await again({ code: "CL" }).set(clerk.headers)).status).toBe(403);
    // The main entity's identity is edited on the business profile; its label here.
    const mainBin = await patch(owner.headers, `/legal-entities/${main.id}`, { bin: "111222333" });
    expect(mainBin.status).toBe(400);
    expect(
      (await patch(owner.headers, `/legal-entities/${main.id}`, { name: "SuperShop Retail" })).body
        .data.name,
    ).toBe("SuperShop Retail");

    // A branch of the new entity, with its own bank account.
    const foodsBranch = newId();
    const created = await post(owner.headers, "/branches", {
      id: foodsBranch,
      code: uniqueBranchCode(),
      name: "Foods outlet",
      legalEntityId: foodsId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.legalEntity).toMatchObject({ id: foodsId, code: "FD" });
    const retailBranch = newId();
    await post(owner.headers, "/branches", {
      id: retailBranch,
      code: uniqueBranchCode(),
      name: "Retail outlet",
    }).expect(201);
    const byEntity = await get(owner.headers, `/branches?legalEntityId=${foodsId}`);
    expect(byEntity.body.data.map((row: { id: string }) => row.id)).toEqual([foodsBranch]);

    // Goods moving between companies are sold, not transferred (D-159, Q-ORG13; the whole flow
    // is in inventory/intercompany.test.ts).
    const goods = await insertTestVariant(db, { name: "Entity goods" });
    const transfer = await post({ ...owner.headers, "x-branch-id": retailBranch }, "/transfers", {
      id: newId(),
      fromBranchId: retailBranch,
      toBranchId: foodsBranch,
      lines: [{ variantId: goods.variantId, qtyMilli: 1000 }],
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    expect(transfer.body.data.intercompany).toMatchObject({
      seller: { id: main.id },
      buyer: { id: foodsId, bin: "000987654" },
    });

    // A company-level account is the main entity's: a Foods branch pays from its own.
    const headOffice = newId();
    await post(owner.headers, "/cash-accounts", {
      id: headOffice,
      type: "bank",
      name: "Head office current",
      branchId: null,
      bankName: "Sonali Bank",
      accountNo: "1234567890",
      openingBalancePaisa: 1_000_000,
    }).expect(201);
    const foodsHeaders = { ...owner.headers, "x-branch-id": foodsBranch };
    const accounts = await request(app)
      .get("/api/v1/cash-accounts")
      .query({ branchId: foodsBranch })
      .set(foodsHeaders);
    const foodsSafe = (
      accounts.body.data as { id: string; type: string; branch: { id: string } | null }[]
    ).find((row) => row.type === "safe" && row.branch?.id === foodsBranch);
    const moved = await post(foodsHeaders, "/cash-transfers", {
      id: newId(),
      fromAccountId: headOffice,
      toAccountId: foodsSafe?.id,
      amountPaisa: 10_000,
    });
    expect(moved.body.error.details.rule).toBe("LEGAL_ENTITY_MISMATCH");
    const retailAccounts = await request(app)
      .get("/api/v1/cash-accounts")
      .query({ branchId: retailBranch })
      .set({ ...owner.headers, "x-branch-id": retailBranch });
    const retailSafe = (
      retailAccounts.body.data as { id: string; type: string; branch: { id: string } | null }[]
    ).find((row) => row.type === "safe" && row.branch?.id === retailBranch);
    await post({ ...owner.headers, "x-branch-id": retailBranch }, "/cash-transfers", {
      id: newId(),
      fromAccountId: headOffice,
      toAccountId: retailSafe?.id,
      amountPaisa: 10_000,
    }).expect(201);

    // Each entity files its own VAT return under its own BIN.
    const month = businessDateOf(new Date()).slice(0, 7);
    const foodsReturn = await get(
      owner.headers,
      `/vat/return-9-1?month=${month}&legalEntityId=${foodsId}`,
    );
    expect(foodsReturn.status, JSON.stringify(foodsReturn.body)).toBe(200);
    expect(foodsReturn.body.data).toMatchObject({
      business: { name: "SuperShop Foods Limited", bin: "000987654", vatRegistered: true },
      legalEntity: { id: foodsId, code: "FD" },
    });
    const mainReturn = await get(owner.headers, `/vat/return-9-1?month=${month}`);
    expect(mainReturn.body.data).toMatchObject({
      business: { bin: "123456789" },
      legalEntity: { id: main.id },
    });

    // A branch with postings stays in its entity; an entity with active branches stays active.
    const moveRetail = await patch(owner.headers, `/branches/${retailBranch}`, {
      legalEntityId: foodsId,
    });
    expect(moveRetail.body.error.details[0].path).toBe("legalEntityId");
    const emptyBranch = newId();
    await post(owner.headers, "/branches", {
      id: emptyBranch,
      code: uniqueBranchCode(),
      name: "Not opened yet",
    }).expect(201);
    const moveEmpty = await patch(owner.headers, `/branches/${emptyBranch}`, {
      legalEntityId: foodsId,
    });
    expect(moveEmpty.status, JSON.stringify(moveEmpty.body)).toBe(200);
    expect(moveEmpty.body.data.legalEntity.id).toBe(foodsId);
    const off = await patch(owner.headers, `/legal-entities/${foodsId}`, { isActive: false });
    expect(off.body.error.details[0].path).toBe("isActive");
    expect((await get(owner.headers, `/legal-entities/${foodsId}`)).body.data.branchCount).toBe(2);
  });
});
