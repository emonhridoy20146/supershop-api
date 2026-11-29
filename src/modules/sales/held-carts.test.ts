import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildBranch, buildProduct, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const URL = "/api/v1/held-carts";

describe("held bills (POS-07)", () => {
  it("holds several bills on the counter, recalls one and keeps the shift open until they are gone", async () => {
    const branch = await buildBranch(db);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const other = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const { variant } = await buildProduct(db);
    const cart = { lines: [{ id: newId(), variantId: variant.id, qtyMilli: 2000 }] };
    expect(
      (
        await request(app)
          .post(URL)
          .set(cashier.headers)
          .send({ id: newId(), label: "Blue shirt", cart })
      ).body.error.details.rule,
    ).toBe("SHIFT_NOT_OPEN");
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 });
    const first = newId();
    const held = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id: first, label: "Blue shirt", cart });
    expect(held.status).toBe(201);
    expect(held.body.data).toMatchObject({
      id: first,
      label: "Blue shirt",
      lineCount: 1,
      terminal: { id: terminal.id },
      cart: { lines: [{ variantId: variant.id, qtyMilli: 2000 }], payments: [] },
    });
    const second = newId();
    await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id: second, label: "Rahima", cart })
      .expect(201);
    expect(
      (await request(app).get(URL).set(cashier.headers)).body.data.map((h: { id: string }) => h.id),
    ).toEqual([first, second]);

    const blocked = await request(app)
      .post(`/api/v1/shifts/${shift.body.data.id}/close`)
      .set(cashier.headers)
      .send({ denominations: {} });
    expect(blocked.body.error.details).toMatchObject({ rule: "HELD_CARTS_OPEN", heldCarts: 2 });
    // Another cashier's counter does not see them.
    expect(
      (await request(app).post(`${URL}/${first}/recall`).set(other.headers)).body.error.details
        .rule,
    ).toBe("SHIFT_NOT_OPEN");

    const recalled = await request(app).post(`${URL}/${first}/recall`).set(cashier.headers);
    expect(recalled.body.data.id).toBe(first);
    expect((await request(app).post(`${URL}/${first}/recall`).set(cashier.headers)).status).toBe(
      404,
    );
    expect((await request(app).delete(`${URL}/${second}`).set(cashier.headers)).status).toBe(204);
    expect(
      (
        await request(app)
          .post(`/api/v1/shifts/${shift.body.data.id}/close`)
          .set(cashier.headers)
          .send({ denominations: {} })
      ).status,
    ).toBe(200);
  });
});
