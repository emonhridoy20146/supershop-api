import request from "supertest";
import { describe, expect, it } from "vitest";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const put = (headers: Headers, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

describe("data scope by region and legal entity (AUTH-11)", () => {
  it("covers the branches of a region tree and an entity, including branches added later", async () => {
    const { owner, branch } = await scene();
    const region = async (code: string, parentId: string | null) => {
      const id = newId();
      await post(owner.headers, "/regions", { id, code, name: `Region ${code}`, parentId }).expect(
        201,
      );
      return id;
    };
    const north = await region("NRT", null);
    const rangpur = await region("RNG", north);
    const south = await region("STH", null);
    const newBranch = async (name: string, extra: object) => {
      const id = newId();
      const created = await post(owner.headers, "/branches", {
        id,
        code: uniqueBranchCode(),
        name,
        ...extra,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return id;
    };
    const inRangpur = await newBranch("Rangpur", { regionId: rangpur });
    const inSouth = await newBranch("Khulna", { regionId: south });
    const entity = newId();
    await post(owner.headers, "/legal-entities", {
      id: entity,
      code: "FD",
      name: "Foods",
    }).expect(201);
    const foods = await newBranch("Foods outlet", { legalEntityId: entity });

    // An area manager of the north (any depth) and of the Foods company, with no branch list.
    const manager = await staff(branch.id, ["branch.view"]);
    await put(owner.headers, `/users/${manager.user.id}/branches`, { branchIds: [] }).expect(422);
    const scoped = await put(owner.headers, `/users/${manager.user.id}/scopes`, {
      regionIds: [north],
      legalEntityIds: [entity],
    });
    expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
    expect(scoped.body.data.scopes).toMatchObject({
      regions: [{ id: north, code: "NRT" }],
      legalEntities: [{ id: entity, code: "FD" }],
    });
    // With grants, the explicit branch list may be empty.
    await put(owner.headers, `/users/${manager.user.id}/branches`, { branchIds: [] }).expect(200);
    const seen = async () =>
      (await get(manager.headers, "/branches?pageSize=100")).body.data
        .map((row: { id: string }) => row.id)
        .sort();
    expect(await seen()).toEqual([inRangpur, foods].sort());
    expect((await get(manager.headers, `/branches/${inSouth}`)).status).toBe(404);

    // A branch opened later in the region is covered at once.
    const later = await newBranch("Dinajpur", { regionId: rangpur });
    expect(await seen()).toEqual([inRangpur, foods, later].sort());
    // The branch switcher (/auth/me) offers them too.
    const me = await get(manager.headers, "/auth/me");
    expect(me.body.data.branches.map((row: { id: string }) => row.id).sort()).toEqual(
      [inRangpur, foods, later].sort(),
    );

    // Only a user who sees every branch grants regions and entities; nobody changes their own.
    const admin = await staff(branch.id, ["user.view", "user.update"]);
    // The manager shares no branch with the admin yet: not even visible to them.
    const hidden = await put(admin.headers, `/users/${manager.user.id}/scopes`, {
      regionIds: [south],
      legalEntityIds: [],
    });
    expect(hidden.status).toBe(404);
    const badRegion = await put(owner.headers, `/users/${manager.user.id}/scopes`, {
      regionIds: [newId()],
      legalEntityIds: [],
    });
    expect(badRegion.body.error.details[0].path).toBe("regionIds");
    // Removing the grants takes the access away.
    await put(owner.headers, `/users/${manager.user.id}/branches`, {
      branchIds: [branch.id],
    }).expect(200);
    const denied = await put(admin.headers, `/users/${manager.user.id}/scopes`, {
      regionIds: [south],
      legalEntityIds: [],
    });
    expect(denied.status).toBe(403);
    await put(owner.headers, `/users/${manager.user.id}/scopes`, {
      regionIds: [],
      legalEntityIds: [],
    }).expect(200);
    expect(await seen()).toEqual([branch.id]);
  });
});
