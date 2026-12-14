import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { buildBranch, buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

/** The lists the staff handheld opens (web/src/features/handheld): count and receive. */
const HANDHELD_LISTS = ["/api/v1/stock-counts", "/api/v1/shipments"] as const;

describe("handheld branch switch (05 §6a): the server decides which branches a user may act in", () => {
  it("serves both of a two-branch user's branches and refuses any other", async () => {
    const main = await buildBranch(db);
    const bazar = await buildBranch(db);
    const elsewhere = await buildBranch(db);
    const { user } = await buildUser(db, { roles: ["manager"], branchIds: [main.id, bazar.id] });
    const { token } = await buildSession(db, user.id);
    for (const path of HANDHELD_LISTS) {
      for (const branch of [main, bazar]) {
        const own = await request(app).get(path).set(cookieHeaders(token, branch.id));
        expect(own.status, `${path} in an assigned branch`).toBe(200);
      }
      const other = await request(app).get(path).set(cookieHeaders(token, elsewhere.id));
      expect(other.status, `${path} in a branch the user is not assigned to`).toBe(403);
      expect(other.body.error.code).toBe("FORBIDDEN");
    }
    // Pick lists and put-away tasks span the user's branches; the handheld asks for one branch
    // with `branchId`.
    for (const path of ["/api/v1/pick-lists", "/api/v1/putaway-tasks"]) {
      for (const branch of [main, bazar]) {
        const own = await request(app)
          .get(path)
          .query({ branchId: branch.id })
          .set(cookieHeaders(token, branch.id));
        expect(own.status, `${path} in an assigned branch`).toBe(200);
      }
      const other = await request(app)
        .get(path)
        .query({ branchId: elsewhere.id })
        .set(cookieHeaders(token, main.id));
      expect(other.status, `${path} of a branch the user is not assigned to`).toBe(403);
    }
  });
});
