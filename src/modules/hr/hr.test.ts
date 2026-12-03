import { addMonths, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const patch = (headers: Headers, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");

describe("HR core (HRM-01, HRM-02)", () => {
  it("keeps departments, designations and the employee master with masked personal data", async () => {
    const { owner, branch } = await scene();
    const today = businessDateOf(new Date());
    const sales = newId();
    expect((await post(owner.headers, "/departments", { id: sales, name: "Sales" })).status).toBe(
      201,
    );
    expect((await post(owner.headers, "/departments", { id: newId(), name: "sales" })).status).toBe(
      400,
    );
    const cashier = newId();
    const designation = await post(owner.headers, "/designations", {
      id: cashier,
      name: "Cashier",
      grade: "G3",
    });
    expect(designation.body.data).toMatchObject({ name: "Cashier", grade: "G3", employeeCount: 0 });

    const id = newId();
    const body = {
      id,
      name: "Rahima Khatun",
      gender: "female",
      phone: "01712345678",
      nidNo: "1991234567890",
      emergencyContact: { name: "Karim", phone: "01812345678", relation: "Brother" },
      branchId: branch.id,
      departmentId: sales,
      designationId: cashier,
      userId: owner.user.id,
      joinedOn: today,
      paymentMethod: "bank",
      bankName: "Sonali Bank",
      bankAccountNo: "0123456789012",
    };
    expect(
      (
        await post(owner.headers, "/employees", {
          ...body,
          id: newId(),
          joinedOn: addMonths(today, 1),
        })
      ).status,
    ).toBe(400);
    const created = await post(owner.headers, "/employees", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      code: "E00001",
      nidNo: "1991234567890",
      bankAccountNo: "0123456789012",
      department: { id: sales },
      designation: { id: cashier, grade: "G3" },
      user: { id: owner.user.id },
      status: "active",
      currentSalary: null,
    });
    const twice = await post(owner.headers, "/employees", {
      ...body,
      id: newId(),
      name: "Someone else",
    });
    expect(twice.body.error.details[0]).toMatchObject({ path: "userId" });

    // A viewer sees the record with personal numbers masked, and no salary.
    const viewer = await staff(branch.id, ["employee.view"]);
    const seen = await get(viewer.headers, `/employees/${id}`);
    expect(seen.body.data).toMatchObject({ nidNo: "••••7890", bankAccountNo: "••••9012" });
    expect(seen.body.data).not.toHaveProperty("currentSalary");
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(JSON.stringify(entry?.after)).not.toContain("1991234567890");

    const updated = await patch(owner.headers, `/employees/${id}`, {
      status: "on_leave",
      ifUnmodifiedSince: created.body.data.updatedAt,
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const stale = await patch(owner.headers, `/employees/${id}`, {
      name: "R. Khatun",
      ifUnmodifiedSince: "2020-01-01T00:00:00.000Z",
    });
    expect(stale.status).toBe(409);
    const cash = await patch(owner.headers, `/employees/${id}`, { paymentMethod: "mfs" });
    expect(cash.status).toBe(400);
    const listed = await get(owner.headers, `/employees?status=on_leave&q=rahima`);
    expect(listed.body.meta.total).toBe(1);
    expect((await get(owner.headers, "/departments")).body.data[0].employeeCount).toBe(1);
    expect((await post(viewer.headers, "/employees", { ...body, id: newId() })).status).toBe(403);
  });

  it("keeps an employee's documents and salary structures from their dates", async () => {
    const { owner, branch } = await scene();
    const today = businessDateOf(new Date());
    const id = newId();
    await post(owner.headers, "/employees", {
      id,
      code: "e-77",
      name: "Jamal Uddin",
      branchId: branch.id,
      joinedOn: today,
    }).expect(201);

    const upload = await request(app)
      .post("/api/v1/files")
      .set(owner.headers)
      .field("purpose", "employee_document")
      .attach("file", PDF, { filename: "appointment.pdf", contentType: "application/pdf" });
    expect(upload.status, JSON.stringify(upload.body)).toBe(201);
    const documentId = newId();
    const added = await post(owner.headers, `/employees/${id}/documents`, {
      id: documentId,
      title: "Appointment letter",
      fileId: upload.body.data.id,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data[0]).toMatchObject({ title: "Appointment letter", expired: false });
    const viewer = await staff(branch.id, ["employee.view"]);
    const content = await get(viewer.headers, `/files/${upload.body.data.id}/content`);
    expect(content.status).toBe(200);
    const removed = await request(app)
      .delete(`/api/v1/employees/${id}/documents/${documentId}`)
      .set(owner.headers);
    expect(removed.body.data).toEqual([]);

    const salary = {
      id: newId(),
      effectiveFrom: today,
      components: [
        { component: "basic", amountPaisa: 1_500_000 },
        { component: "house_rent", amountPaisa: 750_000 },
        { component: "medical", amountPaisa: 75_000 },
        { component: "conveyance", amountPaisa: 50_000 },
        { component: "deduction", label: "Provident fund", amountPaisa: 25_000 },
      ],
    };
    const clerk = await staff(branch.id, ["employee.view", "salary.view"]);
    expect((await post(clerk.headers, `/employees/${id}/salary-structures`, salary)).status).toBe(
      403,
    );
    const set = await post(owner.headers, `/employees/${id}/salary-structures`, salary);
    expect(set.status, JSON.stringify(set.body)).toBe(201);
    expect(set.body.data[0]).toMatchObject({
      grossPaisa: 2_375_000,
      deductionsPaisa: 25_000,
      netPaisa: 2_350_000,
    });
    const sameDay = await post(owner.headers, `/employees/${id}/salary-structures`, {
      ...salary,
      id: newId(),
    });
    expect(sameDay.body.error.details[0]).toMatchObject({ path: "effectiveFrom" });
    await post(owner.headers, `/employees/${id}/salary-structures`, {
      id: newId(),
      effectiveFrom: addMonths(today, 1),
      components: [{ component: "basic", amountPaisa: 1_700_000 }],
    }).expect(201);
    const history = await get(clerk.headers, `/employees/${id}/salary-structures`);
    expect(history.body.data).toHaveLength(2);
    const employee = await get(clerk.headers, `/employees/${id}`);
    expect(employee.body.data).toMatchObject({
      code: "E-77",
      currentSalary: { netPaisa: 2_350_000 },
    });
  });
});
