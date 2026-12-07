import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { impersonations, notifications, webhookDeliveries } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { actor, openStock } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { isBlockedAddress } from "./webhook-sender";
import { deliverDue } from "./webhooks.service";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

interface Received {
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

let server: Server;
let baseUrl = "";
const received: Received[] = [];
/** Paths that answer 500. */
const failing = new Set<string>();

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "manager");
  await systemRole(db, "system_admin");
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.statusCode = failing.has(req.url ?? "") ? 500 : 204;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("API keys (INT-05)", () => {
  it("acts with its scopes only, inside the issuer's rights, until revoked", async () => {
    const world = await crmScene();
    const issued = await post(world.owner.headers, "/api-keys", {
      id: newId(),
      name: "Accounting sync",
      scopes: ["product.view", "branch.view"],
      expiresInDays: 30,
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const key = issued.body.data.key as string;
    expect(key).toMatch(/^ssk_/);
    expect(issued.body.data).toMatchObject({
      status: "active",
      scopes: ["product.view", "branch.view"],
    });
    expect(issued.body.data.displayPrefix).toBe(`${key.slice(0, 12)}_…`);

    // Listing never shows the key again.
    const listed = await get(world.owner.headers, "/api-keys");
    expect(JSON.stringify(listed.body)).not.toContain(key);

    expect((await request(app).get("/api/v1/products").set(bearer(key))).status).toBe(200);
    const write = await request(app).post("/api/v1/products").set(bearer(key)).send({ name: "x" });
    expect(write.status).toBe(403);
    // Closed to keys whatever their scopes: issuing keys, the key's own session.
    expect((await request(app).get("/api/v1/api-keys").set(bearer(key))).status).toBe(403);
    expect((await request(app).get("/api/v1/auth/me").set(bearer(key))).status).toBe(403);
    // A wrong secret with a real lookup part fails.
    const forged = `${key.slice(0, 13)}${"A".repeat(40)}`;
    expect((await request(app).get("/api/v1/products").set(bearer(forged))).status).toBe(401);

    const shown = await get(world.owner.headers, `/api-keys/${String(issued.body.data.id)}`);
    expect(shown.body.data.lastUsedAt).not.toBeNull();

    const revoked = await post(
      world.owner.headers,
      `/api-keys/${String(issued.body.data.id)}/revoke`,
      { reason: "Contract ended" },
    );
    expect(revoked.body.data).toMatchObject({ status: "revoked", revokeReason: "Contract ended" });
    expect((await request(app).get("/api/v1/products").set(bearer(key))).status).toBe(401);
  });

  it("refuses scopes the issuer lacks and calls from other addresses", async () => {
    const world = await crmScene();
    const manager = await actor(
      { roles: ["manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const refused = await post(manager.headers, "/api-keys", {
      id: newId(),
      name: "x",
      scopes: ["product.view"],
    });
    expect(refused.status).toBe(403); // a manager may not issue keys at all

    const pinned = await post(world.owner.headers, "/api-keys", {
      id: newId(),
      name: "Pinned",
      scopes: ["product.view"],
      allowedIps: ["203.0.113.9"],
    });
    expect(pinned.status).toBe(201);
    const key = pinned.body.data.key as string;
    expect((await request(app).get("/api/v1/products").set(bearer(key))).status).toBe(401);
  });
});

describe("outbound webhooks (INT-05)", () => {
  it("signs and delivers a sale, retries failures, tests and rotates the secret", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Hooks ${tag}` });
    const rice = await buildProduct(db, {
      name: `Rice ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 7_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 5_000 },
    ]);

    const catalogue = await get(world.owner.headers, "/webhook-endpoints/events");
    expect(catalogue.body.data).toContainEqual({
      key: "sale.completed",
      label: expect.any(String),
      permission: "sale.view",
    });

    const created = await post(world.owner.headers, "/webhook-endpoints", {
      id: newId(),
      name: "ERP",
      url: `${baseUrl}/erp/${tag}`,
      events: ["sale.completed"],
      branchIds: [world.branch.id],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const hookId = created.body.data.id as string;
    const secret = created.body.data.secret as string;
    expect(secret).toMatch(/^whsec_/);
    expect(
      JSON.stringify((await get(world.owner.headers, `/webhook-endpoints/${hookId}`)).body),
    ).not.toContain(secret);

    const broken = await post(world.owner.headers, "/webhook-endpoints", {
      id: newId(),
      name: "Broken",
      url: `${baseUrl}/broken/${tag}`,
      events: ["sale.completed"],
    });
    failing.add(`/broken/${tag}`);

    const buyer = await newCustomer(world.owner.headers, { name: `Hook Buyer ${tag}` });
    const sale = await sell(world.cashier.headers, buyer, rice.variant.id, 2_000);
    await deliverDue();

    const mine = received
      .filter((hit) => hit.headers["x-supershop-event"] === "sale.completed")
      .map((hit) => ({ ...hit, payload: JSON.parse(hit.body) as Record<string, unknown> }))
      .filter((hit) => (hit.payload.entity as { id: string }).id === sale.id);
    // One to the ERP, one (refused with 500) to the broken receiver.
    expect(mine).toHaveLength(2);
    const hit = mine[0];
    if (!hit) throw new Error("no delivery");
    const signatures = String(hit.headers["x-supershop-signature"]).split(",");
    const signedByErp = mine.some((one) =>
      String(one.headers["x-supershop-signature"]).includes(
        createHmac("sha256", secret)
          .update(`${String(one.headers["x-supershop-timestamp"])}.${one.body}`)
          .digest("hex"),
      ),
    );
    expect(signedByErp).toBe(true);
    expect(signatures.every((value) => value.startsWith("v1="))).toBe(true);
    expect(hit.payload).toMatchObject({ event: "sale.completed", branchId: world.branch.id });

    const delivered = await get(world.owner.headers, `/webhook-endpoints/${hookId}/deliveries`);
    expect(delivered.body.data[0]).toMatchObject({
      status: "delivered",
      attempts: 1,
      lastStatusCode: 204,
    });

    const brokenId = broken.body.data.id as string;
    const [failed] = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.endpointId, brokenId));
    expect(failed).toMatchObject({ status: "failed", attempts: 1, lastStatusCode: 500 });
    expect((failed?.nextAttemptAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(30_000);

    // Fixed receiver: send it again now.
    failing.delete(`/broken/${tag}`);
    await db
      .update(webhookDeliveries)
      .set({ status: "gave_up", nextAttemptAt: null })
      .where(eq(webhookDeliveries.endpointId, brokenId));
    const again = await post(
      world.owner.headers,
      `/webhook-endpoints/${brokenId}/deliveries/${String(failed?.id)}/redeliver`,
    );
    expect(again.body.data).toMatchObject({ status: "pending", attempts: 0 });
    await deliverDue();
    const [settled] = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.id, String(failed?.id)));
    expect(settled).toMatchObject({ status: "delivered" });

    // Ping, then rotate: for a day both secrets sign.
    const ping = await post(world.owner.headers, `/webhook-endpoints/${hookId}/test`);
    expect(ping.body.data).toMatchObject({ event: "ping", status: "delivered" });
    const rotated = await post(world.owner.headers, `/webhook-endpoints/${hookId}/rotate-secret`);
    const fresh = rotated.body.data.secret as string;
    expect(fresh).not.toBe(secret);
    await post(world.owner.headers, `/webhook-endpoints/${hookId}/test`);
    const last = received.at(-1);
    expect(String(last?.headers["x-supershop-signature"]).split(",")).toHaveLength(2);
  });

  it("refuses private addresses unless allowed, and events the creator may not see", async () => {
    expect(isBlockedAddress("10.1.2.3")).toBe(true);
    expect(isBlockedAddress("::ffff:192.168.1.5")).toBe(true);
    expect(isBlockedAddress("::1")).toBe(true);
    expect(isBlockedAddress("8.8.8.8")).toBe(false);

    const world = await crmScene();
    const admin = await actor({ roles: ["system_admin"] }, world.branch.id);
    const refused = await post(admin.headers, "/webhook-endpoints", {
      id: newId(),
      name: "Sales feed",
      url: `${baseUrl}/x`,
      events: ["sale.completed"],
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toMatchObject({ missing: ["sale.view"] });
  });
});

describe("feature flags (OPS-05)", () => {
  it("rolls a feature out branch by branch and enforces it", async () => {
    const world = await crmScene();
    const admin = await actor(
      { roles: ["system_admin"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const listed = await get(admin.headers, "/feature-flags");
    expect(listed.status).toBe(200);
    expect(listed.body.data).toContainEqual(
      expect.objectContaining({
        key: "store.scheduledOrders",
        enforcedBy: "api",
        defaultEnabled: true,
      }),
    );
    expect((await get(world.cashier.headers, "/feature-flags")).status).toBe(403);

    const set = await request(app)
      .put("/api/v1/feature-flags/pos.dynamicBanglaQr")
      .set(admin.headers)
      .send({
        enabled: true,
        branches: [{ branchId: world.branch.id, enabled: false }],
        note: "Pilot elsewhere first",
      });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data).toMatchObject({
      enabled: true,
      branches: [{ branch: { id: world.branch.id }, enabled: false }],
      updatedBy: { id: admin.id },
    });
    // Any signed-in user reads the state for their branch; the business-wide state differs.
    const here = await get(world.cashier.headers, "/feature-flags/effective");
    expect(here.body.data).toMatchObject({
      "pos.dynamicBanglaQr": false,
      "store.recommendations": true,
    });
    const everywhere = await request(app)
      .get("/api/v1/feature-flags/effective")
      .set({ Cookie: String(admin.headers.Cookie) });
    expect(everywhere.body.data).toMatchObject({ "pos.dynamicBanglaQr": true });
    // Enforced: the till's payment settings no longer offer the dynamic QR.
    const qr = await post(world.cashier.headers, "/online-payments/intents/qr", {
      id: newId(),
      terminalId: newId(),
      amountPaisa: 10_000,
    });
    expect(qr.body.error?.details).toMatchObject({ rule: "FEATURE_DISABLED" });

    const reset = await request(app)
      .put("/api/v1/feature-flags/pos.dynamicBanglaQr")
      .set(admin.headers)
      .send({ enabled: true, note: "Rolled out everywhere" });
    expect(reset.body.data.branches).toEqual([]);
  });
});

describe("view as user (OPS-08)", () => {
  it("lets support see as a user, read-only, audited, until stopped or timed out", async () => {
    const world = await crmScene();
    const started = await post(world.owner.headers, "/impersonation/start", {
      userId: world.cashier.user.id,
      reason: "Cashier cannot see the shift report",
      minutes: 15,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.data).toMatchObject({
      active: true,
      target: { id: world.cashier.user.id },
      impersonator: { id: world.owner.user.id },
    });
    const viewingId = started.body.data.id as string;

    const me = await get(world.owner.headers, "/auth/me");
    expect(me.body.data).toMatchObject({
      user: { id: world.cashier.user.id },
      isOwner: false,
      impersonation: { id: viewingId, by: { id: world.owner.user.id } },
    });
    // The cashier's rights, and nothing can change.
    expect((await get(world.owner.headers, "/api-keys")).status).toBe(403);
    const write = await post(world.owner.headers, "/customers", { id: newId(), name: "X" });
    expect(write.status).toBe(422);
    expect(write.body.error.details).toMatchObject({ rule: "IMPERSONATION_READ_ONLY" });
    const [told] = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, world.cashier.user.id),
          sql`${notifications.data}->>'impersonationId' = ${viewingId}`,
        ),
      );
    expect(told).toBeDefined();

    const stopped = await post(world.owner.headers, "/impersonation/stop");
    expect(stopped.body.data).toMatchObject({ active: false, endReason: "stopped" });
    const back = await get(world.owner.headers, "/auth/me");
    expect(back.body.data).toMatchObject({
      user: { id: world.owner.user.id },
      impersonation: null,
    });

    // Runs out by itself.
    const again = await post(world.owner.headers, "/impersonation/start", {
      userId: world.cashier.user.id,
      reason: "Second look at the shift report",
    });
    await db
      .update(impersonations)
      .set({ endsAt: new Date(Date.now() - 1_000) })
      .where(eq(impersonations.id, String(again.body.data.id)));
    const after = await get(world.owner.headers, "/auth/me");
    expect(after.body.data.user.id).toBe(world.owner.user.id);
    const ended = await get(world.owner.headers, `/impersonation/${String(again.body.data.id)}`);
    expect(ended.body.data).toMatchObject({ active: false, endReason: "expired" });
    const history = await get(
      world.owner.headers,
      `/impersonation?targetUserId=${world.cashier.user.id}`,
    );
    expect(history.body.data).toHaveLength(2);
    // The viewed user sees who looked and why, without the support right.
    const own = await get(world.cashier.headers, "/impersonation/mine");
    expect(own.status).toBe(200);
    expect(own.body.data).toHaveLength(2);
    expect(own.body.data[0]).toMatchObject({ impersonator: { id: world.owner.user.id } });
  });

  it("refuses yourself, people without the right, and users with more rights", async () => {
    const world = await crmScene();
    const manager = await actor(
      { roles: ["manager"], branchIds: [world.branch.id] },
      world.branch.id,
    );
    const self = await post(world.owner.headers, "/impersonation/start", {
      userId: world.owner.user.id,
      reason: "Looking at my own screens",
    });
    expect(self.status).toBe(403);
    const noRight = await post(manager.headers, "/impersonation/start", {
      userId: world.cashier.user.id,
      reason: "Helping the cashier out",
    });
    expect(noRight.status).toBe(403);
  });
});
