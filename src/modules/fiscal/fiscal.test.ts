import { canonicalJson, sha256Hex } from "@supershop/shared";
import { generateKeyPairSync, verify } from "node:crypto";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildBranch,
  buildCategory,
  buildProduct,
  buildTerminal,
  TEST_PIN,
} from "../../test/builders";
import { app, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { submitDue } from "./fiscal.service";

const send = (method: "post" | "patch", headers: Headers, path: string, body: object) =>
  request(app)[method](`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/**
 * Four groups of four capital letters or digits joined by dashes.
 * Matches "7K2Q-0ZX1-ABCD-9999"; rejects "7k2q-0zx1", "ABCD-EFGH".
 * https://regex101.com/?regex=%5E%5B0-9A-Z%5D%7B4%7D(-%5B0-9A-Z%5D%7B4%7D)%7B3%7D%24&testString=7K2Q-0ZX1-ABCD-9999%0AABCD-EFGH
 */
const APPROVAL_CODE = /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/;

async function scene() {
  resetRateLimits();
  const branch = await buildBranch(db);
  const till = await buildTerminal(db, { branchId: branch.id });
  const desk = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const openShift = (who: { headers: Headers }, terminalId: string) =>
    request(app)
      .post("/api/v1/shifts")
      .set(who.headers)
      .send({ id: newId(), terminalId, openingFloatPaisa: 200_000 })
      .expect(201);
  await openShift(cashier, till.id);
  await openShift(manager, desk.id);
  const tag = newId().slice(-6);
  const category = await buildCategory(db, { name: `Fiscal ${tag}` });
  const tea = await buildProduct(db, {
    name: `Tea ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 25_000 },
  });
  await openStock(app, owner.headers, [
    { variantId: tea.variant.id, qtyMilli: 50_000, unitCostPaisa: 15_000 },
  ]);
  const customer = await newCustomer(owner.headers, { name: `Fiscal buyer ${tag}` });
  return { branch, till, owner, manager, cashier, tea, customer };
}

async function invoiceNoOf(headers: Headers, saleId: string): Promise<string> {
  return (await get(headers, `/sales/${saleId}`)).body.data.invoiceNo as string;
}

const register = (headers: Headers, body: object) =>
  send("post", headers, "/fiscal/devices", { id: newId(), ...body });

