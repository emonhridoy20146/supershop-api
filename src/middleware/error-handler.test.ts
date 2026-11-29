import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { TEST_ORIGIN } from "../test/http";

const app = createApp();

describe("bad input never becomes a 500 (docs/04 §4)", () => {
  it("rejects text the database cannot store", async () => {
    const res = await request(app)
      .post("/api/v1/auth/login")
      .set("Origin", TEST_ORIGIN)
      .send({ identifier: "a\u0000b", password: "whatever it is" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("rejects a body in an unsupported character set", async () => {
    const res = await request(app)
      .post("/api/v1/auth/login")
      .set("Origin", TEST_ORIGIN)
      .set("Content-Type", "application/json; charset=klingon")
      .send('{"identifier":"x","password":"y"}');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("rejects a malformed URL escape", async () => {
    const res = await request(app).get("/api/v1/media/%E0%A4%A");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });
});
