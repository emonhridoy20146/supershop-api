import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, notifications, products } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, token, headers: cookieHeaders(token) };
}

function post(headers: Record<string, string>, path: string, body: Record<string, unknown> = {}) {
  return request(app).post(`/api/v1/vat-rate-changes${path}`).set(headers).send(body);
}

async function vatOf(productId: string) {
  const [row] = await db
    .select({ vatRateBp: products.vatRateBp, vatExempt: products.vatExempt })
    .from(products)
    .where(eq(products.id, productId));
  return row;
}

describe("VAT-rate changes with joint approval (AUTH-16, D-189)", () => {
  it("applies only after a VAT officer and a finance head, two other people, approve", async () => {
    const maker = await actor({ roles: ["manager"] });
    const vatOfficer = await actor({ roles: ["vat_officer"] });
    const financeHead = await actor({ roles: ["accountant"] });
    const owner = await actor({ roles: ["owner"] });
    const cashier = await actor({ roles: ["cashier"] });
    const { product } = await buildProduct(db);
    const before = await vatOf(product.id);
    expect(before).toEqual({ vatRateBp: 1500, vatExempt: false });

    const id = newId();
    const body = {
      id,
      productId: product.id,
      vatRateBp: 500,
      vatExempt: false,
      reason: "SRO reduced rate",
    };
    const requested = await post(maker.headers, "", body);
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    expect(requested.body.data).toMatchObject({
      status: "pending",
      oldVatRateBp: 1500,
      newVatRateBp: 500,
      createdBy: { id: maker.user.id },
      vatApprovedBy: null,
      financeApprovedBy: null,
    });
    // The same request again is harmless; a second open request for the product is not.
    expect((await post(maker.headers, "", body)).status).toBe(200);
    const second = await post(maker.headers, "", { ...body, id: newId(), vatRateBp: 0 });
    expect(second.status).toBe(409);
    // Unchanged rate.
    const { product: other } = await buildProduct(db);
    const same = await post(maker.headers, "", {
      ...body,
      id: newId(),
      productId: other.id,
      vatRateBp: 1500,
    });
    expect(same.status).toBe(400);

    const waiting = await db
      .select()
      .from(notifications)
      .where(eq(notifications.type, "vat_rate.change_requested"));
    expect(waiting.map((row) => row.roleKey).sort()).toEqual(["accountant", "vat_officer"]);

    // Approvals: the right permission for the slot, never the maker, never one person twice.
    expect((await post(cashier.headers, `/${id}/approve`, { as: "vat" })).status).toBe(403);
    expect((await post(financeHead.headers, `/${id}/approve`, { as: "vat" })).status).toBe(403);
    const own = await post(maker.headers, `/${id}/approve`, { as: "vat" });
    expect(own.status).toBe(403);
    const first = await post(owner.headers, `/${id}/approve`, { as: "vat" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      status: "pending",
      vatApprovedBy: { id: owner.user.id },
    });
    expect(await vatOf(product.id)).toEqual(before);
    const twice = await post(owner.headers, `/${id}/approve`, { as: "finance" });
    expect(twice.status).toBe(422);
    expect(twice.body.error.details.rule).toBe("JOINT_APPROVAL");
    const slotTaken = await post(vatOfficer.headers, `/${id}/approve`, { as: "vat" });
    expect(slotTaken.status).toBe(409);

    const done = await post(financeHead.headers, `/${id}/approve`, { as: "finance" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({
      status: "applied",
      vatApprovedBy: { id: owner.user.id },
      financeApprovedBy: { id: financeHead.user.id },
    });
    expect(done.body.data.appliedAt).not.toBeNull();
    expect(await vatOf(product.id)).toEqual({ vatRateBp: 500, vatExempt: false });
    expect((await post(vatOfficer.headers, `/${id}/approve`, { as: "vat" })).status).toBe(409);

    const changed = await db.select().from(auditLog).where(eq(auditLog.entityId, product.id));
    expect(changed.find((row) => row.action === "product.vat_changed")).toMatchObject({
      before: { vatRateBp: 1500, vatExempt: false },
      after: { vatRateBp: 500, vatExempt: false, vatRateChangeId: id },
      reason: "SRO reduced rate",
    });

    const listed = await request(app)
      .get("/api/v1/vat-rate-changes")
      .query({ productId: product.id })
      .set(vatOfficer.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
  });

  it("refuses direct edits and lets an approver reject or the maker withdraw a request", async () => {
    const maker = await actor({ roles: ["manager"] });
    const vatOfficer = await actor({ roles: ["vat_officer"] });
    const { product } = await buildProduct(db);

    const direct = await request(app)
      .patch(`/api/v1/products/${product.id}`)
      .set(maker.headers)
      .send({ vatExempt: true });
    expect(direct.status).toBe(422);
    expect(direct.body.error.details.rule).toBe("VAT_RATE_APPROVAL");

    const rejectedId = newId();
    await post(maker.headers, "", {
      id: rejectedId,
      productId: product.id,
      vatRateBp: 0,
      vatExempt: true,
      reason: "Exempt supply",
    }).expect(201);
    expect((await post(maker.headers, `/${rejectedId}/reject`, { reason: "No" })).status).toBe(403);
    expect((await post(vatOfficer.headers, `/${rejectedId}/reject`, {})).status).toBe(400);
    const rejected = await post(vatOfficer.headers, `/${rejectedId}/reject`, {
      reason: "Not on the exempt schedule",
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      rejectedBy: { id: vatOfficer.user.id },
      rejectReason: "Not on the exempt schedule",
    });

    const withdrawnId = newId();
    await post(maker.headers, "", {
      id: withdrawnId,
      productId: product.id,
      vatRateBp: 750,
      vatExempt: false,
      reason: "Typo",
    }).expect(201);
    const withdrawn = await post(maker.headers, `/${withdrawnId}/cancel`);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data).toMatchObject({
      status: "cancelled",
      cancelledBy: { id: maker.user.id },
    });
    expect((await post(vatOfficer.headers, `/${withdrawnId}/approve`, { as: "vat" })).status).toBe(
      409,
    );
    expect(await vatOf(product.id)).toEqual({ vatRateBp: 1500, vatExempt: false });

    // Even someone who holds both approvals never approves their own request.
    const owner = await actor({ roles: ["owner"] });
    const ownId = newId();
    await post(owner.headers, "", {
      id: ownId,
      productId: product.id,
      vatRateBp: 1000,
      vatExempt: false,
      reason: "Own request",
    }).expect(201);
    const own = await post(owner.headers, `/${ownId}/approve`, { as: "vat" });
    expect(own.status).toBe(422);
    expect(own.body.error.details.rule).toBe("MAKER_CHECKER");
  });
});
