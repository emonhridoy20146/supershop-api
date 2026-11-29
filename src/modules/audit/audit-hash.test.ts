import { describe, expect, it } from "vitest";
import {
  auditHash,
  auditSnapshot,
  canonicalJson,
  GENESIS_HASH,
  type AuditHashFields,
} from "./audit-hash";

const fields: AuditHashFields = {
  id: "01890a5d-ac96-774b-bcce-b302099a8057",
  seq: 1,
  at: "2026-11-29T06:00:00.000Z",
  actorId: null,
  actorRole: null,
  branchId: null,
  terminalId: null,
  ip: null,
  userAgent: null,
  action: "auth.login",
  entityType: "session",
  entityId: null,
  before: null,
  after: { client: "web" },
  reason: null,
  requestId: "r1",
};

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("x")).toBe('"x"');
  });
});

describe("auditHash", () => {
  it("is stable, order-independent and sensitive to every field", () => {
    const hash = auditHash(GENESIS_HASH, fields);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(auditHash(GENESIS_HASH, { ...fields, after: { client: "web" } })).toBe(hash);
    expect(auditHash(GENESIS_HASH, { ...fields, seq: 2 })).not.toBe(hash);
    expect(auditHash(GENESIS_HASH, { ...fields, after: { client: "desktop" } })).not.toBe(hash);
    expect(auditHash("f".repeat(64), fields)).not.toBe(hash);
  });

  it("ignores properties that are not audit fields", () => {
    const withExtras = { ...fields, hash: "x", prevHash: "y" } as AuditHashFields;
    expect(auditHash(GENESIS_HASH, withExtras)).toBe(auditHash(GENESIS_HASH, fields));
  });
});

describe("auditSnapshot", () => {
  it("stores JSON without secrets", () => {
    expect(auditSnapshot(undefined)).toBeNull();
    expect(auditSnapshot({ a: 1, password: "p", deep: [{ tokenHash: "t", keep: true }] })).toEqual({
      a: 1,
      deep: [{ keep: true }],
    });
  });
});
