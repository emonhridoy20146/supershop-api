import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  jobRuns,
  notifications,
  supplierBalances,
  supplierProducts,
  variantBranch,
  variantPacks,
  units,
} from "../../db/schema";
import { stopBoss } from "../../jobs/boss";
import { JOB_DEFINITIONS, type JobDefinition } from "../../jobs/definitions";
import { runJob } from "../../jobs/runner";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { api, app, scene } from "../purchasing/test-support";
import { checkIntegrity } from "./integrity";
import { markdownSuggestions } from "./markdown";
import { reorderSuggestions } from "./reorder";
import { posSignals } from "./signals";
import { runStockAlerts } from "./stock-alerts";

const today = businessDateOf(new Date());

afterAll(async () => {
  await stopBoss();
});

describe("background jobs (OPS-01, ADM-06)", () => {
  it("logs every run, puts the last failed attempt on the dead-letter list and runs a job on request", async () => {
    const ok: JobDefinition = {
      name: "pos-signals",
      label: "Test",
      description: "Test",
      schedule: "0 0 * * *",
      retryLimit: 1,
      run: async () => ({ done: 1 }),
    };
    expect(await runJob(ok)).toEqual({ done: 1 });
    const failing: JobDefinition = {
      ...ok,
      run: async () => Promise.reject(new Error("printer on fire")),
    };
    await expect(runJob(failing, {}, 1)).rejects.toThrow("printer on fire");
    await expect(runJob(failing, {}, 2)).rejects.toThrow("printer on fire");
    const runs = await db.select().from(jobRuns).where(eq(jobRuns.job, "pos-signals"));
    expect(runs.some((run) => run.status === "succeeded")).toBe(true);
    const final = runs.find((run) => run.attempt === 2 && run.status === "failed");
    expect(final?.detail).toMatchObject({ error: "printer on fire", final: true });

    const { owner } = await scene();
    const listed = await request(app).get("/api/v1/jobs").set(owner.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((job: { name: string }) => job.name)).toEqual(
      JOB_DEFINITIONS.map((job) => job.name),
    );
    const dead = await request(app).get("/api/v1/jobs/dead-letters").set(owner.headers);
    expect(dead.body.data.some((run: { id: string }) => run.id === final?.id)).toBe(true);
    const queued = await request(app)
      .post("/api/v1/jobs/stock-alerts/run")
      .set(owner.headers)
      .send({});
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.data.queued).toBe(true);
    const retried = await request(app)
      .post(`/api/v1/jobs/runs/${final?.id}/retry`)
      .set(owner.headers)
      .send({});
    expect(retried.status).toBe(202);
    const cashier = await actor({ roles: ["cashier"] });
    expect((await request(app).get("/api/v1/jobs").set(cashier.headers)).status).toBe(403);
  });
});

