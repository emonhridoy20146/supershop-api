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

/** Routes anyone may call: sign-in, provider callbacks, token links, the storefront. */
const PUBLIC_PREFIXES = [
  "/api/v1/health",
  "/api/v1/auth/login",
  "/api/v1/auth/otp/",
  "/api/v1/webhooks/",
  "/api/v1/public/",
  "/api/v1/store/",
  "/api/v1/media/",
  "/api/v1/maps/",
];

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

  it("leaves no route open by mistake: public by prefix, or signed in with a permission", () => {
    const open = operations.filter(
      (op) => !op.meta.auth && !PUBLIC_PREFIXES.some((prefix) => op.path.startsWith(prefix)),
    );
    expect(open.map(key)).toEqual([]);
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
