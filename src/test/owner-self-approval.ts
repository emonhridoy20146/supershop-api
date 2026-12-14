import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../app";

const app = createApp();

async function setSetting(headers: Record<string, string>, key: string, value: boolean) {
  const res = await request(app).put(`/api/v1/settings/${key}`).set(headers).send({ value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** D-272: turns the owner's exemption from maker-checker on or off (the owner's headers). */
export async function setOwnerMayApproveOwn(
  headers: Record<string, string>,
  value: boolean,
): Promise<void> {
  await setSetting(headers, "security.ownerMayApproveOwn", value);
}

/** D-273: turns small-team mode on or off (the owner's headers). */
export async function setSmallTeamMode(
  headers: Record<string, string>,
  value: boolean,
): Promise<void> {
  await setSetting(headers, "security.smallTeamMode", value);
}

/** Full segregation of duties: nobody, the owner included, approves their own document. */
export async function requireSecondPerson(headers: Record<string, string>): Promise<void> {
  await setOwnerMayApproveOwn(headers, false);
  await setSmallTeamMode(headers, false);
}
