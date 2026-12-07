/**
 * INT-05 (task 7.16, D-183): API keys for third-party systems. A key is shown once and stored as
 * a SHA-256 hash; it acts for the person who issued it, with only its scopes (a curated list —
 * never user, role, settings, till or platform rights) and only while that person still holds
 * them. It may be limited to branches, network addresses and a lifetime; revoking is final.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  API_KEY_PATTERN,
  API_KEY_PREFIX,
  type ApiKeyDto,
  type apiKeyListQuerySchema,
  type ApiKeyScope,
  type createApiKeyBodySchema,
  CONFLICT_REASONS,
  type IssuedApiKeyDto,
  type Permission,
  type revokeApiKeyBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { Actor, AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { loadAccess } from "../users/access.service";
import * as repository from "./api-keys.repository";

const LOOKUP_LENGTH = 8;
const SECRET_BYTES = 30;
const LOOKUP_START = API_KEY_PREFIX.length;
const DAY_MS = 86_400_000;
/** `last_used_at` is written at most once a minute per key. */
const TOUCH_INTERVAL_MS = 60_000;
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const DISPLAY_SUFFIX = "_…";

const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

function randomLookup(): string {
  return [...randomBytes(LOOKUP_LENGTH)]
    .map((byte) => ALPHANUMERIC.charAt(byte % ALPHANUMERIC.length))
    .join("");
}

const isoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(String(value)).toISOString();

function statusOf(row: {
  revoked_at: unknown;
  expires_at: unknown;
}): "active" | "revoked" | "expired" {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && new Date(String(row.expires_at)).getTime() <= Date.now()) {
    return "expired";
  }
  return "active";
}

function dto(row: Record<string, unknown>): ApiKeyDto {
  const branches = row.branches as { id: string; name: string }[] | null;
  return {
    id: String(row.id),
    name: String(row.name),
    displayPrefix: `${API_KEY_PREFIX}${String(row.lookup)}${DISPLAY_SUFFIX}`,
    scopes: row.scopes as ApiKeyScope[],
    branches,
    allowedIps: row.allowed_ips as string[],
    status: statusOf({ revoked_at: row.revoked_at, expires_at: row.expires_at }),
    expiresAt: isoOrNull(row.expires_at),
    lastUsedAt: isoOrNull(row.last_used_at),
    lastUsedIp: row.last_used_ip === null ? null : String(row.last_used_ip),
    createdBy: { id: String(row.created_by), name: String(row.created_name) },
    createdAt: new Date(String(row.created_at)).toISOString(),
    revokedBy:
      row.revoked_by === null
        ? null
        : { id: String(row.revoked_by), name: String(row.revoked_name) },
    revokedAt: isoOrNull(row.revoked_at),
    revokeReason: row.revoke_reason === null ? null : String(row.revoke_reason),
  };
}

export async function get(id: string): Promise<ApiKeyDto> {
  const row = await repository.findKey(db, id);
  if (!row) throw notFound("API key");
  return dto(row);
}

export async function list(
  query: z.output<typeof apiKeyListQuerySchema>,
): Promise<{ rows: ApiKeyDto[]; total: number }> {
  const { rows, total } = await repository.listKeys(
    db,
    { status: query.status, search: query.q ? likePattern(query.q) : undefined },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(dto), total };
}

