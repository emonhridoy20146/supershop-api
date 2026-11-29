import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";

describe("API skeleton", () => {
  const app = createApp();

  it("GET /api/v1/health returns ok in the standard envelope", async () => {
    const res = await request(app).get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("ok");
    expect(res.headers["x-request-id"]).toBeTruthy();
  });

  it("unknown routes return the standard error envelope", async () => {
    const res = await request(app).get("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.body.error.requestId).toBeTruthy();
  });

  it("rejects browser origins that are not on the allow-list", async () => {
    const res = await request(app).get("/api/v1/health").set("Origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
