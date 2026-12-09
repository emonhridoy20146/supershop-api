import { businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { locations, notifications, tasks } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct } from "../../test/builders";
import { app, crmScene } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { checkSilent } from "./shelf-cameras.service";

const send = (method: "post" | "put" | "patch", headers: Headers, path: string, body: object) =>
  request(app)[method](`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function world() {
  const scene = await crmScene();
  const tag = newId().slice(-6);
  const stamp = String(Date.now());
  const category = await buildCategory(db, { name: `Camera ${tag}` });
  const soapBarcode = `87${stamp}`.slice(0, 13);
  const soap = await buildProduct(db, {
    name: `Soap ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 1_500, barcode: soapBarcode },
  });
  const salt = await buildProduct(db, {
    name: `Salt ${tag}`,
    categoryId: category.id,
    variant: { pricePaisa: 4_000, barcode: `86${stamp}`.slice(0, 13) },
  });
  await openStock(app, scene.owner.headers, [
    { variantId: soap.variant.id, qtyMilli: 30_000, unitCostPaisa: 1_000 },
  ]);
  const [location] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(and(eq(locations.branchId, scene.branch.id), eq(locations.isDefault, true)));
  const fixtureId = newId();
  await send("post", scene.owner.headers, "/planogram/fixtures", {
    id: fixtureId,
    branchId: scene.branch.id,
    code: `cam-${tag}`,
    name: "Aisle 3 gondola",
    kind: "gondola",
    aisle: "3",
    bays: 2,
    shelvesPerBay: 3,
    locationId: location?.id ?? null,
  }).expect(201);
  await send("put", scene.owner.headers, `/planogram/fixtures/${fixtureId}/positions`, {
    positions: [
      { bay: 1, shelf: 1, position: 1, variantId: soap.variant.id, facings: 2, depth: 3 },
      { bay: 1, shelf: 1, position: 2, variantId: salt.variant.id, facings: 1, depth: 3 },
    ],
  }).expect(200);
  return { ...scene, tag, soap, salt, soapBarcode, fixtureId };
}

const minutesAfter = (start: Date, minutes: number) =>
  new Date(start.getTime() + minutes * 60_000).toISOString();

