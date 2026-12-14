import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../app";

const app = createApp();

/** D-272: turns the owner's exemption from maker-checker on or off (the owner's headers). */
export async function setOwnerMayApproveOwn(
  headers: Record<string, string>,
  value: boolean,
): Promise<void> {
  const res = await request(app)
    .put("/api/v1/settings/security.ownerMayApproveOwn")
    .set(headers)
    .send({ value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
