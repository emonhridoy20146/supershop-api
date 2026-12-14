import { createHmac } from "node:crypto";
import {
  businessDateOf,
  formatTerminalInvoiceNo,
  maskPhone,
  syncSigningInput,
  unsentExportSigningInput,
  type SyncChangesDto,
  type SyncMetaDto,
} from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  customers,
  giftCards,
  products,
  sales,
  storedValueHolds,
  syncFlags,
  syncInbox,
  terminals,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, TEST_PIN } from "../../test/builders";
import { actor, onHand, openStock } from "../inventory/doc-test-helpers";
import { hashDeviceKey } from "./device";

const app = createApp();
const HOUR = 3_600_000;

beforeEach(() => resetRateLimits());

type Headers = Record<string, string>;

/** A branch with an owner, a manager (with a PIN), a cashier and one desktop counter. */
async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const cashier = await actor(
    { roles: ["cashier"], branchIds: [branch.id], pin: "1357" },
    branch.id,
  );
  const terminal = await desktop(owner.headers, branch.id);
  return { branch, owner, manager, cashier, terminal };
}

async function desktop(headers: Headers, branchId: string) {
  const code = `D${Math.floor(Math.random() * 900 + 100)}`;
  const res = await request(app)
    .post("/api/v1/terminals")
    .set(headers)
    .send({ id: newId(), branchId, code, name: `Desk ${code}`, type: "desktop" });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; code: string };
}

async function register(headers: Headers, terminalId: string) {
  const issued = await request(app)
    .post(`/api/v1/desktop-terminals/${terminalId}/registration-code`)
    .set(headers)
    .send({});
  expect(issued.status).toBe(201);
  const res = await request(app)
    .post("/api/v1/sync/register")
    .send({ code: issued.body.data.code, deviceName: "TILL-PC-1", appVersion: "1.0.0" });
  expect(res.status).toBe(201);
  return res.body.data.deviceKey as string;
}

const device = (key: string) => ({ "X-Device-Key": key });

async function pull(key: string, since = 0): Promise<SyncChangesDto> {
  const res = await request(app).get(`/api/v1/sync/changes?since=${since}`).set(device(key));
  expect(res.status).toBe(200);
  return res.body.data;
}

/** Pages until the feed is current; returns the last page's cursor and everything seen. */
async function pullAll(key: string, since = 0) {
  let cursor = since;
  const pages: SyncChangesDto[] = [];
  for (let guard = 0; guard < 50; guard++) {
    const page = await pull(key, cursor);
    pages.push(page);
    cursor = page.nextSince;
    if (!page.hasMore) break;
  }
  return {
    cursor,
    meta: pages.find((page) => page.meta)?.meta ?? null,
    items: pages.flatMap((page) => page.items),
    removed: pages.flatMap((page) => page.removedItems),
    users: pages.flatMap((page) => page.users),
    customers: pages.flatMap((page) => page.customers),
    stock: pages.flatMap((page) => page.stock),
  };
}

function signed<P extends object>(
  key: string,
  doc: { id: string; docType: string; createdAt: string; cashierId: string; payload: P },
) {
  return {
    ...doc,
    signature: createHmac("sha256", key).update(syncSigningInput(doc)).digest("hex"),
  };
}

const status = { appVersion: "1.0.0", unsentCount: 1, oldestUnsentAt: null, clockOffsetMs: 0 };

async function push(key: string, documents: unknown[]) {
  const res = await request(app)
    .post("/api/v1/sync/push")
    .set(device(key))
    .send({ documents, status: { ...status, unsentCount: documents.length } });
  expect(res.status).toBe(200);
  return res.body.data as {
    results: {
      id: string;
      status: string;
      reason: string | null;
      number: string | null;
      customerId: string | null;
      flags: string[];
      rule: string | null;
      message: string | null;
    }[];
    stoppedAt: string | null;
  };
}

function invoiceNo(meta: SyncMetaDto, at: Date, number: number): string {
  return formatTerminalInvoiceNo(meta.invoiceSeries, businessDateOf(at), number);
}