/** Issues a key. The issuer must hold every scope and act in every branch the key names. */
export async function issue(
  context: AuthedContext,
  body: z.output<typeof createApiKeyBodySchema>,
): Promise<IssuedApiKeyDto> {
  if (context.actor.apiKeyId) throw forbidden("An API key cannot issue API keys");
  if (await repository.findKey(db, body.id)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This API key was already issued");
  }
  const missing = body.scopes.filter((scope) => !context.actor.permissions.has(scope));
  if (missing.length > 0) {
    throw forbidden("You can only give a key rights you hold yourself", { missing });
  }
  const branchIds = body.branchIds === null ? null : [...new Set(body.branchIds)];
  if (branchIds) {
    if ((await repository.branchesExist(db, branchIds)) !== branchIds.length) {
      throw notFound("Branch");
    }
    const scope = context.actor.branchIds;
    if (scope !== "all" && branchIds.some((branchId) => !scope.has(branchId))) {
      throw forbidden("You can only limit a key to branches you work in");
    }
  }
  const lookup = randomLookup();
  const key = `${API_KEY_PREFIX}${lookup}_${randomBytes(SECRET_BYTES).toString("base64url")}`;
  const scopes = [...new Set(body.scopes)];
  const expiresAt =
    body.expiresInDays === null ? null : new Date(Date.now() + body.expiresInDays * DAY_MS);
  await db.transaction(async (tx) => {
    await repository.insertKey(tx, {
      id: body.id,
      name: body.name,
      lookup,
      keyHash: hashKey(key),
      scopes,
      branchIds,
      allowedIps: [...new Set(body.allowedIps)],
      expiresAt,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "api_key.issued",
      entityType: "api_key",
      entityId: body.id,
      branchId: null,
      after: { name: body.name, scopes, branchIds, expiresAt, allowedIps: body.allowedIps },
    });
  });
  return { ...(await get(body.id)), key };
}

export async function revoke(
  context: AuthedContext,
  id: string,
  body: z.output<typeof revokeApiKeyBodySchema>,
): Promise<ApiKeyDto> {
  await db.transaction(async (tx) => {
    const key = await repository.lockKey(tx, id);
    if (!key) throw notFound("API key");
    if (key.revokedAt !== null) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This API key is already revoked");
    }
    await repository.revokeKey(tx, id, {
      revokedAt: new Date(),
      revokedBy: context.actor.id,
      revokeReason: body.reason,
    });
    await audit.record(tx, context, {
      action: "api_key.revoked",
      entityType: "api_key",
      entityId: id,
      branchId: null,
      before: { status: "active" },
      after: { status: "revoked" },
      reason: body.reason,
    });
  });
  return get(id);
}

export function looksLikeApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX);
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function narrowBranches(
  keyBranches: readonly string[] | null,
  userBranches: ReadonlySet<string> | "all",
): ReadonlySet<string> | "all" {
  if (keyBranches === null) return userBranches;
  if (userBranches === "all") return new Set(keyBranches);
  return new Set(keyBranches.filter((branchId) => userBranches.has(branchId)));
}

/**
 * The actor behind an API key, or null (answer 401): unknown, wrong, revoked or expired keys, a
 * disallowed address, or an issuer whose account is no longer active.
 */
export async function authenticateKey(
  token: string,
  ip: string | null,
  now: Date = new Date(),
): Promise<Actor | null> {
  if (!API_KEY_PATTERN.test(token)) return null;
  const found = await repository.findByLookup(
    db,
    token.slice(LOOKUP_START, LOOKUP_START + LOOKUP_LENGTH),
  );
  if (!found) return null;
  const { key, user } = found;
  if (!sameHash(hashKey(token), key.keyHash)) return null;
  if (key.revokedAt !== null || (key.expiresAt !== null && key.expiresAt <= now)) return null;
  if (key.allowedIps.length > 0 && (ip === null || !key.allowedIps.includes(ip))) return null;
  if (!user.isActive || user.type !== "staff") return null;
  const access = await loadAccess(user);
  const permissions = new Set<Permission>(
    key.scopes.filter((scope): scope is Permission => access.permissions.has(scope as Permission)),
  );
  if (key.lastUsedAt === null || now.getTime() - key.lastUsedAt.getTime() >= TOUCH_INTERVAL_MS) {
    await repository.touchKey(db, key.id, now, ip);
  }
  return {
    id: user.id,
    type: "staff",
    name: `${user.name} (API key: ${key.name})`,
    roleKeys: access.roles.map((role) => role.key),
    permissions,
    isOwner: false,
    branchIds: narrowBranches(key.branchIds, access.branchIds),
    sessionId: key.id,
    apiKeyId: key.id,
  };
}