describe("stock alerts, reorders and markdowns (INV-07, PUR-04, PRC-09)", () => {
  it("alerts once a day, suggests reorders in whole packs, and marks down near-expiry stock", async () => {
    const { owner, branch, supplier } = await scene();
    const milk = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 9_000 } });
    const soap = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 5_000 } });
    // Milk: 6 bottles expiring in 5 days. Soap: 2 left, minimum 10, maximum 40.
    const receiptId = newId();
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
      lines: [
        {
          variantId: milk.variant.id,
          qtyMilli: 6_000,
          lineTotalPaisa: 42_000,
          batchNo: "M-1",
          expiryDate: addBusinessDays(today, 5),
        },
      ],
    });
    expect((await api.postReceipt(owner.headers, receiptId, true)).status).toBe(200);
    await openStock(app, owner.headers, [
      { variantId: soap.variant.id, qtyMilli: 2_000, unitCostPaisa: 3_500 },
    ]);
    await db.insert(variantBranch).values({
      id: newId(),
      variantId: soap.variant.id,
      branchId: branch.id,
      isListed: true,
      minQtyMilli: 10_000,
      maxQtyMilli: 40_000,
    });
    const [unit] = await db.select().from(units).limit(1);
    if (!unit) throw new Error("no unit");
    const packId = newId();
    await db
      .insert(variantPacks)
      .values({ id: packId, variantId: soap.variant.id, unitId: unit.id, factorMilli: 12_000 });
    await db.insert(supplierProducts).values({
      id: newId(),
      supplierId: supplier.id,
      variantId: soap.variant.id,
      packId,
      leadTimeDays: 3,
      isPreferred: true,
      lastCostPaisa: 3_600,
    });

    const first = await runStockAlerts([branch.id]);
    const counts = first.counts[0];
    expect(counts).toMatchObject({ belowMinimum: 1, nearExpiry: 1, expired: 0 });
    expect(first.notifications).toBeGreaterThan(0);
    const again = await runStockAlerts([branch.id]);
    expect(again.notifications).toBe(0);
    const near = await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.branchId, branch.id), eq(notifications.type, "stock.near_expiry")),
      );
    expect(near.map((row) => row.roleKey).sort()).toEqual(["inventory", "manager", "owner"]);

    // Reorder: 2 on hand, nothing sold — up to the maximum 40, in packs of 12 → 48.
    const suggestions = await reorderSuggestions(branch.id);
    const soapLine = suggestions.find((row) => row.variant.id === soap.variant.id);
    expect(soapLine).toMatchObject({
      supplier: { id: supplier.id },
      onHandMilli: 2_000,
      suggestedQtyMilli: 48_000,
      packFactorMilli: 12_000,
      leadTimeDays: 3,
      estimatedCostPaisa: 172_800,
      reason: "below_minimum",
    });
    const viaApi = await request(app)
      .get("/api/v1/reorder-suggestions")
      .query({ branchId: branch.id, supplierId: supplier.id })
      .set(owner.headers);
    expect(viaApi.status).toBe(200);
    expect(viaApi.body.data.map((row: { variant: { id: string } }) => row.variant.id)).toContain(
      soap.variant.id,
    );

    // Markdown: 5 days left → 30 % off ৳90 = ৳63, under the ৳70 cost (still better than a loss of all).
    const markdowns = await markdownSuggestions(branch.id);
    expect(markdowns).toEqual([
      expect.objectContaining({
        daysLeft: 5,
        markdownPercent: 30,
        pricePaisa: 9_000,
        suggestedPricePaisa: 6_300,
        avgCostPaisa: 7_000,
        belowCost: true,
      }),
    ]);
    const applied = await request(app)
      .post("/api/v1/markdown-suggestions/apply")
      .set(owner.headers)
      .send({ id: newId(), variantId: milk.variant.id, branchId: branch.id, pricePaisa: 6_300 });
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);
    // The markdown is a price change like any other: a second person approves it (AUTH-16).
    expect(applied.body.data).toMatchObject({ newPricePaisa: 6_300, status: "pending_approval" });
    const checker = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const approved = await request(app)
      .post(`/api/v1/price-changes/${applied.body.data.id}/approve`)
      .set(checker.headers);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data).toMatchObject({ newPricePaisa: 6_300, status: "applied" });
  });
});

describe("suspicious-activity signals (POS-21)", () => {
  it("flags a cashier above the day's thresholds", async () => {
    const { branch } = await scene();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 1_000 })
      .expect(201);
    const events = Array.from({ length: 6 }, () => ({
      id: newId(),
      type: "drawer_opened",
      occurredAt: new Date().toISOString(),
      cartId: newId(),
      lines: [],
      reason: "Change",
    }));
    const sent = await request(app)
      .post("/api/v1/pos/events")
      .set(cashier.headers)
      .send({ events });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    const signals = await posSignals([branch.id], today);
    expect(signals).toEqual([
      expect.objectContaining({
        cashier: expect.objectContaining({ id: cashier.id }),
        drawerOpens: 6,
        flags: ["drawerOpens"],
      }),
    ]);
  });
});

describe("integrity check", () => {
  it("finds a cached balance that differs from its ledger", async () => {
    const { owner, supplier } = await scene();
    const item = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 1_000 } });
    const receiptId = newId();
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
      lines: [{ variantId: item.variant.id, qtyMilli: 1_000, lineTotalPaisa: 800 }],
    });
    await api.postReceipt(owner.headers, receiptId, true);
    const before = await checkIntegrity();
    expect(before.checked.journalEntries).toBeGreaterThan(0);
    await db
      .update(supplierBalances)
      .set({ balancePaisa: 801 })
      .where(eq(supplierBalances.supplierId, supplier.id));
    try {
      const after = await checkIntegrity();
      expect(after.ok).toBe(false);
      expect(after.problems.some((problem) => problem.includes("supplier balances"))).toBe(true);
    } finally {
      await db
        .update(supplierBalances)
        .set({ balancePaisa: 800 })
        .where(eq(supplierBalances.supplierId, supplier.id));
    }
  });
});