/** The documents of an offline shift with one cash sale of `lines`. */
function shiftAndSale(
  key: string,
  meta: SyncMetaDto,
  cashierId: string,
  options: {
    at: Date;
    number: number;
    lines: { variantId: string; qtyMilli: number; counterUnitPricePaisa: number }[];
    totalPaisa: number;
    shiftId?: string;
    customerId?: string | null;
    payments?: object[];
    saleId?: string;
    holds?: { paymentIndex: number; holdId: string }[];
  },
) {
  const shiftId = options.shiftId ?? newId();
  const opened = signed(key, {
    id: shiftId,
    docType: "shift_open",
    createdAt: new Date(options.at.getTime() - 60_000).toISOString(),
    cashierId,
    payload: { id: shiftId, openingFloatPaisa: 50_000 },
  });
  const saleId = options.saleId ?? newId();
  const sale = signed(key, {
    id: saleId,
    docType: "sale",
    createdAt: options.at.toISOString(),
    cashierId,
    payload: {
      invoiceNo: invoiceNo(meta, options.at, options.number),
      body: {
        id: saleId,
        origin: "offline",
        soldAt: options.at.toISOString(),
        customerId: options.customerId ?? null,
        lines: options.lines.map((line) => ({ id: newId(), ...line })),
        payments: options.payments ?? [{ method: "cash", amountPaisa: options.totalPaisa }],
        expectedTotalPaisa: options.totalPaisa,
      },
      ...(options.holds ? { holds: options.holds } : {}),
    },
  });
  return { shiftId, saleId, opened, sale };
}

describe("terminal registration (docs/08 §2, DSK-03)", () => {
  it("registers a desktop counter once per code, and a revoked key stops working", async () => {
    const { owner, terminal, branch } = await scene();
    const key = await register(owner.headers, terminal.id);
    expect(key).toMatch(/^ssd_[A-Za-z0-9_-]{43}$/);
    const [row] = await db.select().from(terminals).where(eq(terminals.id, terminal.id));
    expect(row?.deviceKeyHash).toBe(hashDeviceKey(key));
    expect(row?.deviceName).toBe("TILL-PC-1");

    const hello = await request(app).get("/api/v1/sync/hello").set(device(key));
    expect(hello.status).toBe(200);
    expect(hello.body.data).toMatchObject({
      terminal: { id: terminal.id },
      branch: { id: branch.id },
      active: true,
    });

    // A code works once; a wrong one is refused alike.
    const issued = await request(app)
      .post(`/api/v1/desktop-terminals/${terminal.id}/registration-code`)
      .set(owner.headers)
      .send({});
    const first = await request(app)
      .post("/api/v1/sync/register")
      .send({ code: issued.body.data.code, deviceName: "NEW-PC", appVersion: "1.0.0" });
    expect(first.status).toBe(201);
    const again = await request(app)
      .post("/api/v1/sync/register")
      .send({ code: issued.body.data.code, deviceName: "NEW-PC", appVersion: "1.0.0" });
    expect(again.body.error.details.rule).toBe("REGISTRATION_CODE_INVALID");
    // The first key was replaced by the second registration.
    expect((await request(app).get("/api/v1/sync/hello").set(device(key))).status).toBe(401);
    const second = first.body.data.deviceKey as string;
    expect((await request(app).get("/api/v1/sync/hello").set(device(second))).status).toBe(200);

    // Revoked: refused at once, and the revocation is audited.
    const revoked = await request(app)
      .post(`/api/v1/desktop-terminals/${terminal.id}/revoke-key`)
      .set(owner.headers)
      .send({ reason: "PC stolen" });
    expect(revoked.status).toBe(200);
    expect((await request(app).get("/api/v1/sync/hello").set(device(second))).status).toBe(401);
    const audits = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityId, terminal.id));
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        "terminal.registration_code_issued",
        "terminal.registered",
        "terminal.key_revoked",
      ]),
    );
  });

  it("refuses codes for web counters, and a deactivated counter cannot sync", async () => {
    const { owner, terminal, branch } = await scene();
    const web = await request(app)
      .post("/api/v1/terminals")
      .set(owner.headers)
      .send({ id: newId(), branchId: branch.id, code: "W9", name: "Web", type: "web" });
    const code = await request(app)
      .post(`/api/v1/desktop-terminals/${web.body.data.id}/registration-code`)
      .set(owner.headers)
      .send({});
    expect(code.body.error.details.rule).toBe("TERMINAL_NOT_DESKTOP");

    const key = await register(owner.headers, terminal.id);
    await request(app)
      .post(`/api/v1/terminals/${terminal.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Counter closed" })
      .expect(200);
    expect((await request(app).get("/api/v1/sync/changes").set(device(key))).status).toBe(401);
  });

  it("will not deactivate or re-register a counter holding unsent documents without force", async () => {
    const { owner, terminal } = await scene();
    const key = await register(owner.headers, terminal.id);
    await request(app)
      .post("/api/v1/sync/push")
      .set(device(key))
      .send({ documents: [], status: { ...status, unsentCount: 12 } })
      .expect(200);
    const code = await request(app)
      .post(`/api/v1/desktop-terminals/${terminal.id}/registration-code`)
      .set(owner.headers)
      .send({});
    expect(code.body.error.details.rule).toBe("TERMINAL_HAS_UNSENT");
    const off = await request(app)
      .post(`/api/v1/terminals/${terminal.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Closed" });
    expect(off.body.error.details.rule).toBe("TERMINAL_HAS_UNSENT");
    const forced = await request(app)
      .post(`/api/v1/desktop-terminals/${terminal.id}/registration-code`)
      .set(owner.headers)
      .send({ force: true, reason: "Unsent bills exported to a file first" });
    expect(forced.status).toBe(201);
  });
});

