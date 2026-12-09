import { businessDateOf } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, employees, salaryComponents, salaryStructures } from "../../db/schema";
import { sealLegacyColumns } from "../../db/seal-legacy";
import { newId } from "../../lib/ids";
import { app, scene } from "../purchasing/test-support";
import { openLocation, sealLocation } from "./sensitive";

const ACCOUNT = "0123456789012";
const WALLET = "01712345678";

describe("Sensitive HR columns sealed at rest (06 §12a, D-232)", () => {
  it("stores bank and wallet numbers and salary amounts sealed, and reads them back", async () => {
    const { owner, branch } = await scene();
    const today = businessDateOf(new Date());
    const id = newId();
    const created = await request(app).post("/api/v1/employees").set(owner.headers).send({
      id,
      name: "Sealed Person",
      phone: "01712340000",
      branchId: branch.id,
      joinedOn: today,
      paymentMethod: "bank",
      bankName: "Sonali Bank",
      bankAccountNo: ACCOUNT,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.bankAccountNo).toBe(ACCOUNT);

    const switched = await request(app)
      .patch(`/api/v1/employees/${id}`)
      .set(owner.headers)
      .send({ paymentMethod: "mfs", mfsProvider: "bKash", mfsNumber: WALLET });
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect(switched.body.data).toMatchObject({ bankAccountNo: ACCOUNT, mfsNumber: WALLET });

    const [raw] = await db.select().from(employees).where(eq(employees.id, id));
    expect(raw?.legacyBankAccountNo).toBeNull();
    expect(raw?.legacyMfsNumber).toBeNull();
    expect(raw?.bankAccountNoEnc).toEqual(expect.any(String));
    expect(JSON.stringify(raw)).not.toContain(ACCOUNT);
    expect(JSON.stringify(raw)).not.toContain(WALLET);

    const structureId = newId();
    const salary = await request(app)
      .post(`/api/v1/employees/${id}/salary-structures`)
      .set(owner.headers)
      .send({
        id: structureId,
        effectiveFrom: today,
        components: [
          { component: "basic", amountPaisa: 1_234_567 },
          { component: "house_rent", amountPaisa: 617_283 },
        ],
      });
    expect(salary.status, JSON.stringify(salary.body)).toBe(201);
    expect(salary.body.data[0]).toMatchObject({ grossPaisa: 1_851_850 });
    const lines = await db
      .select()
      .from(salaryComponents)
      .where(eq(salaryComponents.structureId, structureId));
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.legacyAmountPaisa === null)).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("1234567");
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.entityId, structureId));
    expect(JSON.stringify(entry?.after)).not.toContain("1851850");
  });

  it("seals values written before migration 0168 and keeps reading them", async () => {
    const { owner, branch } = await scene();
    const today = businessDateOf(new Date());
    const id = newId();
    await request(app).post("/api/v1/employees").set(owner.headers).send({
      id,
      name: "Legacy Person",
      phone: "01712340001",
      branchId: branch.id,
      joinedOn: today,
      paymentMethod: "bank",
      bankName: "Sonali Bank",
      bankAccountNo: ACCOUNT,
    });
    const structureId = newId();
    await request(app)
      .post(`/api/v1/employees/${id}/salary-structures`)
      .set(owner.headers)
      .send({
        id: structureId,
        effectiveFrom: today,
        components: [{ component: "basic", amountPaisa: 900_000 }],
      });
    // Put the row back the way a pre-0168 database held it.
    await db
      .update(employees)
      .set({ bankAccountNoEnc: null, legacyBankAccountNo: "9988776655" })
      .where(eq(employees.id, id));
    await db.execute(
      sql`update salary_components set amount_enc = null, amount_paisa = 800000 where structure_id = ${structureId}`,
    );

    const before = await request(app).get(`/api/v1/employees/${id}`).set(owner.headers);
    expect(before.body.data.bankAccountNo).toBe("9988776655");
    expect(before.body.data.currentSalary).toMatchObject({ grossPaisa: 800_000 });

    const counts = await sealLegacyColumns(db);
    expect(counts.employees).toBeGreaterThanOrEqual(1);
    expect(counts.salaryComponents).toBeGreaterThanOrEqual(1);
    const [raw] = await db.select().from(employees).where(eq(employees.id, id));
    expect(raw?.legacyBankAccountNo).toBeNull();
    expect(raw?.bankAccountNoEnc).toEqual(expect.any(String));
    const [structure] = await db
      .select({ id: salaryStructures.id })
      .from(salaryStructures)
      .where(eq(salaryStructures.id, structureId));
    expect(structure).toBeDefined();
    const [line] = await db
      .select()
      .from(salaryComponents)
      .where(eq(salaryComponents.structureId, structureId));
    expect(line?.legacyAmountPaisa).toBeNull();

    const after = await request(app).get(`/api/v1/employees/${id}`).set(owner.headers);
    expect(after.body.data.bankAccountNo).toBe("9988776655");
    expect(after.body.data.currentSalary).toMatchObject({ grossPaisa: 800_000 });
  });

  it("seals a clock position and opens it again", () => {
    const sealed = sealLocation(23.810331, 90.412521);
    expect(sealed.locationEnc).not.toContain("23.81");
    expect(
      openLocation({ locationEnc: sealed.locationEnc ?? null, legacyLat: null, legacyLng: null }),
    ).toEqual({
      lat: 23.810331,
      lng: 90.412521,
    });
    expect(
      openLocation({ locationEnc: null, legacyLat: "23.800000", legacyLng: "90.400000" }),
    ).toEqual({
      lat: 23.8,
      lng: 90.4,
    });
    expect(sealLocation(undefined, 90.4)).toEqual({});
  });
});
