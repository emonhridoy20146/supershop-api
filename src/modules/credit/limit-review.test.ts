import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { sealCustomer } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/credit-accounts";
const today = businessDateOf(new Date());

async function account(
  owner: { headers: Record<string, string> },
  branchId: string,
  name: string,
  limitPaisa: number,
) {
  const customerId = newId();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name,
      phone: uniquePhone(),
      homeBranchId: branchId,
    }),
  );
  const opened = await request(app)
    .post(URL)
    .set(owner.headers)
    .send({ customerId, limitPaisa, reason: "Regular customer" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return customerId;
}

describe("credit limit review (CRD-21, D-198)", () => {
  it("suggests lowering an overdue account and keeps one with too little history", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const late = await account(owner, branch.id, "Late Payer Store", 500_000);
    const fresh = await account(owner, branch.id, "New Store", 500_000);
    const opening = await request(app)
      .post(`${URL}/${late}/opening-balances`)
      .set(manager.headers)
      .send({
        id: newId(),
        amountPaisa: 35_000,
        dueDate: addBusinessDays(today, -40),
        reference: "Khata p. 1",
        reason: "From the paper book",
      });
    expect(opening.status, JSON.stringify(opening.body)).toBe(201);

    const one = await request(app).get(`${URL}/${late}/limit-review`).set(manager.headers);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.data).toMatchObject({
      action: "lower",
      suggestedLimitPaisa: 50_000,
      reasons: ["overdue_now"],
      limitPaisa: 500_000,
      facts: { balancePaisa: 35_000, overdueDays: 40 },
    });
    const keep = await request(app).get(`${URL}/${fresh}/limit-review`).set(manager.headers);
    expect(keep.body.data).toMatchObject({ action: "keep", reasons: ["too_little_history"] });

    const list = await request(app)
      .get("/api/v1/credit-reports/limit-review")
      .query({ branchId: branch.id })
      .set(manager.headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((row: { customer: { id: string } }) => row.customer.id)).toEqual([
      late,
    ]);
    const keeps = await request(app)
      .get("/api/v1/credit-reports/limit-review")
      .query({ branchId: branch.id, action: "keep" })
      .set(manager.headers);
    expect(keeps.body.meta.total).toBe(1);

    // Another branch's manager does not see these accounts.
    const other = await buildBranch(db);
    const outsider = await actor({ roles: ["manager"], branchIds: [other.id] }, other.id);
    const hidden = await request(app).get(`${URL}/${late}/limit-review`).set(outsider.headers);
    expect(hidden.status).toBe(404);
  });
});
