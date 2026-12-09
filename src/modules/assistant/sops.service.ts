/**
 * SOP documents the staff assistant answers from (AIA-01, D-226). Keepers (`sop.manage`) write,
 * publish and archive them; everyone else reads published ones meant for their branches and roles.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type SopDocumentDto,
  type sopListQuerySchema,
  type createSopBodySchema,
  type updateSopBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { sopDocuments } from "../../db/schema";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh } from "../catalog/common";
import { assertBranchInScope, branchRefs } from "../inventory/scope";
import { fieldError, userRefs } from "../purchasing/common";
import * as repository from "./sops.repository";

type CreateSopBody = z.output<typeof createSopBodySchema>;
type UpdateSopBody = z.output<typeof updateSopBodySchema>;
type SopListQuery = z.output<typeof sopListQuerySchema>;

const SORT_COLUMNS = { title: sopDocuments.title, updatedAt: sopDocuments.updatedAt } as const;

function isKeeper(context: AuthedContext): boolean {
  return context.actor.permissions.has("sop.manage");
}

/**
 * What a reader may see: published documents for their branches and roles. Keepers see every
 * status and role within their branches; owners see everything.
 */
export function visibleWhere(context: AuthedContext, asKeeper: boolean): SQL | undefined {
  const branches = repository.forBranches(context.actor.branchIds);
  if (context.actor.isOwner) return asKeeper ? undefined : eq(sopDocuments.status, "published");
  if (asKeeper) return branches;
  return and(
    eq(sopDocuments.status, "published"),
    branches,
    repository.forRoleKeys(context.actor.roleKeys),
  );
}

