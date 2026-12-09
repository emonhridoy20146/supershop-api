import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  creditAccounts,
  customers,
  customerPoints,
  customerStoreCredit,
  pointsLedger,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, uniquePhone } from "../../test/builders";
import { branchScene, openStock } from "../inventory/doc-test-helpers";
import { insertTestVariant } from "../inventory/test-helpers";
import { app } from "../purchasing/test-support";
import { notify } from "./notify";
import * as pointsService from "../customers/points.service";
import * as storeCreditService from "../customers/store-credit.service";
import { businessDateOf } from "@supershop/shared";
import { openCustomer, phoneHash, sealCustomer } from "../customers/sealed";

describe("notification centre (NTF-03)", () => {
  it("shows a user their own and their role's notifications at their branches, read per user", async () => {
    const { branch, manager, keeper } = await branchScene();
    const other = await buildBranch(db);
    const key = newId();
    await notify(db, {
      audience: { roleKey: "manager" },
      branchId: branch.id,
      type: "test.here",
      title: "For managers here",
      key,
    });
    await notify(db, {
      audience: { roleKey: "manager" },
      branchId: other.id,
      type: "test.there",
      title: "For managers there",
    });
    await notify(db, {
      audience: { userId: keeper.id },
      branchId: null,
      type: "test.you",
      title: "Just for you",
    });
    // Written once per key.
    expect(
      await notify(db, {
        audience: { roleKey: "manager" },
        branchId: branch.id,
        type: "test.here",
        title: "Again",
        key,
      }),
    ).toBe(false);

    const mine = await request(app).get("/api/v1/notifications").set(manager.headers);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const titles = mine.body.data.map((row: { title: string }) => row.title);
    expect(titles).toContain("For managers here");
    expect(titles).not.toContain("For managers there");
    expect(titles).not.toContain("Just for you");
    const unreadBefore = mine.body.meta.unread as number;
    const target = mine.body.data.find(
      (row: { title: string }) => row.title === "For managers here",
    );
    const read = await request(app)
      .post("/api/v1/notifications/read")
      .set(manager.headers)
      .send({ ids: [target.id] });
    expect(read.body.data.marked).toBe(1);
    const count = await request(app).get("/api/v1/notifications/unread-count").set(manager.headers);
    expect(count.body.data.unread).toBe(unreadBefore - 1);
    const keeperView = await request(app)
      .get("/api/v1/notifications")
      .query({ unread: "true" })
      .set(keeper.headers);
    expect(keeperView.body.data.map((row: { title: string }) => row.title)).toContain(
      "Just for you",
    );
    await request(app).post("/api/v1/notifications/read").set(keeper.headers).send({});
    expect(
      (await request(app).get("/api/v1/notifications/unread-count").set(keeper.headers)).body.data
        .unread,
    ).toBe(0);
  });
});

