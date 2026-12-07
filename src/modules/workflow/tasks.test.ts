import { addBusinessDays, businessDateOf, type Permission } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, notifications, taskTemplates, tasks } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildRole, systemRole } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { actor, app, scene, staff, type Headers } from "../purchasing/test-support";
import { generateFor } from "./tasks.service";

const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);

beforeEach(() => {
  resetRateLimits();
});

const WORKER: readonly Permission[] = ["task.view"];

async function taskScene() {
  const base = await scene();
  // Tests of one file share the database: earlier scenes' checklists step aside.
  await db.update(taskTemplates).set({ isActive: false });
  const crewRole = await buildRole(db, { permissions: WORKER });
  const crew = await actor({ roles: [crewRole], branchIds: [base.branch.id] }, base.branch.id);
  const other = await staff(base.branch.id, WORKER);
  const manager = await staff(base.branch.id, [
    "task.view",
    "task.manage",
    "po.view",
    "supplier.view",
  ]);
  return { ...base, crewRole, crew, other, manager };
}

async function createTask(headers: Headers, body: object) {
  const id = newId();
  const res = await post(headers, "/tasks", { id, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; checklist: { id: string; required: boolean }[] };
}

describe("tasks and checklists (WFL-05)", () => {
  it("lets the assignee work through a checklist; required items gate completion", async () => {
    const { branch, manager, crew, other } = await taskScene();
    const task = await createTask(manager.headers, {
      branchId: branch.id,
      title: "Clean the freezer",
      priority: "high",
      dueAt: new Date(Date.now() - 60_000).toISOString(),
      assignedToUserId: crew.user.id,
      checklist: [
        { label: "Empty it", required: true },
        { label: "Wipe the seals", required: false },
      ],
    });
    const [notice] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, crew.user.id));
    expect(notice?.type).toBe("workflow.task");

    // Not the assignee: cannot tick or complete.
    const [required, optional] = task.checklist;
    expect(required && optional).toBeTruthy();
    const foreign = await post(other.headers, `/tasks/${task.id}/items/${required?.id ?? ""}`, {
      done: true,
    });
    expect(foreign.status).toBe(403);

    const early = await post(crew.headers, `/tasks/${task.id}/actions`, { action: "complete" });
    expect(early.status).toBe(400);

    const ticked = await post(crew.headers, `/tasks/${task.id}/items/${required?.id ?? ""}`, {
      done: true,
      note: "Moved stock to the chiller",
    });
    expect(ticked.status, JSON.stringify(ticked.body)).toBe(200);
    expect(ticked.body.data).toMatchObject({
      status: "in_progress",
      progress: { done: 1, total: 2 },
    });
    expect(ticked.body.data.checklist[0].doneBy.id).toBe(crew.user.id);

    const mine = await get(crew.headers, "/tasks?mine=true&overdue=true");
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([task.id]);

    const done = await post(crew.headers, `/tasks/${task.id}/actions`, { action: "complete" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({ status: "done", late: true, overdue: false });

    // Reopening is for managers only.
    expect(
      (await post(crew.headers, `/tasks/${task.id}/actions`, { action: "reopen" })).status,
    ).toBe(403);
    const reopened = await post(manager.headers, `/tasks/${task.id}/actions`, {
      action: "reopen",
      note: "Seals still dirty",
    });
    expect(reopened.body.data.status).toBe("open");
    const trail = await db.select().from(auditLog).where(eq(auditLog.entityId, task.id));
    expect(trail.map((row) => row.action).sort()).toEqual(
      ["task.completed", "task.created", "task.item_checked", "task.reopened"].sort(),
    );
  });

  it("gives role tasks to every holder of the role, and checks assignees and links", async () => {
    const { branch, manager, crew, crewRole, other, owner, supplier } = await taskScene();
    const task = await createTask(manager.headers, {
      branchId: branch.id,
      title: "Count the cigarettes",
      assignedToRoleId: crewRole.id,
    });
    expect(
      (await post(crew.headers, `/tasks/${task.id}/actions`, { action: "start" })).status,
    ).toBe(200);
    expect(
      (await post(other.headers, `/tasks/${task.id}/actions`, { action: "complete" })).status,
    ).toBe(403);

    // A person with no task access cannot be given a task.
    const outsider = await staff(branch.id, ["po.view"]);
    const refused = await post(manager.headers, "/tasks", {
      id: newId(),
      branchId: branch.id,
      title: "Nope",
      assignedToUserId: outsider.user.id,
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details[0].path).toBe("assignedToUserId");

    // A task about a purchase order the manager can read.
    const orderId = newId();
    const variant = await insertTestVariant(db, { pricePaisa: 10_000 });
    const order = await post(owner.headers, "/purchase-orders", {
      id: orderId,
      supplierId: supplier.id,
      lines: [{ variantId: variant.variantId, qtyMilli: 1000, costPaisa: 5_000 }],
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const linked = await createTask(manager.headers, {
      branchId: branch.id,
      title: "Chase the supplier",
      refType: "purchase_order",
      refId: orderId,
    });
    const byRef = await get(manager.headers, `/tasks?refType=purchase_order&refId=${orderId}`);
    expect(byRef.body.data.map((row: { id: string }) => row.id)).toEqual([linked.id]);
    const unknown = await post(manager.headers, "/tasks", {
      id: newId(),
      branchId: branch.id,
      title: "Ghost",
      refType: "purchase_order",
      refId: newId(),
    });
    expect(unknown.status).toBe(404);

    // Same id again is idempotent.
    const again = await post(manager.headers, "/tasks", {
      id: linked.id,
      branchId: branch.id,
      title: "Chase the supplier",
      refType: "purchase_order",
      refId: orderId,
    });
    expect(again.status).toBe(200);
  });

  it("generates recurring checklists and shelf-label tasks once per branch and day", async () => {
    const { branch, owner, manager } = await taskScene();
    const inventory = await systemRole(db, "inventory");
    const created = await post(owner.headers, "/task-templates", {
      id: newId(),
      name: "Opening",
      title: "Opening checklist",
      recurrence: "daily",
      dueTime: "09:30",
      branchIds: [branch.id],
      assignedToRoleId: inventory.id,
      checklist: [
        { label: "Lights and AC on", required: true },
        { label: "Cash float counted", required: true },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const weekly = await post(owner.headers, "/task-templates", {
      id: newId(),
      name: "Bad weekly",
      title: "x",
      recurrence: "weekly",
      dueTime: "09:30",
      checklist: [{ label: "x", required: true }],
    });
    expect(weekly.status).toBe(400);

    const day = businessDateOf(new Date());
    const variant = await insertTestVariant(db, { pricePaisa: 12_500 });
    await db.execute(sql`
      insert into price_changes (id, variant_id, branch_id, old_price_paisa, new_price_paisa,
        effective_at, status, applied_at)
      values (${newId()}, ${variant.variantId}, ${branch.id}, 12000, 12500,
        ${new Date(`${addBusinessDays(day, -1)}T08:00:00+06:00`)}, 'applied',
        ${new Date(`${addBusinessDays(day, -1)}T08:00:00+06:00`)})`);

    const first = await generateFor(day);
    expect(first.created).toBeGreaterThanOrEqual(2);
    const again = await generateFor(day);
    expect(again.created).toBe(0);

    const rows = await db.select().from(tasks).where(eq(tasks.branchId, branch.id));
    const opening = rows.find((row) => row.source === "template");
    expect(opening?.checklist.map((item) => item.label)).toEqual([
      "Lights and AC on",
      "Cash float counted",
    ]);
    expect(opening?.dueAt?.toISOString()).toBe(new Date(`${day}T09:30:00+06:00`).toISOString());
    const labels = rows.find((row) => row.source === "price_change");
    expect(labels?.checklist[0]?.label).toContain("৳125.00");
    expect(labels?.assignedToRoleId).toBe(inventory.id);

    const report = await get(
      manager.headers,
      `/tasks/completion?from=${day}&to=${day}&branchId=${branch.id}`,
    );
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data[0]).toMatchObject({ total: rows.length, done: 0, completionBp: 0 });
    expect((await get(manager.headers, "/task-templates")).status).toBe(200);
    const { crew } = await taskScene();
    expect((await get(crew.headers, "/task-templates")).status).toBe(403);
  });
});

describe("comments, mentions and activity on documents (WFL-06)", () => {
  it("adds comments with mentions people can read, and merges them into the activity", async () => {
    const { branch, owner, supplier, manager, crew } = await taskScene();
    const orderId = newId();
    const variant = await insertTestVariant(db, { pricePaisa: 10_000 });
    expect(
      (
        await post(owner.headers, "/purchase-orders", {
          id: orderId,
          supplierId: supplier.id,
          lines: [{ variantId: variant.variantId, qtyMilli: 1000, costPaisa: 5_000 }],
        })
      ).status,
    ).toBe(201);

    // crew cannot see purchase orders: not mentionable, and the document does not exist for them.
    const blocked = await post(owner.headers, "/comments", {
      id: newId(),
      refType: "purchase_order",
      refId: orderId,
      body: "@crew look",
      mentionUserIds: [crew.user.id],
    });
    expect(blocked.status).toBe(400);
    expect(
      (await get(crew.headers, `/comments?refType=purchase_order&refId=${orderId}`)).status,
    ).toBe(404);

    const commentId = newId();
    const added = await post(owner.headers, "/comments", {
      id: commentId,
      refType: "purchase_order",
      refId: orderId,
      body: "Please confirm the delivery date",
      mentionUserIds: [manager.user.id],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const [mention] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, manager.user.id));
    expect(mention).toMatchObject({
      type: "workflow.mention",
      link: `/activity/purchase_order/${orderId}`,
    });

    const activity = await get(manager.headers, `/documents/purchase_order/${orderId}/activity`);
    expect(activity.status, JSON.stringify(activity.body)).toBe(200);
    const kinds = activity.body.data.map((row: { kind: string }) => row.kind);
    expect(kinds).toContain("comment");
    expect(kinds).toContain("audit");

    expect((await post(manager.headers, `/comments/${commentId}/remove`)).status).toBe(403);
    const removed = await post(owner.headers, `/comments/${commentId}/remove`);
    expect(removed.status).toBe(200);
    expect(removed.body.data).toMatchObject({ body: null });
    expect(branch.id).toBeTruthy();
  });
});