describe("pull (docs/08 §4, DSK-05)", () => {
  it("sends the branch's catalog, staff, customers and settings, then only what changed", async () => {
    const { owner, cashier, manager, terminal, branch } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);

    const first = await pullAll(key);
    expect(first.meta).toMatchObject({
      branch: { id: branch.id },
      terminal: { id: terminal.id },
      invoiceSeries: { terminalCode: terminal.code, padding: 6 },
    });
    expect(first.items.find((item) => item.variantId === tea.variant.id)).toMatchObject({
      basePricePaisa: 5000,
    });
    expect(first.stock.find((row) => row.variantId === tea.variant.id)?.onHandMilli).toBe(10_000);
    const me = first.users.find((user) => user.id === cashier.id);
    expect(me).toMatchObject({ atBranch: true, isActive: true });
    expect(me?.pinVerifier).toMatch(/^\$argon2id\$/);
    expect(me?.permissions).toContain("pos.access");
    // Owners work everywhere; staff of other branches are sent without a verifier.
    expect(first.users.find((user) => user.id === manager.id)?.atBranch).toBe(true);
    const stranger = await actor({ roles: ["cashier"], pin: "2468" });
    const later = await pullAll(key, first.cursor);
    const other = later.users.find((user) => user.id === stranger.id);
    expect(other).toMatchObject({ atBranch: false, pinVerifier: null });

    // A price change reaches the counter in the next pull, alone.
    await db.update(variants).set({ pricePaisa: 5500 }).where(eq(variants.id, tea.variant.id));
    const changed = await pullAll(key, later.cursor);
    expect(changed.items.map((item) => item.variantId)).toEqual([tea.variant.id]);
    expect(changed.items[0]?.basePricePaisa).toBe(5500);
    expect(changed.meta).toBeNull();
    const quiet = await pull(key, changed.cursor);
    expect(quiet).toMatchObject({ items: [], customers: [], users: [], hasMore: false });
  });

  it("holds back versions an open transaction could still commit below (safe horizon)", async () => {
    const { owner, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    const coffee = await buildProduct(db, { variant: { pricePaisa: 9000 } });
    const key = await register(owner.headers, terminal.id);
    const start = (await pullAll(key)).cursor;

    // Transaction A takes a version and stays open; B takes a later one and commits.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let began: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const slow = db.transaction(async (tx) => {
      await tx.update(variants).set({ pricePaisa: 5100 }).where(eq(variants.id, tea.variant.id));
      began();
      await held;
    });
    await started;
    await db.update(variants).set({ pricePaisa: 9100 }).where(eq(variants.id, coffee.variant.id));

    // B's row is visible but above A's version: the feed must not move past A.
    const during = await pull(key, start);
    expect(during.items.map((item) => item.variantId)).not.toContain(coffee.variant.id);
    expect(during.nextSince).toBe(start);

    release();
    await slow;
    const after = await pullAll(key, during.nextSince);
    expect(after.items.map((item) => item.variantId).sort()).toEqual(
      [tea.variant.id, coffee.variant.id].sort(),
    );
  });

  it("pages a full sync and applying a page twice gives the same rows", async () => {
    const { owner, terminal } = await scene();
    for (let i = 0; i < 4; i++) await buildProduct(db);
    const key = await register(owner.headers, terminal.id);
    const small = await request(app).get("/api/v1/sync/changes?since=0&limit=3").set(device(key));
    expect(small.body.data.hasMore).toBe(true);
    const again = await request(app).get("/api/v1/sync/changes?since=0&limit=3").set(device(key));
    expect(again.body.data.nextSince).toBe(small.body.data.nextSince);
    // A new business day refreshes the whole catalog.
    const stale = await request(app)
      .get(`/api/v1/sync/changes?since=${small.body.data.nextSince}&catalogDay=2020-01-01`)
      .set(device(key));
    expect(stale.body.data.catalogRefresh).toBe(true);
    const catalog = await request(app).get("/api/v1/sync/catalog?limit=2").set(device(key));
    expect(catalog.status).toBe(200);
    expect(catalog.body.data.items.length).toBeLessThanOrEqual(2);
    expect(catalog.body.data.nextAfter).not.toBeNull();
  });
});

