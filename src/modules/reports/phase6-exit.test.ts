/**
 * Phase 6 exit check (docs/PROGRESS.md): a DC receives a supplier delivery with landed cost and
 * quality check, puts it away to bins, replenishes two branches by wave pick and shipment; a rebate
 * accrues and settles; a month of payroll runs and posts; bank reconciliation completes; the trial
 * balance still balances — for the business and for every branch — and every journal entry
 * balances inside each branch (D-119).
 */
import { addMonths, businessDateOf } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildSupplier, uniqueBranchCode } from "../../test/builders";
import { actor, costOf, expectLevelsMatchMovements, onHand } from "../inventory/doc-test-helpers";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene, supplierBalance, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** Expect a status, showing the body when it is not. */
async function ok(response: PromiseLike<request.Response>, status = 200) {
  const res = await response;
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body.data;
}

/** A calendar month as from/to dates. */
function monthOf(day: string) {
  const [year, month] = day.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${day.slice(0, 8)}01`, to: `${day.slice(0, 8)}${String(last).padStart(2, "0")}` };
}

/** Journal of a source by account system key (inter-branch lines left out), debit − credit. */
async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; debit: string; credit: string }>(
    sql`select coalesce(a.system_key, a.code) as key, sum(l.debit_paisa)::text as debit,
          sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id
        join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId}
          and coalesce(a.system_key, '') <> 'inter_branch'
        group by 1 order by 1`,
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, Number(row.debit) - Number(row.credit)]),
  );
}

async function inventoryAccount(branchId: string): Promise<number> {
  const [row] = await db
    .execute<{ balance: string }>(
      sql`select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
          from journal_lines l join accounts a on a.id = l.account_id
          where a.system_key = 'inventory' and l.branch_id = ${branchId}`,
    )
    .then((result) => result.rows);
  return Number(row?.balance);
}

async function newBranch(headers: Headers, name: string, type: "store" | "warehouse") {
  const id = newId();
  await ok(post(headers, "/branches", { id, code: uniqueBranchCode(), name, type }), 201);
  const rows = await db.execute<{ id: string; code: string }>(
    sql`select id, code from locations where branch_id = ${id}`,
  );
  const location = (code: string) => {
    const row = rows.rows.find((candidate) => candidate.code === code);
    if (!row) throw new Error(`no location ${code}`);
    return row.id;
  };
  return { id, location };
}

interface PickLine {
  id: string;
  variant: { id: string };
  bin: { code: string } | null;
  qtyMilli: number;
}
interface PickList {
  id: string;
  waveNo: number | null;
  transfer: { id: string; toBranch: { id: string } } | null;
  lines: PickLine[];
}
interface ShipmentLine {
  itemId: string;
  variant: { id: string };
  dispatchedMilli: number;
}
interface Slip {
  id: string;
  employee: { id: string };
  grossPaisa: number;
  netPaisa: number;
  paymentMethod: string;
}

describe("phase 6 exit check", () => {
  it("runs a DC, a rebate, a payroll month and a bank reconciliation with the books in balance", async () => {
    const { owner, approver, supplier } = await scene();
    const dc = await newBranch(owner.headers, "Central DC", "warehouse");
    const north = await newBranch(owner.headers, "North store", "store");
    const south = await newBranch(owner.headers, "South store", "store");
    const ownerAt = (branchId: string) => ({ ...owner.headers, "X-Branch-Id": branchId });
    const boss = ownerAt(dc.id);
    const second = { ...approver.headers, "X-Branch-Id": dc.id };

    // The people, each with their system role and their branch.
    const purchaser = await actor({ roles: ["purchaser"], branchIds: [dc.id] }, dc.id);
    const keeper = await actor({ roles: ["warehouse"], branchIds: [dc.id] }, dc.id);
    const accountant = await actor({ roles: ["accountant"], branchIds: [dc.id] }, dc.id);
    const hr = await actor({ roles: ["hr"], branchIds: [dc.id] }, dc.id);
    const northManager = await actor({ roles: ["manager"], branchIds: [north.id] }, north.id);
    const southManager = await actor({ roles: ["manager"], branchIds: [south.id] }, south.id);

    const rice = await insertTestVariant(db, { pricePaisa: 13_000 });
    const oil = await insertTestVariant(db, { pricePaisa: 26_000 });
    const skuOf = (variantId: string) => (variantId === rice.variantId ? rice.sku : oil.sku);

    // Bins on the DC floor (WMS-02), laid out before the delivery arrives.
    const binIds: Record<string, string> = {};
    for (const code of ["A-01", "A-02"]) {
      const bin = await ok(
        post(keeper.headers, "/bins", {
          id: newId(),
          locationId: dc.location("FLOOR"),
          code,
          zone: "A",
        }),
        201,
      );
      binIds[code] = bin.id;
    }

    // ---------------------------------------------------------------------------------------
    // 1. Purchase order → goods receipt at the DC: 100 rice at ৳100, 50 oil at ৳200.
    const orderId = newId();
    const lines = [
      { variantId: rice.variantId, qtyMilli: 100_000, costPaisa: 10_000 },
      { variantId: oil.variantId, qtyMilli: 50_000, costPaisa: 20_000 },
    ];
    await ok(
      api.createOrder(purchaser.headers, { id: orderId, supplierId: supplier.id, lines }),
      201,
    );
    await ok(api.approveOrder(boss, orderId));
    const receiptId = newId();
    const receipt = await ok(
      api.createReceipt(keeper.headers, {
        id: receiptId,
        supplierId: supplier.id,
        purchaseOrderId: orderId,
        supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
        supplierInvoiceDate: today,
        lines,
      }),
      201,
    );
    const [riceLine, oilLine] = receipt.lines as { id: string }[];
    if (!riceLine || !oilLine) throw new Error("receipt lines missing");
    const posted = await ok(api.postReceipt(boss, receiptId, true));
    expect(posted.status).toBe("posted");
    expect((await api.getOrder(boss, orderId)).body.data.status).toBe("received");
    expect(await onHand(rice.variantId, dc.id)).toBe(100_000);
    expect(await supplierBalance(supplier.id)).toBe(2_000_000);

    // Landed cost (FIN-01, D-138): ৳200 freight billed later by a transporter, split by value.
    const transporter = await buildSupplier(db);
    const landedId = newId();
    const landed = await ok(
      post(accountant.headers, "/landed-costs", {
        id: landedId,
        goodsReceiptId: receiptId,
        supplierId: transporter.id,
        type: "freight",
        basis: "value",
        amountPaisa: 20_000,
        reference: "Truck DM-TA-1122",
      }),
      201,
    );
    expect(landed).toMatchObject({ capitalisedPaisa: 20_000, expensedPaisa: 0 });
    expect(await journal("landed_cost", landedId)).toEqual({
      accounts_payable: -20_000,
      inventory: 20_000,
    });
    // ৳1,000 + ৳100 over 100 rice = ৳101; ৳1,000 + ৳100 over 50 oil = ৳202.
    expect((await costOf(rice.variantId, dc.id)).avgCostPaisa).toBe(10_100);
    expect((await costOf(oil.variantId, dc.id)).avgCostPaisa).toBe(20_200);
    expect(await supplierBalance(transporter.id)).toBe(20_000);

    // Quality check (WMS-09, D-131): 4 rice quarantined, the rest of both lines accepted.
    const quarantineId = newId();
    await ok(
      post(keeper.headers, "/quality-checks", {
        id: quarantineId,
        goodsReceiptItemId: riceLine.id,
        result: "quarantine",
        qtyMilli: 4000,
        reason: "Wet sacks",
      }),
      201,
    );
    await ok(
      post(keeper.headers, "/quality-checks", {
        id: newId(),
        goodsReceiptItemId: riceLine.id,
        result: "accept",
        qtyMilli: 96_000,
      }),
      201,
    );
    await ok(
      post(keeper.headers, "/quality-checks", {
        id: newId(),
        goodsReceiptItemId: oilLine.id,
        result: "accept",
        qtyMilli: 50_000,
      }),
      201,
    );
    const checked = await ok(get(keeper.headers, `/quality-checks/receipts/${receiptId}`));
    expect(checked.lines).toEqual([
      expect.objectContaining({ acceptedMilli: 96_000, quarantinedMilli: 4000, uncheckedMilli: 0 }),
      expect.objectContaining({ acceptedMilli: 50_000, uncheckedMilli: 0 }),
    ]);
    // The keeper may not release quarantine; the owner does, after the sacks dried.
    expect(
      (
        await post(keeper.headers, `/quality-checks/${quarantineId}/release`, {
          to: "stock",
          note: "Dried",
        })
      ).status,
    ).toBe(403);
    const released = await ok(
      post(boss, `/quality-checks/${quarantineId}/release`, { to: "stock", note: "Sacks dried" }),
    );
    expect(released.releasedTo).toBe("stock");
    // Relocations change neither branch stock nor cost.
    expect(await onHand(rice.variantId, dc.id)).toBe(100_000);
    expect((await costOf(rice.variantId, dc.id)).avgCostPaisa).toBe(10_100);

    // ---------------------------------------------------------------------------------------
    // 2. Put-away (WMS-03): the receipt's tasks and the released quarantine, all into bins.
    const open = await ok(get(keeper.headers, `/putaway-tasks?branchId=${dc.id}&status=open`));
    const tasks = open as { id: string; qtyMilli: number; variant: { id: string } }[];
    expect(tasks.map((task) => task.qtyMilli).sort((x, y) => x - y)).toEqual([
      4000, 50_000, 96_000,
    ]);
    for (const task of tasks) {
      const binId = task.variant.id === rice.variantId ? binIds["A-01"] : binIds["A-02"];
      const done = await ok(post(keeper.headers, `/putaway-tasks/${task.id}/complete`, { binId }));
      expect(done.status).toBe("done");
    }
    expect(await ok(get(keeper.headers, `/putaway-tasks?branchId=${dc.id}&status=open`))).toEqual(
      [],
    );
    expect((await ok(get(keeper.headers, `/bins/${binIds["A-01"]}`))).usedMilli).toBe(100_000);
    expect((await ok(get(keeper.headers, `/bins/${binIds["A-02"]}`))).usedMilli).toBe(50_000);

    // ---------------------------------------------------------------------------------------
    // 3. Two stores ask the DC for stock (WMS-04); the DC approves both.
    const want = {
      [north.id]: { [rice.variantId]: 30_000, [oil.variantId]: 10_000 },
      [south.id]: { [rice.variantId]: 20_000, [oil.variantId]: 12_000 },
    };
    const transferIds: string[] = [];
    for (const [store, manager] of [
      [north, northManager],
      [south, southManager],
    ] as const) {
      const requestId = newId();
      const asked = want[store.id] ?? {};
      const drafted = await ok(
        post(manager.headers, "/replenishments", {
          id: requestId,
          fromBranchId: dc.id,
          lines: Object.entries(asked).map(([variantId, requestedMilli]) => ({
            variantId,
            requestedMilli,
          })),
        }),
        201,
      );
      expect(drafted).toMatchObject({ fromBranch: { id: dc.id }, toBranch: { id: store.id } });
      await ok(post(manager.headers, `/replenishments/${requestId}/submit`));
      const approved = await ok(
        post(keeper.headers, `/replenishments/${requestId}/approve`, {
          lines: (drafted.lines as { id: string; variant: { id: string } }[]).map((line) => ({
            itemId: line.id,
            approvedMilli: asked[line.variant.id] ?? 0,
          })),
        }),
      );
      expect(approved).toMatchObject({ status: "approved", transfer: { status: "requested" } });
      transferIds.push(approved.transfer.id);
    }

    // One pick wave covering both transfers (WMS-05, D-132), scan-confirmed bin and product.
    const wave = (await ok(
      post(keeper.headers, "/pick-lists", { transferIds, assignedTo: keeper.id }),
      201,
    )) as PickList[];
    expect(wave).toHaveLength(2);
    const [firstList, secondList] = wave;
    expect(firstList?.waveNo).not.toBeNull();
    expect(secondList?.waveNo).toBe(firstList?.waveNo);
    for (const list of wave) {
      for (const line of list.lines) {
        expect(line.bin?.code).toBe(line.variant.id === rice.variantId ? "A-01" : "A-02");
        await ok(
          post(keeper.headers, `/pick-lists/${list.id}/lines/${line.id}/pick`, {
            pickedMilli: line.qtyMilli,
            binCode: line.bin?.code,
            productCode: skuOf(line.variant.id),
          }),
        );
      }
      expect((await ok(post(keeper.headers, `/pick-lists/${list.id}/complete`))).status).toBe(
        "picked",
      );
      expect((await ok(post(keeper.headers, `/pick-lists/${list.id}/pack`))).status).toBe("packed");
    }
    // Picked units left the bins at once.
    expect((await ok(get(keeper.headers, `/bins/${binIds["A-01"]}`))).usedMilli).toBe(50_000);
    expect((await ok(get(keeper.headers, `/bins/${binIds["A-02"]}`))).usedMilli).toBe(28_000);

    // Shipments on one van (WMS-06), received at each store (WMS-07).
    const van = await ok(
      post(keeper.headers, "/vehicles", {
        id: newId(),
        regNo: `DHAKA METRO-${newId().slice(-4)}`,
        type: "van",
        branchId: dc.id,
      }),
      201,
    );
    for (const [store, manager] of [
      [north, northManager],
      [south, southManager],
    ] as const) {
      const transferId = wave.find((list) => list.transfer?.toBranch.id === store.id)?.transfer?.id;
      if (!transferId) throw new Error("no transfer for the store");
      const shipmentId = newId();
      await ok(post(keeper.headers, "/shipments", { id: shipmentId, transferId }), 201);
      const sent = await ok(
        post(keeper.headers, `/shipments/${shipmentId}/dispatch`, {
          vehicleId: van.id,
          driverName: "Rahim",
          driverPhone: "01711000000",
        }),
      );
      expect(sent.status).toBe("dispatched");
      expect(sent.gatePassNo).toMatch(/^GP/);
      const shipped = sent.lines as ShipmentLine[];
      for (const line of shipped) {
        expect(line.dispatchedMilli).toBe(want[store.id]?.[line.variant.id]);
      }
      const received = await ok(
        post(manager.headers, `/shipments/${shipmentId}/receive`, {
          lines: shipped.map((line) => ({
            itemId: line.itemId,
            receivedMilli: line.dispatchedMilli,
          })),
        }),
      );
      expect(received.status).toBe("received");
    }
    // Stock went up at the stores, down at the DC; the landed average travelled with it.
    expect(await onHand(rice.variantId, dc.id)).toBe(50_000);
    expect(await onHand(oil.variantId, dc.id)).toBe(28_000);
    expect(await onHand(rice.variantId, north.id)).toBe(30_000);
    expect(await onHand(oil.variantId, north.id)).toBe(10_000);
    expect(await onHand(rice.variantId, south.id)).toBe(20_000);
    expect(await onHand(oil.variantId, south.id)).toBe(12_000);
    for (const store of [north, south]) {
      expect((await costOf(rice.variantId, store.id)).avgCostPaisa).toBe(10_100);
      expect((await costOf(oil.variantId, store.id)).avgCostPaisa).toBe(20_200);
    }

    // ---------------------------------------------------------------------------------------
    // 4. A supplier rebate (SRM-03/04, D-135): 1 % on the month's purchases, settled by debit note.
    const month = monthOf(today);
    const term = await ok(
      post(purchaser.headers, "/supplier-terms", {
        id: newId(),
        supplierId: supplier.id,
        type: "volume_rebate",
        name: "Monthly volume rebate",
        config: { period: "month", slabs: [{ fromPaisa: 0, rateBp: 100 }] },
        validFrom: month.from,
      }),
      201,
    );
    expect((await post(purchaser.headers, "/rebates/accrue", {})).status).toBe(403);
    const run = await ok(
      post(boss, "/rebates/accrue", {
        periodFrom: month.from,
        periodTo: month.to,
        supplierId: supplier.id,
      }),
      201,
    );
    const accrual = (
      run.accrued as { id: string; term: { id: string }; amountPaisa: number }[]
    ).find((row) => row.term.id === term.id);
    if (!accrual) throw new Error("no accrual");
    // ৳20,000 bought (landed cost is the transporter's): 1 % = ৳200.
    expect(accrual).toMatchObject({ basisPaisa: 2_000_000, amountPaisa: 20_000 });
    expect(await journal("rebate_accrual", accrual.id)).toEqual({
      rebates_receivable: 20_000,
      // D-159 (Q-SRM1): a volume rebate lowers the cost of sales.
      purchase_rebates: -20_000,
    });
    const settled = await ok(post(boss, `/rebates/${accrual.id}/settle`, { id: newId() }));
    expect(settled.accrual.outstandingPaisa).toBe(0);
    expect(settled.debitNote.number).toMatch(/^DBN/);
    expect(await journal("debit_note", settled.debitNote.id)).toEqual({
      accounts_payable: 20_000,
      rebates_receivable: -20_000,
    });
    expect(await supplierBalance(supplier.id)).toBe(2_000_000 - 20_000);

    // ---------------------------------------------------------------------------------------
    // 5. A month of payroll at the DC (HRM-06…08, D-145): one paid by bank, one in cash.
    const bankId = newId();
    await ok(
      post(boss, "/cash-accounts", {
        id: bankId,
        type: "bank",
        name: `DC current ${bankId.slice(-4)}`,
        branchId: dc.id,
        bankName: "Sonali Bank",
        accountNo: `77${bankId.slice(-8).replace(/\D/g, "3")}`,
        openingBalancePaisa: 10_000_000,
      }),
      201,
    );
    const safe = (
      (await ok(get(boss, `/cash-accounts?branchId=${dc.id}`))) as {
        id: string;
        type: string;
        branch: { id: string } | null;
      }[]
    ).find((row) => row.type === "safe" && row.branch?.id === dc.id);
    if (!safe) throw new Error("no safe at the DC");
    const toSafeId = newId();
    await ok(
      post(boss, "/cash-transfers", {
        id: toSafeId,
        fromAccountId: bankId,
        toAccountId: safe.id,
        amountPaisa: 1_500_000,
      }),
      201,
    );

    const period = addMonths(today, -1).slice(0, 7);
    const hire = async (name: string, extra: object, basic: number, houseRent: number) => {
      const id = newId();
      const joinedOn = addMonths(today, -24);
      await ok(
        post(hr.headers, "/employees", { id, name, branchId: dc.id, joinedOn, ...extra }),
        201,
      );
      await ok(
        post(hr.headers, `/employees/${id}/salary-structures`, {
          id: newId(),
          effectiveFrom: joinedOn,
          components: [
            { component: "basic", amountPaisa: basic },
            { component: "house_rent", amountPaisa: houseRent },
          ],
        }),
        201,
      );
      return id;
    };
    const karim = await hire(
      "Karim",
      { paymentMethod: "bank", bankName: "Sonali Bank", bankAccountNo: "0011223344556" },
      1_600_000,
      800_000,
    );
    const salma = await hire("Salma", {}, 1_000_000, 500_000);

    const runId = newId();
    const prepared = await ok(
      post(hr.headers, "/payroll-runs", { id: runId, period, branchId: dc.id }),
      201,
    );
    expect(prepared).toMatchObject({ status: "draft", employeeCount: 2 });
    const slips = prepared.payslips as Slip[];
    const slipOf = (employeeId: string) => {
      const slip = slips.find((row) => row.employee.id === employeeId);
      if (!slip) throw new Error("no payslip");
      return slip;
    };
    expect(slipOf(karim)).toMatchObject({ grossPaisa: 2_400_000, paymentMethod: "bank" });
    expect(slipOf(salma)).toMatchObject({ grossPaisa: 1_500_000, paymentMethod: "cash" });
    const karimNet = slipOf(karim).netPaisa;
    const salmaNet = slipOf(salma).netPaisa;
    expect(karimNet).toBeGreaterThan(0);
    expect(salmaNet).toBeGreaterThan(0);

    // HR prepares but may not approve; the owner approves and the run posts.
    expect((await post(hr.headers, `/payroll-runs/${runId}/approve`)).status).toBe(403);
    expect((await ok(post(boss, `/payroll-runs/${runId}/approve`))).status).toBe("approved");
    const runJournal = await journal("payroll_run", runId);
    expect(runJournal.salaries).toBe(3_900_000);
    expect(runJournal.salaries_payable).toBe(-(karimNet + salmaNet));
    expect(Object.values(runJournal).reduce((sum, value) => sum + value, 0)).toBe(0);

    // Bank wages need the worker's written consent (HRM-18, D-153); cash wages do not.
    const refused = await post(second, `/payroll-runs/${runId}/payments`, {
      id: newId(),
      method: "bank",
      cashAccountId: bankId,
    });
    expect(refused.body.error.details).toMatchObject({
      rule: "DIGITAL_WAGE_CONSENT",
      employeeIds: [karim],
    });
    await ok(
      post(hr.headers, `/employees/${karim}/consents`, {
        id: newId(),
        kind: "digital_wage",
        grantedOn: addMonths(today, -24),
      }),
      201,
    );
    const bankBatch = newId();
    await ok(
      post(second, `/payroll-runs/${runId}/payments`, {
        id: bankBatch,
        method: "bank",
        cashAccountId: bankId,
        reference: "BEFTN-SAL",
      }),
    );
    const paid = await ok(
      post(second, `/payroll-runs/${runId}/payments`, {
        id: newId(),
        method: "cash",
        cashAccountId: safe.id,
      }),
    );
    expect(paid).toMatchObject({ status: "paid", paidCount: 2 });
    expect(await journal("payroll_payment", bankBatch)).toMatchObject({
      salaries_payable: karimNet,
    });

    // ---------------------------------------------------------------------------------------
    // 6. Bank reconciliation (FIN-03, D-140): the month's statement, matched and locked.
    const [y, m, d] = today.split("-");
    const printed = `${d}/${m}/${y}`;
    const taka = (amount: number) => (amount / 100).toFixed(2);
    let balance = 10_000_000;
    const row = (text: string, debit: number) => {
      balance -= debit;
      return `${printed},${text},,${taka(debit)},,${taka(balance)}`;
    };
    const csv = [
      "Date,Particulars,Cheque No,Debit,Credit,Balance",
      row("Cash withdrawal for wages", 1_500_000),
      row("BEFTN salary batch", karimNet),
      row("SMS and service charges", 5750),
    ].join("\n");
    const imported = await request(app)
      .post("/api/v1/bank-statements")
      .set(accountant.headers)
      .field("cashAccountId", bankId)
      .attach("file", Buffer.from(csv, "utf8"), {
        filename: "statement.csv",
        contentType: "text/csv",
      });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const statementId = imported.body.data.id as string;
    expect(imported.body.data).toMatchObject({
      openingPaisa: 10_000_000,
      closingPaisa: balance,
      counts: { unmatched: 3, matched: 0, ignored: 0 },
    });
    const auto = await ok(post(accountant.headers, `/bank-statements/${statementId}/auto-match`));
    expect(auto.matched).toBe(2);
    const [withdrawal, salaries, charges] = auto.statement.lines as {
      id: string;
      status: string;
      match: { sourceType: string } | null;
    }[];
    expect(withdrawal?.match?.sourceType).toBe("cash_transfer");
    expect(salaries?.match?.sourceType).toBe("payroll_payment");
    expect(charges?.status).toBe("unmatched");
    const [expenses] = await db
      .execute<{ id: string }>(sql`select id from accounts where system_key = 'general_expenses'`)
      .then((result) => result.rows);
    const booked = await ok(
      post(accountant.headers, `/bank-statements/${statementId}/lines/${charges?.id}/post`, {
        accountId: expenses?.id,
        memo: "Bank charges",
      }),
    );
    expect(booked.counts).toEqual({ unmatched: 0, matched: 3, ignored: 0 });
    const report = await ok(
      get(accountant.headers, `/bank-statements/${statementId}/reconciliation`),
    );
    expect(report).toMatchObject({
      bookBalancePaisa: balance,
      statementClosingPaisa: balance,
      unmatchedPaisa: 0,
      startDifferencePaisa: 0,
      differencePaisa: 0,
    });
    const reconciled = await ok(
      post(accountant.headers, `/bank-statements/${statementId}/reconcile`),
    );
    expect(reconciled.reconciledAt).not.toBeNull();

    // ---------------------------------------------------------------------------------------
    // 7. The books: every entry balances in each branch; the trial balance balances for the
    // business and for each branch; stock valuation equals the inventory account; nothing is
    // left in transit; cached stock equals its movements.
    const unbalanced = await db.execute<{ id: string }>(
      sql`select journal_entry_id as id from journal_lines
          group by journal_entry_id, branch_id
          having sum(debit_paisa) <> sum(credit_paisa)`,
    );
    expect(unbalanced.rows).toEqual([]);
    for (const query of [{}, { branchId: dc.id }, { branchId: north.id }, { branchId: south.id }]) {
      const tb = await ok(get(owner.headers, "/accounts/trial-balance").query(query));
      expect(tb.totalDebitPaisa, JSON.stringify(query)).toBe(tb.totalCreditPaisa);
    }
    for (const [branchId, qty] of [
      [dc.id, 78_000],
      [north.id, 40_000],
      [south.id, 32_000],
    ] as const) {
      const valued = await ok(
        get(owner.headers, "/reports/stock_valuation").query({ branchId, asOf: today }),
      );
      expect(valued.totals.qty).toBe(qty);
      expect(valued.totals.value).toBe(await inventoryAccount(branchId));
    }
    // DC: 50 rice at ৳101 + 28 oil at ৳202; stores at the same averages.
    expect(await inventoryAccount(dc.id)).toBe(50 * 10_100 + 28 * 20_200);
    expect(await inventoryAccount(north.id)).toBe(30 * 10_100 + 10 * 20_200);
    expect(await inventoryAccount(south.id)).toBe(20 * 10_100 + 12 * 20_200);
    const [transit] = await db
      .execute<{ balance: string }>(
        sql`select coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
            from journal_lines l join accounts a on a.id = l.account_id
            join journal_entries e on e.id = l.journal_entry_id
            where a.system_key = 'inventory' and l.branch_id is null
              and e.source_id in (${sql.join(
                transferIds.map((id) => sql`${id}`),
                sql`, `,
              )})`,
      )
      .then((result) => result.rows);
    expect(Number(transit?.balance)).toBe(0);
    await expectLevelsMatchMovements(rice.variantId, oil.variantId);
  });
});