describe("shelf camera pilot (INT-17)", () => {
  it("judges captures against the planogram and till, opens a task and clears what is fixed", async () => {
    const w = await world();
    const cameraId = newId();
    const camera = {
      id: cameraId,
      branchId: w.branch.id,
      code: "cam-1",
      name: "Aisle 3",
      vendor: "Pilot vendor",
      fixtureId: w.fixtureId,
      bays: [1],
    };
    await send("put", w.owner.headers, "/settings/inventory.shelfCameraPilotBranchId", {
      value: null,
    }).expect(200);
    const notPilot = await send("post", w.owner.headers, "/shelf-cameras", camera);
    expect(notPilot.status).toBe(422);
    expect(notPilot.body.error.details.rule).toBe("SHELF_CAMERA_NOT_PILOT");
    await send("put", w.owner.headers, "/settings/inventory.shelfCameraPilotBranchId", {
      value: w.branch.id,
    }).expect(200);
    const tooManyBays = await send("post", w.owner.headers, "/shelf-cameras", {
      ...camera,
      bays: [3],
    });
    expect(tooManyBays.status).toBe(400);
    const made = await send("post", w.owner.headers, "/shelf-cameras", camera);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ code: "CAM-1", inPilot: true, openFindings: 0 });

    const issued = await send("post", w.owner.headers, "/api-keys", {
      id: newId(),
      name: `Shelf camera ${w.tag}`,
      scopes: ["shelf_camera.report"],
      expiresInDays: 30,
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const key = bearer(issued.body.data.key as string);
    const start = new Date(Date.now() - 60 * 60_000);
    const firstCapture = {
      id: newId(),
      capturedAt: start.toISOString(),
      imageRef: "pilot://captures/1.jpg",
      slots: [
        // Soap: one facing of two, label says ৳14 while the till charges ৳15.
        {
          bay: 1,
          shelf: 1,
          position: 1,
          barcode: w.soapBarcode,
          facings: 1,
          labelSeen: true,
          labelPricePaisa: 1_400,
          confidenceBp: 9_500,
        },
        // Salt: empty and unlabelled.
        { bay: 1, shelf: 1, position: 2, facings: 0, labelSeen: false },
        // Something the planogram does not plan, and the catalog does not know.
        { bay: 1, shelf: 1, position: 3, sku: `NOPE-${w.tag}`, facings: 1, labelSeen: false },
        // Too blurred to judge.
        { bay: 1, shelf: 2, position: 1, facings: 0, labelSeen: false, confidenceBp: 2_000 },
      ],
    };
    const first = await request(app)
      .post(`/api/v1/shelf-cameras/${cameraId}/captures`)
      .set(key)
      .send(firstCapture);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      plannedSlots: 2,
      checkedSlots: 2,
      onShelfSlots: 1,
      osaBp: 5_000,
      newFindings: 5,
      clearedFindings: 0,
      findings: {
        gap: 1,
        low_facings: 1,
        misplaced: 1,
        unknown_item: 0,
        label_missing: 1,
        price_mismatch: 1,
      },
    });
    const taskId = first.body.data.taskId as string;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    // The task points back at its capture, so the task page can link to it (D-227).
    expect(task).toMatchObject({
      source: "shelf_camera",
      priority: "urgent",
      refType: "shelf_capture",
      refId: first.body.data.id,
    });
    expect(task?.checklist).toHaveLength(5);
    expect(task?.checklist.map((item) => item.label).join("\n")).toContain("till charges");

    const repeat = await request(app)
      .post(`/api/v1/shelf-cameras/${cameraId}/captures`)
      .set(key)
      .send(firstCapture);
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.taskId).toBe(taskId);

    const open = await get(w.owner.headers, `/shelf-cameras/findings?cameraId=${cameraId}`);
    expect(open.body.meta.total).toBe(5);
    const gap = open.body.data.find((finding: { kind: string }) => finding.kind === "gap");
    expect(gap).toMatchObject({
      expected: { id: w.salt.variant.id },
      onHandMilli: 0,
      taskId,
    });
    const mismatch = open.body.data.find(
      (finding: { kind: string }) => finding.kind === "price_mismatch",
    );
    expect(mismatch).toMatchObject({ labelPricePaisa: 1_400, tillPricePaisa: 1_500 });
    const stranger = open.body.data.find(
      (finding: { kind: string }) => finding.kind === "misplaced",
    );
    expect(stranger).toMatchObject({ expected: null, seen: null, seenCode: `NOPE-${w.tag}` });

    // Ten minutes later the soap is faced up and relabelled; the stranger is gone.
    const second = await request(app)
      .post(`/api/v1/shelf-cameras/${cameraId}/captures`)
      .set(key)
      .send({
        id: newId(),
        capturedAt: minutesAfter(start, 10),
        slots: [
          {
            bay: 1,
            shelf: 1,
            position: 1,
            sku: w.soap.variant.sku,
            facings: 2,
            labelSeen: true,
            labelPricePaisa: 1_500,
          },
          { bay: 1, shelf: 1, position: 2, facings: 0, labelSeen: false },
          { bay: 1, shelf: 1, position: 3, facings: 0, labelSeen: false },
        ],
      });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.data).toMatchObject({
      newFindings: 0,
      clearedFindings: 3,
      taskId: null,
      osaBp: 5_000,
    });

    const left = await get(w.owner.headers, `/shelf-cameras/findings?cameraId=${cameraId}`);
    expect(left.body.data.map((finding: { kind: string }) => finding.kind).sort()).toEqual([
      "gap",
      "label_missing",
    ]);
    const label = left.body.data.find(
      (finding: { kind: string }) => finding.kind === "label_missing",
    );
    const noReason = await send(
      "post",
      w.owner.headers,
      `/shelf-cameras/findings/${label.id}/resolve`,
      { status: "dismissed" },
    );
    expect(noReason.status).toBe(400);
    const fixed = await send(
      "post",
      w.owner.headers,
      `/shelf-cameras/findings/${label.id}/resolve`,
      { status: "fixed", note: "Label printed and put up" },
    );
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(fixed.body.data).toMatchObject({ status: "fixed", resolvedBy: { id: w.owner.id } });
    const twice = await send(
      "post",
      w.owner.headers,
      `/shelf-cameras/findings/${label.id}/resolve`,
      { status: "fixed" },
    );
    expect(twice.status).toBe(422);
    expect(twice.body.error.details.rule).toBe("SHELF_FINDING_CLOSED");
    const cleared = await get(
      w.owner.headers,
      `/shelf-cameras/findings?cameraId=${cameraId}&status=cleared`,
    );
    expect(cleared.body.meta.total).toBe(3);

    const day = businessDateOf(start);
    const from = businessDateOf(new Date(start.getTime() - 24 * 3_600_000));
    const report = await get(
      w.owner.headers,
      `/shelf-cameras/report?branchId=${w.branch.id}&from=${from}&to=${day}`,
    );
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data).toMatchObject({
      captures: 2,
      osaBp: 5_000,
      priceMismatches: 1,
      outcomes: { open: 1, fixed: 1, cleared: 3, dismissed: 0 },
      medianMinutesToFix: 10,
    });

    const captures = await get(w.owner.headers, `/shelf-cameras/captures?cameraId=${cameraId}`);
    expect(captures.body.meta.total).toBe(2);
    const future = await request(app)
      .post(`/api/v1/shelf-cameras/${cameraId}/captures`)
      .set(key)
      .send({
        id: newId(),
        capturedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        slots: [{ bay: 1, shelf: 1, position: 2, facings: 0, labelSeen: false }],
      });
    expect(future.status).toBe(400);

    // Silent for longer than allowed: managers hear once.
    const later = new Date(Date.now() + 5 * 3_600_000);
    expect((await checkSilent(later)).told).toBeGreaterThanOrEqual(1);
    await checkSilent(later);
    const alerts = await db
      .select()
      .from(notifications)
      .where(
        and(eq(notifications.type, "shelf_camera.silent"), eq(notifications.branchId, w.branch.id)),
      );
    expect(alerts).toHaveLength(1);
    expect((await get(w.cashier.headers, "/shelf-cameras")).status).toBe(403);
    const keyList = await request(app).get("/api/v1/shelf-cameras").set(key);
    expect(keyList.status).toBe(403);
  });
});
