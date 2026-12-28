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

  it("GET / in a browser shows a small public page that the API is running (D-279)", async () => {
    const res = await request(app).get("/").set("Accept", "text/html,application/xhtml+xml");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).toContain("Howlader Supershop");
    expect(res.text).toContain("The API is running");
    expect(res.text).toContain('href="/api/v1/health"');
    expect(res.text).toContain('<meta name="robots" content="noindex">');
    // Nothing a stranger could use: no script, no version, no environment.
    expect(res.text).not.toMatch(/<script|version|node|postgres|NODE_ENV/i);
    // helmet's policy still applies, and it allows the page's own inline style.
    expect(res.headers["content-security-policy"]).toMatch(/style-src[^;]*'unsafe-inline'/);
    expect(res.headers["content-security-policy"]).toMatch(/script-src-attr 'none'/);
  });

  it("GET / for anything but a browser answers the standard JSON envelope", async () => {
    const res = await request(app).get("/").set("Accept", "application/json");
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      name: "Howlader Supershop",
      status: "ok",
      message: "The API is running",
      health: "/api/v1/health",
    });
    expect(Object.keys(res.body.data).sort()).toEqual([
      "health",
      "message",
      "name",
      "status",
      "time",
    ]);
  });

  it("only / itself changes: other unknown paths are still NOT_FOUND", async () => {
    for (const path of ["/index.html", "/nope", "/api", "/api/v1"]) {
      const res = await request(app).get(path).set("Accept", "text/html");
      expect(res.status, path).toBe(404);
      expect(res.body.error.code, path).toBe("NOT_FOUND");
    }
    expect((await request(app).post("/").send({})).status).toBe(404);
  });
});
