import { createHash } from "node:crypto";

/** The hash of the chain before the first row. */
export const GENESIS_HASH = "0".repeat(64);

/**
 * JSON with object keys sorted at every level and `undefined` members dropped, so the same data
 * always hashes the same — including after a round trip through `jsonb`, which reorders keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** Everything in an audit row except its own hash and the previous hash. */
export interface AuditHashFields {
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly actorId: string | null;
  readonly actorRole: string | null;
  readonly branchId: string | null;
  readonly terminalId: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly before: unknown;
  readonly after: unknown;
  readonly reason: string | null;
  readonly requestId: string | null;
}

/** `hash = sha256(prev_hash ‖ canonical row)` (docs/03-database.md, audit_log). */
export function auditHash(prevHash: string, fields: AuditHashFields): string {
  return createHash("sha256")
    .update(prevHash)
    .update("\n")
    .update(canonicalJson(fields))
    .digest("hex");
}

const SECRET_KEYS = new Set([
  "password",
  "currentPassword",
  "newPassword",
  "passwordHash",
  "pin",
  "pinHash",
  "token",
  "tokenHash",
  "codeHash",
  "deviceKeyHash",
]);

/**
 * The JSON form stored in `before`/`after`: secrets removed at any depth, dates as ISO strings.
 * Returning exactly what `jsonb` will hold keeps the stored hash verifiable later.
 */
export function auditSnapshot(value: unknown): unknown {
  if (value === undefined) return null;
  const json = JSON.stringify(value, (key, item: unknown) =>
    SECRET_KEYS.has(key) ? undefined : item,
  );
  return json === undefined ? null : (JSON.parse(json) as unknown);
}