describe("approval inbox (ADM-02)", () => {
  it("lists what the caller may approve at their branches, marking their own requests", async () => {
    const { branch, keeper, manager, owner } = await branchScene();
    const variant = await insertTestVariant(db, { pricePaisa: 200_000 });
    await openStock(app, owner.headers, [
      { variantId: variant.variantId, qtyMilli: 10_000, unitCostPaisa: 150_000 },
    ]);
    const id = newId();
    const created = await request(app)
      .post("/api/v1/adjustments")
      .set(keeper.headers)
      .send({ id, reason: "damage", lines: [{ variantId: variant.variantId, qtyMilli: -5000 }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const submitted = await request(app)
      .post(`/api/v1/adjustments/${id}/submit`)
      .set(keeper.headers)
      .send({});
    expect(submitted.body.data.status).toBe("pending");

    const inbox = await request(app)
      .get("/api/v1/approvals")
      .query({ branchId: branch.id })
      .set(manager.headers);
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
    const item = inbox.body.data.items.find((row: { id: string }) => row.id === id);
    expect(item).toMatchObject({
      kind: "adjustment",
      amountPaisa: 750_000,
      ownRequest: false,
      requestedBy: { id: keeper.id },
    });
    expect(inbox.body.data.counts.adjustment).toBeGreaterThanOrEqual(1);
    const keeperInbox = await request(app).get("/api/v1/approvals").set(keeper.headers);
    expect(keeperInbox.body.data.items.some((row: { id: string }) => row.id === id)).toBe(false);
  });
});

describe("duplicate customers (CUS-06)", () => {
  it("finds look-alikes and merges one into the other, moving points and store credit", async () => {
    const { owner, manager } = await branchScene();
    const make = async (name: string, phone: string | null, email: string | null) => {
      const id = newId();
      await db
        .insert(customers)
        .values(sealCustomer({ id, code: `C${id.slice(-7).toUpperCase()}`, name, phone, email }));
      return id;
    };
    const tag = newId().slice(-6);
    const email = `rahim.${tag}@example.com`;
    const target = await make(`Rahim Uddin ${tag}`, null, null);
    const phone = uniquePhone();
    const source = await make(`Rahim Uddin ${tag}`, phone, email);
    const today = businessDateOf(new Date());
    await db.transaction(async (tx) => {
      await pointsService.post(tx, {
        customerId: source,
        branchId: null,
        type: "adjust",
        points: 120,
        businessDate: today,
        refType: "test",
        refId: newId(),
        createdBy: null,
      });
      await storeCreditService.post(tx, {
        customerId: source,
        branchId: null,
        type: "adjust",
        amountPaisa: 5_000,
        businessDate: today,
        refType: "test",
        refId: newId(),
        createdBy: null,
      });
    });

    const found = await request(app).get("/api/v1/customer-duplicates").set(owner.headers);
    expect(found.status).toBe(200);
    const pair = found.body.data.find(
      (row: { customers: { id: string }[] }) =>
        row.customers.some((side) => side.id === source) &&
        row.customers.some((side) => side.id === target),
    );
    expect(pair?.reasons).toContain("same_name");
    expect(
      (await request(app).get("/api/v1/customer-duplicates").set(manager.headers)).status,
    ).toBe(403);

    const merged = await request(app)
      .post(`/api/v1/customers/${target}/merge`)
      .set(owner.headers)
      .send({ sourceId: source, reason: "Same person, two cards" });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.data).toMatchObject({ pointsMoved: 120, storeCreditMovedPaisa: 5_000 });
    const [after] = await db.select().from(customers).where(eq(customers.id, target));
    // The number moved sealed, with its search index (CUS-12).
    expect(after && openCustomer(after)).toMatchObject({ phone, email });
    expect(after?.phoneHash).toBe(phoneHash(phone));
    const [gone] = await db.select().from(customers).where(eq(customers.id, source));
    expect(gone).toMatchObject({
      isActive: false,
      mergedIntoId: target,
      phoneEnc: null,
      phoneHash: null,
    });
    const [points] = await db
      .select()
      .from(customerPoints)
      .where(eq(customerPoints.customerId, target));
    expect(points?.balance).toBe(120);
    const [credit] = await db
      .select()
      .from(customerStoreCredit)
      .where(eq(customerStoreCredit.customerId, target));
    expect(credit?.balancePaisa).toBe(5_000);
    const moved = await db.select().from(pointsLedger).where(eq(pointsLedger.customerId, target));
    expect(moved[0]?.refType).toBe("customer_merge");
    const twice = await request(app)
      .post(`/api/v1/customers/${target}/merge`)
      .set(owner.headers)
      .send({ sourceId: source, reason: "Again" });
    expect(twice.body.error.details.rule).toBe("CUSTOMER_MERGE_BLOCKED");

    // A customer who still owes on credit is not merged.
    const debtor = await make(`Karim ${tag}`, null, null);
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(owner.headers)
      .send({ customerId: debtor, limitPaisa: 100_000, reason: "Known" });
    await request(app)
      .post(`/api/v1/credit-accounts/${debtor}/opening-balances`)
      .set(owner.headers)
      .send({
        id: newId(),
        amountPaisa: 2_000,
        dueDate: today,
        reference: "Khata",
        reason: "Old debt",
      });
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, debtor));
    expect(account?.balancePaisa).toBe(2_000);
    const refused = await request(app)
      .post(`/api/v1/customers/${target}/merge`)
      .set(owner.headers)
      .send({ sourceId: debtor, reason: "Duplicate" });
    expect(refused.body.error.details.rule).toBe("CUSTOMER_MERGE_BLOCKED");
  });
});
