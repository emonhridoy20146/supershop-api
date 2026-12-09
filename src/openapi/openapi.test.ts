import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { db } from "../db/client";
import { resetRateLimits } from "../middleware/rate-limit";
import { buildBranch } from "../test/builders";
import { actor } from "../modules/inventory/doc-test-helpers";
import { collectOperations, documentOf, mergeMeta, openApiPath } from "./document";

const app = createApp();
const operations = collectOperations(app);

beforeEach(() => resetRateLimits());

type Doc = {
  openapi: string;
  paths: Record<string, Record<string, Record<string, unknown>>>;
};

/**
 * Every route anyone may call, exactly (docs/06-security.md §3; adding one needs a DECISIONS
 * record): sign-in, health, provider callbacks, hashed token links, the storefront and maps.
 */
const PUBLIC_OPERATIONS = new Set([
  "POST /api/v1/webhooks/bangla-qr",
  "POST /api/v1/webhooks/couriers/:courier",
  "POST /api/v1/webhooks/voice",
  "GET /api/v1/webhooks/whatsapp",
  "POST /api/v1/webhooks/whatsapp",
  "POST /api/v1/webhooks/sms",
  "GET /api/v1/public/payments/:gateway/return",
  "POST /api/v1/public/payments/:gateway/return",
  "POST /api/v1/public/payments/:gateway/notify",
  "GET /api/v1/public/payments/:gateway/fake-pay",
  "GET /api/v1/health",
  "GET /api/v1/health/ready",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/login/verify",
  "POST /api/v1/auth/login/sms-code",
  "POST /api/v1/auth/otp/request",
  "POST /api/v1/auth/otp/verify",
  "GET /api/v1/media/:key",
  "GET /api/v1/store/branches",
  "GET /api/v1/store/tiers",
  "GET /api/v1/store/sponsored",
  "POST /api/v1/store/ad-clicks",
  "GET /api/v1/store/zones",
  "GET /api/v1/store/zones/match",
  "GET /api/v1/store/slots",
  "GET /api/v1/store/recommendations",
  "GET /api/v1/store/home",
  "GET /api/v1/store/info",
  "GET /api/v1/store/banners",
  "GET /api/v1/store/featured",
  "GET /api/v1/store/catalog/categories",
  "GET /api/v1/store/catalog/products",
  "GET /api/v1/store/catalog/products/:slug",
  "GET /api/v1/store/offers",
  "GET /api/v1/store/catalog/changes",
  "GET /api/v1/maps/autocomplete",
  "GET /api/v1/maps/places/:placeId",
  "GET /api/v1/maps/reverse",
  "GET /api/v1/public/order-payments/:token",
  "POST /api/v1/public/order-payments/:token/start",
  "GET /api/v1/public/order-tracking/:token",
  "GET /api/v1/public/receipts/:token",
  "GET /api/v1/public/receipt-captures/:token",
  "POST /api/v1/public/receipt-captures/:token",
  "GET /api/v1/public/statements/:token",
  "GET /api/v1/public/statements/:token/pdf",
  "GET /api/v1/public/statements/:token/repayment",
  "POST /api/v1/public/statements/:token/repayment",
  "POST /api/v1/public/statements/:token/transfer-claims",
  "POST /api/v1/public/statements/:token/auto-debit",
  "POST /api/v1/public/statements/:token/auto-debit/:id/cancel",
  "GET /api/v1/public/credit-repayments/:reference",
  "GET /api/v1/public/auto-debit/bkash/return",
  "GET /api/v1/public/auto-debit/bkash/fake-agree",
  "GET /api/v1/public/auto-debit/result/:reference",
  "GET /api/v1/public/feedback/:token",
  "POST /api/v1/public/feedback/:token",
  "POST /api/v1/public/gift-cards/balance",
  "GET /api/v1/public/unsubscribe/:token",
  "POST /api/v1/public/unsubscribe/:token",
  "GET /api/v1/public/purchase-orders/:token",
  "GET /api/v1/public/purchase-orders/:token/pdf",
  "POST /api/v1/sync/register",
]);

/**
 * Signed-in routes with no permission: each acts only on the caller's own account, session,
 * device, saved views or files the service scopes to them (docs/04 §7).
 */