async function dtos(
  database: DbOrTx,
  rows: readonly repository.SopRow[],
): Promise<SopDocumentDto[]> {
  const [branches, people, roleRows] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.updatedBy]),
    ),
    repository.staffRoles(database, [...new Set(rows.flatMap((row) => row.roleIds))]),
  ]);
  const roleNames = new Map(roleRows.map((role) => [role.id, role.name]));
  return rows.map((row) => {
    const branch = row.branchId ? branches.get(row.branchId) : undefined;
    return {
      id: row.id,
      title: row.title,
      category: row.category,
      body: row.body,
      branch: branch ? { id: branch.id, name: branch.name } : null,
      roles: row.roleIds.map((id) => ({ id, name: roleNames.get(id) ?? "Removed role" })),
      status: row.status,
      version: row.version,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      createdBy: people(row.createdBy),
      updatedBy: people(row.updatedBy),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

export async function list(
  context: AuthedContext,
  query: SopListQuery,
): Promise<{ rows: SopDocumentDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    visibleWhere(context, isKeeper(context)),
    query.status ? eq(sopDocuments.status, query.status) : undefined,
    query.branchId
      ? sql`(${sopDocuments.branchId} is null or ${sopDocuments.branchId} = ${query.branchId})`
      : undefined,
    query.category ? eq(sopDocuments.category, query.category) : undefined,
    query.q
      ? sql`(${sopDocuments.title} ilike ${likePattern(query.q)} or ${sopDocuments.body} ilike ${likePattern(query.q)})`
      : undefined,
  );
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listSops(
    db,
    where,
    [direction(SORT_COLUMNS[query.sort.field]), asc(sopDocuments.id)],
    pageWindow(query),
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

async function visibleRow(context: AuthedContext, id: string): Promise<repository.SopRow> {
  const [row] = await db
    .select()
    .from(sopDocuments)
    .where(and(eq(sopDocuments.id, id), visibleWhere(context, isKeeper(context))));
  if (!row) throw notFound("SOP document");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<SopDocumentDto> {
  const [dto] = await dtos(db, [await visibleRow(context, id)]);
  if (!dto) throw notFound("SOP document");
  return dto;
}

/** A document for one branch needs that branch; one for every branch needs every branch. */
function assertCanKeep(context: AuthedContext, branchId: string | null): void {
  if (branchId) {
    assertBranchInScope(context, branchId);
  } else if (context.actor.branchIds !== "all") {
    throw forbidden("Only someone who sees every branch can keep an SOP for every branch");
  }
}

async function checkRoles(database: DbOrTx, roleIds: readonly string[]): Promise<void> {
  const unique = [...new Set(roleIds)];
  if (unique.length !== roleIds.length) throw fieldError("roleIds", "A role is listed twice");
  const found = await repository.staffRoles(database, unique);
  const usable = found.filter((role) => role.isActive && role.audience === "staff");
  if (usable.length !== unique.length) {
    throw fieldError("roleIds", "Choose active staff roles");
  }
}

function summary(row: Pick<repository.SopRow, "title" | "category" | "branchId" | "roleIds">) {
  return {
    title: row.title,
    category: row.category,
    branchId: row.branchId,
    roleIds: row.roleIds,
  };
}

export async function create(context: AuthedContext, body: CreateSopBody): Promise<SopDocumentDto> {
  assertCanKeep(context, body.branchId);
  const id = newId();
  await db.transaction(async (tx) => {
    await checkRoles(tx, body.roleIds);
    await repository.insertSop(tx, {
      id,
      ...body,
      status: "draft",
      version: 1,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "sop.created",
      entityType: "sop_document",
      entityId: id,
      branchId: body.branchId,
      after: { ...summary(body), version: 1 },
    });
  });
  return get(context, id);
}

async function lockKept(tx: Tx, context: AuthedContext, id: string): Promise<repository.SopRow> {
  const row = await repository.lockSop(tx, id);
  if (!row) throw notFound("SOP document");
  assertCanKeep(context, row.branchId);
  return row;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateSopBody,
): Promise<SopDocumentDto> {
  await db.transaction(async (tx) => {
    const current = await lockKept(tx, context, id);
    assertFresh(current, body.ifUnmodifiedSince, "SOP document");
    if (current.status === "archived") {
      throw ruleError(BUSINESS_RULES.SOP_ARCHIVED, "An archived SOP document cannot change");
    }
    const changes = changesOf(body);
    if (changes.branchId !== undefined) assertCanKeep(context, changes.branchId);
    if (changes.roleIds) await checkRoles(tx, changes.roleIds);
    const version = current.version + 1;
    await repository.updateSop(tx, id, { ...changes, version, updatedBy: context.actor.id });
    await audit.record(tx, context, {
      action: "sop.updated",
      entityType: "sop_document",
      entityId: id,
      branchId: changes.branchId ?? current.branchId,
      before: { ...summary(current), version: current.version },
      after: { ...summary({ ...current, ...changes }), version },
    });
  });
  return get(context, id);
}

async function setStatus(
  context: AuthedContext,
  id: string,
  status: "published" | "archived",
): Promise<SopDocumentDto> {
  await db.transaction(async (tx) => {
    const current = await lockKept(tx, context, id);
    if (current.status === status || current.status === "archived") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        current.status === "archived"
          ? "The SOP document is archived"
          : "The SOP document is already published",
      );
    }
    await repository.updateSop(tx, id, {
      status,
      updatedBy: context.actor.id,
      ...(status === "published" ? { publishedAt: new Date() } : {}),
    });
    await audit.record(tx, context, {
      action: status === "published" ? "sop.published" : "sop.archived",
      entityType: "sop_document",
      entityId: id,
      branchId: current.branchId,
      before: { status: current.status, version: current.version },
      after: { status, version: current.version },
    });
  });
  return get(context, id);
}

export function publish(context: AuthedContext, id: string): Promise<SopDocumentDto> {
  return setStatus(context, id, "published");
}

export function archive(context: AuthedContext, id: string): Promise<SopDocumentDto> {
  return setStatus(context, id, "archived");
}

/** The assistant's search: published documents the asker may read, best match first. */
export function searchForAssistant(
  context: AuthedContext,
  text: string,
  limit: number,
): Promise<repository.SopRow[]> {
  return repository.searchSops(db, text, visibleWhere(context, false), limit);
}