describe("fiscal devices (VAT-18, INT-09)", () => {
  it("signs at once on the server, queues for an SDC and takes its result", async () => {
    const w = await scene();
    const simulator = await register(w.owner.headers, {
      branchId: w.branch.id,
      mode: "simulator",
      name: "Training",
      serialNo: `SIM-${newId()}`,
    });
    expect(simulator.status, JSON.stringify(simulator.body)).toBe(201);
    const twin = await register(w.owner.headers, {
      branchId: w.branch.id,
      mode: "efd",
      name: "Second",
      serialNo: `EFD-${newId()}`,
    });
    expect(twin.status).toBe(409);
    expect((await register(w.manager.headers, { branchId: w.branch.id })).status).toBe(403);

    // Branch device, server-signed: the sale is fiscalised in its own transaction.
    const first = await sell(w.cashier.headers, w.customer, w.tea.variant.id, 1_000);
    const sale = await get(w.cashier.headers, `/sales/${first.id}`);
    expect(sale.body.data.fiscal).toMatchObject({ status: "signed" });
    expect(sale.body.data.fiscal.approvalCode).toMatch(APPROVAL_CODE);
    // The printed receipt carries the same stamp.
    const printed = await get(w.cashier.headers, `/sales/${first.id}/receipt`);
    expect(printed.body.data.fiscal).toMatchObject({
      status: "signed",
      approvalCode: sale.body.data.fiscal.approvalCode,
    });
    const list = await get(w.owner.headers, `/fiscal/receipts?branchId=${w.branch.id}`);
    expect(list.body.data).toHaveLength(1);
    const detail = await get(w.owner.headers, `/fiscal/receipts/${list.body.data[0].id}`);
    expect(detail.body.data.payload).toMatchObject({
      type: "sale",
      number: sale.body.data.invoiceNo,
      totalPaisa: sale.body.data.totals.totalPaisa,
    });
    expect(detail.body.data.payloadHash).toBe(sha256Hex(canonicalJson(detail.body.data.payload)));
    await expect(
      db.execute(
        sql`update fiscal_receipts set approval_code = 'X' where id = ${list.body.data[0].id}::uuid`,
      ),
    ).rejects.toThrow();

    // The counter's own SDC takes over from the branch device.
    const sdc = await register(w.owner.headers, {
      branchId: w.branch.id,
      terminalId: w.till.id,
      mode: "sdc",
      name: "Till SDC",
      serialNo: `SDC-${newId()}`,
    });
    expect(sdc.status, JSON.stringify(sdc.body)).toBe(201);
    const second = await sell(w.cashier.headers, w.customer, w.tea.variant.id, 2_000);
    const queue = await get(w.cashier.headers, `/fiscal/queue?deviceId=${sdc.body.data.id}`);
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    expect(queue.body.data).toHaveLength(1);
    const item = queue.body.data[0];
    expect(item.payload.number).toBe(await invoiceNoOf(w.cashier.headers, second.id));
    const signed = {
      outcome: "signed",
      payloadHash: item.payloadHash,
      approvalCode: "SDC1-0001",
      deviceRef: "SDC/42",
      signedPayload: "c2lnbmF0dXJl",
      signedAt: new Date().toISOString(),
    };
    const wrong = await send(
      "post",
      w.cashier.headers,
      `/fiscal/receipts/${item.receiptId}/result`,
      {
        ...signed,
        payloadHash: "0".repeat(64),
      },
    );
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details.rule).toBe("FISCAL_PAYLOAD_MISMATCH");
    const paperOut = await send(
      "post",
      w.cashier.headers,
      `/fiscal/receipts/${item.receiptId}/result`,
      { outcome: "failed", error: "Paper out" },
    );
    expect(paperOut.body.data).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: "Paper out",
    });
    const ok = await send(
      "post",
      w.cashier.headers,
      `/fiscal/receipts/${item.receiptId}/result`,
      signed,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: "signed", approvalCode: "SDC1-0001" });
    const again = await send(
      "post",
      w.cashier.headers,
      `/fiscal/receipts/${item.receiptId}/result`,
      signed,
    );
    expect(again.status).toBe(200);
    const stamped = await get(w.cashier.headers, `/sales/${second.id}`);
    expect(stamped.body.data.fiscal).toMatchObject({
      approvalCode: "SDC1-0001",
      deviceRef: "SDC/42",
    });

    const summary = await get(w.owner.headers, `/fiscal/summary?branchId=${w.branch.id}`);
    expect(summary.body.data).toMatchObject({ devices: 2, counts: { signed: 2, queued: 0 } });
  });

  it("signs with a registered PKI key, voids with a signed cancellation and retries failures", async () => {
    const w = await scene();
    const bad = await register(w.owner.headers, {
      branchId: w.branch.id,
      mode: "pki",
      name: "Signer",
      serialNo: `PKI-${newId()}`,
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----",
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.rule).toBe("FISCAL_KEY_INVALID");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pki = await register(w.owner.headers, {
      branchId: w.branch.id,
      mode: "pki",
      name: "Signer",
      serialNo: `PKI-${newId()}`,
      privateKeyPem: pem,
    });
    expect(pki.status, JSON.stringify(pki.body)).toBe(201);
    expect(pki.body.data).toMatchObject({ hasKey: true, mode: "pki" });
    expect(JSON.stringify(pki.body)).not.toContain("PRIVATE KEY");

    const sold = await sell(w.cashier.headers, w.customer, w.tea.variant.id, 1_000);
    const [receipt] = (await get(w.owner.headers, `/fiscal/receipts?branchId=${w.branch.id}`)).body
      .data;
    const detail = (await get(w.owner.headers, `/fiscal/receipts/${receipt.id}`)).body.data;
    expect(detail.status).toBe("signed");
    expect(
      verify(
        null,
        Buffer.from(canonicalJson(detail.payload), "utf8"),
        publicKey,
        Buffer.from(detail.signedPayload, "base64"),
      ),
    ).toBe(true);

    // A void of a fiscalised sale gets its own signed document.
    const override = await send("post", w.cashier.headers, "/overrides", {
      id: newId(),
      type: "void",
      approverId: w.manager.id,
      pin: TEST_PIN,
      reason: "Approved at the counter",
    });
    expect(override.status).toBe(201);
    const voided = await send("post", w.manager.headers, `/sales/${sold.id}/void`, {
      reason: "Wrong item",
      approvalId: override.body.data.id,
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    const voids = await get(
      w.owner.headers,
      `/fiscal/receipts?branchId=${w.branch.id}&docType=void`,
    );
    expect(voids.body.data).toEqual([
      expect.objectContaining({
        status: "signed",
        docNo: `${await invoiceNoOf(w.owner.headers, sold.id)}-V`,
      }),
    ]);
    const voidedSale = await get(w.owner.headers, `/sales/${sold.id}`);
    expect(voidedSale.body.data.voidFiscal).toMatchObject({ status: "signed" });
    expect(voidedSale.body.data.voidFiscal.approvalCode).toMatch(APPROVAL_CODE);

    // A key that cannot sign: the sale still goes through; the job retries, then it fails.
    await db.execute(
      sql`update fiscal_devices set key_enc = 'broken.key.value' where id = ${pki.body.data.id}::uuid`,
    );
    const later = await sell(w.cashier.headers, w.customer, w.tea.variant.id, 1_000);
    const pending = (
      await get(w.owner.headers, `/fiscal/receipts?branchId=${w.branch.id}&status=queued`)
    ).body.data;
    expect(pending).toEqual([
      expect.objectContaining({ docNo: await invoiceNoOf(w.owner.headers, later.id), attempts: 1 }),
    ]);
    await db.execute(
      sql`update fiscal_receipts set attempts = 6, next_attempt_at = now() - interval '1 minute'
        where id = ${pending[0].id}::uuid`,
    );
    await submitDue();
    const failed = (await get(w.owner.headers, `/fiscal/receipts/${pending[0].id}`)).body.data;
    expect(failed).toMatchObject({ status: "failed", attempts: 7 });

    // The key is replaced; sending the receipt again signs it at once.
    const rotated = await send(
      "post",
      w.owner.headers,
      `/fiscal/devices/${pki.body.data.id}/rotate-key`,
      {
        privateKeyPem: pem,
        reason: "Key file was damaged",
      },
    );
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    const retried = await send("post", w.owner.headers, `/fiscal/receipts/${pending[0].id}/retry`, {
      reason: "Key replaced",
    });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.data).toMatchObject({ status: "signed", attempts: 0 });

    const retired = await send("patch", w.owner.headers, `/fiscal/devices/${pki.body.data.id}`, {
      status: "retired",
      reason: "Replaced by an EFD",
    });
    expect(retired.body.data.status).toBe("retired");
    expect(
      (
        await register(w.owner.headers, {
          branchId: w.branch.id,
          mode: "efd",
          name: "EFD",
          serialNo: `EFD-${newId()}`,
        })
      ).status,
    ).toBe(201);
  });
});