const SELF_SERVICE = new Set([
  "POST /api/v1/auth/logout",
  "GET /api/v1/auth/me",
  "GET /api/v1/auth/sessions",
  "POST /api/v1/auth/sessions/revoke-all",
  "POST /api/v1/auth/sessions/:id/revoke",
  "GET /api/v1/auth/trusted-devices",
  "DELETE /api/v1/auth/trusted-devices",
  "POST /api/v1/auth/password",
  "POST /api/v1/auth/pin",
  "GET /api/v1/auth/second-factor",
  "POST /api/v1/auth/second-factor/totp/start",
  "POST /api/v1/auth/second-factor/totp/confirm",
  "POST /api/v1/auth/second-factor/totp/disable",
  "POST /api/v1/auth/second-factor/recovery-codes",
  "GET /api/v1/saved-views",
  "POST /api/v1/saved-views",
  "PATCH /api/v1/saved-views/:id",
  "DELETE /api/v1/saved-views/:id",
  "GET /api/v1/files/:id",
  "GET /api/v1/files/:id/content",
  "GET /api/v1/feature-flags/effective",
  "GET /api/v1/impersonation/mine",
  "POST /api/v1/impersonation/stop",
  "GET /api/v1/push-devices",
  "POST /api/v1/push-devices",
  "POST /api/v1/push-devices/remove",
  "POST /api/v1/edi-partner/inbox",
  "GET /api/v1/edi-partner/outbox",
  "POST /api/v1/edi-partner/outbox/:id/ack",
  // D-252: a registered desktop counter's device key (docs/08); no user permission.
  "GET /api/v1/sync/hello",
  "GET /api/v1/sync/changes",
  "GET /api/v1/sync/catalog",
  "POST /api/v1/sync/push",
  "POST /api/v1/sync/gift-cards/balance",
  "POST /api/v1/sync/holds",
]);

const key = (operation: { method: string; path: string }) =>
  `${operation.method.toUpperCase()} ${operation.path}`;

describe("route metadata (8.3, D-238)", () => {
  it("finds every API route with what its middleware enforces", () => {
    expect(operations.length).toBeGreaterThan(1000);
    const retention = operations.find((op) => key(op) === "GET /api/v1/system/retention");
    expect(retention?.meta).toMatchObject({ auth: true, allOf: ["system.health.view"] });
    const login = operations.find((op) => key(op) === "POST /api/v1/auth/login");
    expect(login?.meta.auth).toBe(false);
    expect(login?.meta.rateLimits.length).toBeGreaterThan(0);
    expect(login?.meta.schemas.body).toBeDefined();
  });

  it("leaves no route open by mistake: on the public list, or signed in with a permission", () => {
    const open = operations.filter((op) => !op.meta.auth).map(key);
    expect(open.filter((operation) => !PUBLIC_OPERATIONS.has(operation))).toEqual([]);
    expect([...PUBLIC_OPERATIONS].filter((operation) => !open.includes(operation))).toEqual([]);
    const unchecked = operations.filter(
      (op) =>
        op.meta.auth &&
        op.meta.allOf.length === 0 &&
        op.meta.anyOf.length === 0 &&
        !SELF_SERVICE.has(key(op)),
    );
    expect(unchecked.map(key)).toEqual([]);
  });

  it("rate-limits every public route that takes input, except health checks and media", () => {
    const unlimited = operations.filter(
      (op) =>
        !op.meta.auth &&
        op.meta.rateLimits.length === 0 &&
        !op.path.startsWith("/api/v1/health") &&
        !op.path.startsWith("/api/v1/media/"),
    );
    expect(unlimited.map(key)).toEqual([]);
  });

  it("merges middleware facts and writes OpenAPI paths", () => {
    expect(
      mergeMeta([
        { auth: true },
        { allOf: ["branch.view"] },
        { anyOf: ["branch.view", "terminal.view"] },
      ]),
    ).toMatchObject({
      auth: true,
      allOf: ["branch.view"],
      anyOf: [["branch.view", "terminal.view"]],
    });
    expect(openApiPath("/api/v1/variants/:id/packs/:packId")).toBe(
      "/api/v1/variants/{id}/packs/{packId}",
    );
  });
});

describe("OpenAPI document (8.3, D-238)", () => {
  const document = documentOf(app) as Doc;
  const all = Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
  );

  it("is OpenAPI 3.1 with one unique id per operation and every path parameter declared", () => {
    expect(document.openapi).toBe("3.1.0");
    expect(all.length).toBe(operations.length);
    const ids = all.map(({ operation }) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const undeclared = all.filter(({ path, operation }) => {
      const declared = new Set(
        (operation.parameters as { in?: string; name?: string }[])
          .filter((parameter) => parameter.in === "path")
          .map((parameter) => parameter.name),
      );
      // OpenAPI path parameters: matches "{id}" in "/x/{id}", not "/x/id". https://regex101.com/r/qN2bTf/1
      return [...path.matchAll(/\{(\w+)\}/g)].some((match) => !declared.has(match[1]));
    });
    expect(undeclared.map(({ method, path }) => `${method} ${path}`)).toEqual([]);
  });

  it("carries the request schema, permissions and security of an operation", () => {
    const login = document.paths["/api/v1/auth/login"]?.post;
    expect(login?.security).toEqual([]);
    expect(login?.requestBody).toMatchObject({
      content: { "application/json": { schema: { type: "object" } } },
    });
    const retention = document.paths["/api/v1/system/retention"]?.get;
    expect(retention?.["x-permissions"]).toEqual({ allOf: ["system.health.view"] });
    expect(retention?.security).toEqual([{ session: [] }, { bearer: [] }]);
    expect(retention?.responses).toHaveProperty("403");
  });

  it("is served to integration staff only", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const res = await request(app).get("/api/v1/openapi.json").set(owner.headers);
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe("3.1.0");
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await request(app).get("/api/v1/openapi.json").set(cashier.headers)).status).toBe(403);
    expect((await request(app).get("/api/v1/openapi.json")).status).toBe(401);
  });
});
