import { addBusinessDays, businessDateOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { actor, branchScene } from "../inventory/doc-test-helpers";
import { app } from "../purchasing/test-support";
import { statutoryValue } from "./statutory.service";

const today = businessDateOf(new Date());

describe("statutory parameters (ORG-14)", () => {
  it("keeps values by effective date, reads the one in force, and removes only future ones", async () => {
    const { owner } = await branchScene();
    const listed = await request(app).get("/api/v1/statutory-parameters").set(owner.headers);
    expect(listed.status).toBe(200);
    const tds = listed.body.data.find((row: { key: string }) => row.key === "tds.thresholdPaisa");
    expect(tds).toMatchObject({ group: "tds", kind: "paisa" });

    const key = "labour.casualLeaveDays";
    const before = await statutoryValue(key, today);
    const future = addBusinessDays(today, 400 + Math.floor(Math.random() * 300));
    const added = await request(app)
      .post("/api/v1/statutory-parameters")
      .set(owner.headers)
      .send({
        key,
        effectiveFrom: future,
        value: before + 2,
        source: "Labour (Amendment) Act, test",
      });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data.upcoming).toMatchObject({ effectiveFrom: future, value: before + 2 });
    expect(await statutoryValue(key, today)).toBe(before);
    expect(await statutoryValue(key, future)).toBe(before + 2);
    const duplicate = await request(app)
      .post("/api/v1/statutory-parameters")
      .set(owner.headers)
      .send({ key, effectiveFrom: future, value: 1, source: "x" });
    expect(duplicate.status).toBe(409);
    const outOfRange = await request(app)
      .post("/api/v1/statutory-parameters")
      .set(owner.headers)
      .send({ key: "vat.returnDueDay", effectiveFrom: future, value: 31, source: "x" });
    expect(outOfRange.status).toBe(400);

    const removed = await request(app)
      .delete(`/api/v1/statutory-parameters/values/${added.body.data.upcoming.id}`)
      .set(owner.headers);
    expect(removed.status).toBe(204);
    expect(await statutoryValue(key, future)).toBe(before);

    const cashier = await actor({ roles: ["cashier"] });
    expect(
      (await request(app).post("/api/v1/statutory-parameters").set(cashier.headers).send({}))
        .status,
    ).toBe(403);
  });
});