describe("push (docs/08 §5–6, DSK-04)", () => {
  it("replays a shift and its sale with the counter's own invoice number; a retry is a duplicate", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 5000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const at = new Date(Date.now() - HOUR);
    const docs = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 2000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 10_000,
    });
    const first = await push(key, [docs.opened, docs.sale]);
    expect(first.results.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect(first.results[1]?.number).toBe(invoiceNo(meta, at, 1));
    const [sale] = await db.select().from(sales).where(eq(sales.id, docs.saleId));
    expect(sale).toMatchObject({
      invoiceNo: invoiceNo(meta, at, 1),
      origin: "offline",
      terminalId: terminal.id,
    });
    expect(sale?.soldAt.toISOString()).toBe(at.toISOString());
    expect(await onHand(tea.variant.id, sale?.branchId ?? "")).toBe(3000);

    // docs/08 §8 scenario 3: the answer was lost, the counter sends again.
    const retry = await push(key, [docs.opened, docs.sale]);
    expect(retry.results.map((r) => r.status)).toEqual(["duplicate", "duplicate"]);
    expect(retry.results[1]?.number).toBe(invoiceNo(meta, at, 1));
    const count = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from sales where id = ${docs.saleId}`,
    );
    expect(count.rows[0]?.n).toBe(1);

    // The same id with other content is refused and alerted.
    const changed = signed(key, {
      ...docs.sale,
      payload: { ...docs.sale.payload, invoiceNo: invoiceNo(meta, at, 2) },
    });
    const mismatch = await push(key, [changed]);
    expect(mismatch.results[0]).toMatchObject({ status: "rejected", reason: "payload_mismatch" });

    // Server-side numbering moves past the counter's number.
    const next = shiftAndSale(key, meta, cashier.id, {
      at: new Date(at.getTime() + 60_000),
      number: 2,
      shiftId: docs.shiftId,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    expect((await push(key, [next.sale])).results[0]?.status).toBe("accepted");
    const refreshed = await pull(key, 0);
    const fy = Object.values(refreshed.meta?.invoiceSeries.nextByFiscalYear ?? {});
    expect(fy).toContain(3);
  });

  it("refuses a bad signature, a number outside the series and a number already used", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const at = new Date(Date.now() - HOUR);
    const docs = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 7,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const forged = { ...docs.opened, signature: "0".repeat(64) };
    expect((await push(key, [forged])).results[0]).toMatchObject({
      status: "rejected",
      reason: "bad_signature",
    });
    const fresh = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 7,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const foreign = signed(key, {
      ...fresh.sale,
      payload: { ...fresh.sale.payload, invoiceNo: "INV-XX-ZZ-2627-000001" },
    });
    const out = await push(key, [fresh.opened, foreign]);
    expect(out.results[0]?.status).toBe("accepted");
    expect(out.results[1]).toMatchObject({ status: "rejected", reason: "invoice_number_invalid" });
    // A refused document is a flag for the managers.
    const flags = await db.select().from(syncFlags).where(eq(syncFlags.documentId, foreign.id));
    expect(flags.map((flag) => flag.kind)).toEqual(["rejected"]);
    const inbox = await db.select().from(syncInbox).where(eq(syncInbox.documentId, foreign.id));
    expect(inbox[0]?.status).toBe("rejected");
  });

  it("accepts what a rule would now refuse and flags it: price change, last unit, future clock", async () => {
    const { owner, cashier, terminal, branch } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 1000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);
    const other = await desktop(owner.headers, branch.id);
    const otherKey = await register(owner.headers, other.id);
    const second = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const { meta } = await pullAll(key);
    const otherMeta = (await pullAll(otherKey)).meta;
    if (!meta || !otherMeta) throw new Error("no meta");

    // Scenario 6: the price went up to ৳55 on the server while the counters sold at ৳50.
    await db.update(variants).set({ pricePaisa: 5500 }).where(eq(variants.id, tea.variant.id));
    const at = new Date(Date.now() - 2 * HOUR);
    // Scenario 5: both counters sold the last unit.
    const a = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const b = shiftAndSale(otherKey, otherMeta, second.id, {
      at,
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const pa = await push(key, [a.opened, a.sale]);
    const pb = await push(otherKey, [b.opened, b.sale]);
    expect(pa.results[1]?.status).toBe("accepted");
    expect(pb.results[1]?.status).toBe("accepted");
    expect(pa.results[1]?.flags).toContain("price_mismatch");
    expect(pb.results[1]?.flags).toEqual(
      expect.arrayContaining(["price_mismatch", "negative_stock"]),
    );
    expect(await onHand(tea.variant.id, branch.id)).toBe(-1000);

    // Scenario 9: the counter's clock is a day ahead; the document is kept, numbered and flagged.
    const ahead = new Date(Date.now() + 24 * HOUR);
    const late = signed(key, {
      id: newId(),
      docType: "cash_movement",
      createdAt: ahead.toISOString(),
      cashierId: cashier.id,
      payload: {
        shiftId: a.shiftId,
        body: { id: newId(), type: "cash_in", amountPaisa: 1000, reason: "Change" },
      },
    });
    const future = await push(key, [late]);
    expect(future.results[0]).toMatchObject({ status: "accepted", flags: ["future_time"] });

    // The flags are in the queue; resolving the sale's last flag clears its review.
    const list = await request(app)
      .get(`/api/v1/sync-flags?terminalId=${other.id}`)
      .set(owner.headers);
    expect(list.status).toBe(200);
    const saleFlags = list.body.data.filter((flag: { docId: string }) => flag.docId === b.saleId);
    expect(saleFlags.map((flag: { kind: string }) => flag.kind).sort()).toEqual([
      "negative_stock",
      "price_mismatch",
    ]);
    const resolved = await request(app)
      .post("/api/v1/sync-flags/resolve")
      .set(owner.headers)
      .send({ ids: saleFlags.map((flag: { id: string }) => flag.id), note: "Counted the shelf" });
    expect(resolved.status).toBe(200);
    const [row] = await db.select().from(sales).where(eq(sales.id, b.saleId));
    expect(row?.needsReview).toBe(false);
  });

  it("replays a return of a sale that synced in the same push, and the shift's close", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 5000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const at = new Date(Date.now() - HOUR);
    const lineId = newId();
    const docs = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 2000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 10_000,
    });
    // The sale line id is what the return names (scenario 8).
    const saleDoc = docs.sale as typeof docs.sale & {
      payload: { body: { lines: { id: string }[] } };
    };
    const resigned = signed(key, {
      id: saleDoc.id,
      docType: "sale",
      createdAt: saleDoc.createdAt,
      cashierId: saleDoc.cashierId,
      payload: {
        ...saleDoc.payload,
        body: {
          ...saleDoc.payload.body,
          lines: saleDoc.payload.body.lines.map((line) => ({ ...line, id: lineId })),
        },
      },
    });
    const returnId = newId();
    const ret = signed(key, {
      id: returnId,
      docType: "sale_return",
      createdAt: new Date(at.getTime() + 5 * 60_000).toISOString(),
      cashierId: cashier.id,
      payload: {
        saleId: docs.saleId,
        body: {
          id: returnId,
          lines: [{ saleItemId: lineId, qtyMilli: 1000 }],
          reason: "Torn pack",
        },
      },
    });
    const close = signed(key, {
      id: newId(),
      docType: "shift_close",
      createdAt: new Date(at.getTime() + 10 * 60_000).toISOString(),
      cashierId: cashier.id,
      payload: { shiftId: docs.shiftId, body: { denominations: { "500": 1, "50": 2 } } },
    });
    const out = await push(key, [docs.opened, resigned, ret, close]);
    expect(out.results.map((r) => `${r.status} ${r.message ?? ""}`)).toEqual([
      "accepted ",
      "accepted ",
      "accepted ",
      "accepted ",
    ]);
    expect(out.results[2]?.number).toMatch(/^[A-Z0-9-]+$/);
  });

  it("maps a customer made offline with a known phone to the existing customer", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const phone = `017${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const known = await request(app)
      .post("/api/v1/customers")
      .set(owner.headers)
      .send({ id: newId(), name: "Rahim", phone });
    expect(known.status).toBe(201);

    const offlineId = newId();
    const made = signed(key, {
      id: offlineId,
      docType: "customer",
      createdAt: new Date(Date.now() - HOUR).toISOString(),
      cashierId: cashier.id,
      payload: { id: offlineId, name: "Rahim Uddin", phone },
    });
    const docs = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - 30 * 60_000),
      number: 1,
      customerId: offlineId,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const out = await push(key, [made, docs.opened, docs.sale]);
    expect(out.results[0]).toMatchObject({
      status: "accepted",
      customerId: known.body.data.id,
      flags: ["customer_merged"],
    });
    expect(out.results[2]?.status).toBe("accepted");
    const [sale] = await db.select().from(sales).where(eq(sales.id, docs.saleId));
    expect(sale?.customerId).toBe(known.body.data.id);
    const made2 = await db.select().from(customers).where(eq(customers.id, offlineId));
    expect(made2).toEqual([]);
  });

  it("takes a customer made offline with only a number, and links a known number (D-276)", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const number = () => `019${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const fresh = number();
    const knownPhone = number();
    const known = await request(app)
      .post("/api/v1/customers")
      .set(owner.headers)
      .send({ id: newId(), phone: knownPhone });
    expect(known.status).toBe(201);

    const offline = (id: string, phone: string, minutesAgo: number) =>
      signed(key, {
        id,
        docType: "customer",
        createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        cashierId: cashier.id,
        payload: { id, phone },
      });
    const freshId = newId();
    const knownId = newId();
    const docs = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - 30 * 60_000),
      number: 1,
      customerId: freshId,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const out = await push(key, [
      offline(freshId, fresh, 70),
      offline(knownId, knownPhone, 65),
      docs.opened,
      docs.sale,
    ]);
    expect(out.results[0]).toMatchObject({ status: "accepted", customerId: freshId, flags: [] });
    expect(out.results[1]).toMatchObject({
      status: "accepted",
      customerId: known.body.data.id,
      flags: ["customer_merged"],
    });
    expect(out.results[3]?.status).toBe("accepted");
    const [made] = await db.select().from(customers).where(eq(customers.id, freshId));
    expect(made).toMatchObject({ name: maskPhone(fresh), nameGiven: false });
    const [sale] = await db.select().from(sales).where(eq(sales.id, docs.saleId));
    expect(sale?.customerId).toBe(freshId);
    const merged = await db.select().from(syncFlags).where(eq(syncFlags.kind, "customer_merged"));
    const note = merged.find((flag) => JSON.stringify(flag.details).includes(knownId));
    expect(note?.message).toContain(maskPhone(knownPhone));
    expect(note?.message).not.toContain("null");
  });

  it("takes a manager's offline approval and a signed export of unsent documents", async () => {
    const { owner, manager, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 5000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const overrideId = newId();
    const approval = signed(key, {
      id: overrideId,
      docType: "override",
      createdAt: new Date(Date.now() - HOUR).toISOString(),
      cashierId: cashier.id,
      payload: {
        id: overrideId,
        type: "no_sale",
        approverId: manager.id,
        method: "pin",
        reason: "Change for a note",
      },
    });
    const out = await push(key, [approval]);
    expect(out.results[0]).toMatchObject({ status: "accepted", flags: ["approval_offline"] });

    // A dead PC's export, uploaded by a manager (the file is signed with the key's hash).
    const docs = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - HOUR),
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const file = {
      terminalId: terminal.id,
      exportedAt: new Date().toISOString(),
      documents: [docs.opened, docs.sale],
    };
    const signature = createHmac("sha256", hashDeviceKey(key))
      .update(unsentExportSigningInput(file))
      .digest("hex");
    const tampered = await request(app)
      .post("/api/v1/desktop-terminals/exports")
      .set(owner.headers)
      .send({ ...file, documents: [docs.opened], signature });
    expect(tampered.status).toBe(400);
    // A file over the ordinary 1 MB body limit still reaches the export check (one signed file
    // cannot be split): refused for its signature, not for its size.
    const copies = Math.ceil((1.5 * 1024 * 1024) / JSON.stringify(docs.sale).length);
    const large = await request(app)
      .post("/api/v1/desktop-terminals/exports")
      .set(owner.headers)
      .send({ ...file, documents: Array.from({ length: copies }, () => docs.sale), signature });
    expect(large.status).toBe(400);
    expect(large.body.error.message).not.toMatch(/too large/i);
    const uploaded = await request(app)
      .post("/api/v1/desktop-terminals/exports")
      .set(owner.headers)
      .send({ ...file, signature });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.data.results.map((r: { status: string }) => r.status)).toEqual([
      "accepted",
      "accepted",
    ]);
    // The counter later pushes the same documents: duplicates.
    const late = await push(key, [docs.opened, docs.sale]);
    expect(late.results.map((r) => r.status)).toEqual(["duplicate", "duplicate"]);

    const health = await request(app).get("/api/v1/desktop-terminals").set(owner.headers);
    const mine = health.body.data.find((t: { terminalId: string }) => t.terminalId === terminal.id);
    const open = await request(app)
      .get(`/api/v1/sync-flags?terminalId=${terminal.id}`)
      .set(owner.headers);
    expect(open.body.data.map((flag: { kind: string }) => flag.kind)).toEqual(["approval_offline"]);
    expect(mine).toMatchObject({ registered: true, deviceName: "TILL-PC-1", openFlags: 1 });
  });

  it("closes the counter's earlier shift still open on the server when its next shift arrives", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 5000, unitCostPaisa: 3000 },
    ]);
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    // An old installation of this counter left a shift open, then the PC was replaced.
    const old = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - 3 * HOUR),
      number: 1,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    expect((await push(key, [old.opened, old.sale])).results.map((r) => r.status)).toEqual([
      "accepted",
      "accepted",
    ]);
    const fresh = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - HOUR),
      number: 2,
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 5000,
    });
    const sale = signed(key, {
      ...fresh.sale,
      payload: { ...fresh.sale.payload, shiftId: fresh.shiftId },
    });
    const out = await push(key, [fresh.opened, sale]);
    expect(out.results.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect(out.results[0]?.flags).toContain("other");
    const rows = await db.execute<{ id: string; status: string; variance_paisa: string | null }>(
      sql`select id, status, variance_paisa::text from shifts where id in (${old.shiftId}, ${fresh.shiftId}) order by opened_at`,
    );
    expect(rows.rows.map((row) => [row.status, row.variance_paisa])).toEqual([
      ["closed", "0"],
      ["open", null],
    ]);
    const [stored] = await db.select().from(sales).where(eq(sales.id, fresh.saleId));
    expect(stored?.shiftId).toBe(fresh.shiftId);
  });
});

describe("gift card and wallet holds (D-254)", () => {
  async function hold(key: string, body: object) {
    return request(app).post("/api/v1/sync/holds").set(device(key)).send(body);
  }

  it("holds a gift card online, keeps the money from other spending, and the sale uses it", async () => {
    const { owner, cashier, terminal } = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    const sold = await request(app)
      .post("/api/v1/gift-cards/sales")
      .set(owner.headers)
      .send({
        id: newId(),
        cards: [{ amountPaisa: 20_000 }],
        method: "bkash",
        reference: "TRX-D254",
      });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const code: string = sold.body.data.cards[0].code;
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");

    const balance = await request(app)
      .post("/api/v1/sync/gift-cards/balance")
      .set(device(key))
      .send({ code });
    expect(balance.body.data.balancePaisa).toBe(20_000);

    const saleId = newId();
    const holdId = newId();
    const body = {
      id: holdId,
      saleId,
      cashierId: cashier.id,
      method: "gift_card",
      giftCardCode: code,
      amountPaisa: 15_000,
    };
    const taken = await hold(key, body);
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    expect(taken.body.data).toMatchObject({ amountPaisa: 15_000, availableAfterPaisa: 5000 });
    expect(taken.body.data.reference).toMatch(/\d{4}$/);
    // A retry is the same hold; the same id for another amount is refused.
    expect((await hold(key, body)).body.data.availableAfterPaisa).toBe(5000);
    const other = await hold(key, { ...body, amountPaisa: 1000 });
    expect(other.body.error.details.rule).toBe("STORED_VALUE_HOLD_INVALID");
    // The held money cannot be taken again, by this counter or anywhere else.
    const second = await hold(key, { ...body, id: newId(), saleId: newId(), amountPaisa: 10_000 });
    expect(second.body.error.details.rule).toBe("GIFT_CARD_INSUFFICIENT");
    expect(
      (await request(app).post("/api/v1/sync/gift-cards/balance").set(device(key)).send({ code }))
        .body.data.balancePaisa,
    ).toBe(5000);

    const at = new Date(Date.now() - 60_000);
    const docs = shiftAndSale(key, meta, cashier.id, {
      at,
      number: 1,
      saleId,
      lines: [{ variantId: tea.variant.id, qtyMilli: 3000, counterUnitPricePaisa: 5000 }],
      totalPaisa: 15_000,
      payments: [{ method: "gift_card", amountPaisa: 15_000, reference: null }],
      holds: [{ paymentIndex: 0, holdId }],
    });
    const result = await push(key, [docs.opened, docs.sale]);
    expect(result.results.map((r) => [r.status, r.message])).toEqual([
      ["accepted", null],
      ["accepted", null],
    ]);
    const [row] = await db.select().from(storedValueHolds).where(eq(storedValueHolds.id, holdId));
    expect(row?.status).toBe("used");
    const [card] = await db
      .select()
      .from(giftCards)
      .where(eq(giftCards.id, row?.giftCardId ?? ""));
    expect(card?.balancePaisa).toBe(5000);
    // A hold is used once: giving it back now is refused.
    const late = signed(key, {
      id: newId(),
      docType: "stored_value_release",
      createdAt: new Date().toISOString(),
      cashierId: cashier.id,
      payload: { holdId, method: "gift_card", amountPaisa: 15_000 },
    });
    expect((await push(key, [late])).results[0]?.status).toBe("rejected");
  });

  it("gives back an unused wallet hold, and a hold given back first cannot be taken", async () => {
    const { owner, cashier, terminal } = await scene();
    const customer = await request(app)
      .post("/api/v1/customers")
      .set(owner.headers)
      .send({ id: newId(), name: "Wallet holder" });
    expect(customer.status).toBe(201);
    const customerId: string = customer.body.data.id;
    const topup = await request(app).post("/api/v1/wallets/topups").set(owner.headers).send({
      id: newId(),
      customerId,
      method: "bkash",
      reference: "TRX-W254",
      amountPaisa: 30_000,
    });
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
    const key = await register(owner.headers, terminal.id);
    const holdId = newId();
    const body = {
      id: holdId,
      saleId: newId(),
      cashierId: cashier.id,
      method: "store_credit",
      customerId,
      amountPaisa: 25_000,
    };
    const taken = await hold(key, body);
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    expect(taken.body.data).toMatchObject({ reference: "Wallet", availableAfterPaisa: 5000 });
    const more = await hold(key, { ...body, id: newId(), saleId: newId(), amountPaisa: 10_000 });
    expect(more.body.error.details.rule).toBe("STORE_CREDIT_INSUFFICIENT");

    const release = (id: string) =>
      signed(key, {
        id: newId(),
        docType: "stored_value_release",
        createdAt: new Date().toISOString(),
        cashierId: cashier.id,
        payload: { holdId: id, method: "store_credit", amountPaisa: 25_000 },
      });
    expect((await push(key, [release(holdId)])).results[0]?.status).toBe("accepted");
    const [row] = await db.select().from(storedValueHolds).where(eq(storedValueHolds.id, holdId));
    expect(row?.status).toBe("released");
    expect((await hold(key, { ...body, id: newId(), saleId: newId() })).status).toBe(201);

    // Given back before the server saw it: the id can never hold money afterwards.
    const early = newId();
    expect((await push(key, [release(early)])).results[0]?.status).toBe("accepted");
    const refused = await hold(key, { ...body, id: early, amountPaisa: 1000 });
    expect(refused.body.error.details.rule).toBe("STORED_VALUE_HOLD_INVALID");
  });

  it("accepts an offline sale whose serials the branch does not have, and flags it", async () => {
    const { owner, cashier, terminal } = await scene();
    const phone = await buildProduct(db, { variant: { pricePaisa: 50_000 } });
    await openStock(app, owner.headers, [
      { variantId: phone.variant.id, qtyMilli: 2000, unitCostPaisa: 30_000 },
    ]);
    await db.update(products).set({ trackSerial: true }).where(eq(products.id, phone.product.id));
    const key = await register(owner.headers, terminal.id);
    const { meta } = await pullAll(key);
    if (!meta) throw new Error("no meta");
    const docs = shiftAndSale(key, meta, cashier.id, {
      at: new Date(Date.now() - 60_000),
      number: 1,
      lines: [{ variantId: phone.variant.id, qtyMilli: 1000, counterUnitPricePaisa: 50_000 }],
      totalPaisa: 50_000,
    });
    const sale = signed(key, {
      ...docs.sale,
      payload: {
        ...docs.sale.payload,
        body: {
          ...docs.sale.payload.body,
          lines: docs.sale.payload.body.lines.map((line) => ({
            ...line,
            serialNos: ["IMEI-NOT-HERE"],
          })),
        },
      },
    });
    const result = await push(key, [docs.opened, sale]);
    expect(result.results.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect(result.results[1]?.flags).toContain("serial_mismatch");
  });
});
