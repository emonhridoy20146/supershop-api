/**
 * D-167: the colleague directory behind the pickers of mentions, delegations and task assignees.
 * Staff without `user.view` may find active staff who share at least one branch with them (an
 * all-branch caller sees everyone); only id, name and username are returned.
 */
import type { UserDirectoryEntryDto, userDirectoryQuerySchema } from "@supershop/shared";
import { and, asc, eq, ilike, or, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { users } from "../../db/schema";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import { loadAccess } from "./access.service";

/** Candidates read per call before the branch check (bounded work per request). */
const CANDIDATES = 200;

function sharesBranch(
  mine: ReadonlySet<string> | "all",
  theirs: ReadonlySet<string> | "all",
  wanted: string | undefined,
): boolean {
  if (wanted) return theirs === "all" || theirs.has(wanted);
  if (mine === "all" || theirs === "all") return true;
  for (const branchId of theirs) if (mine.has(branchId)) return true;
  return false;
}

export async function directory(
  context: AuthedContext,
  query: z.output<typeof userDirectoryQuerySchema>,
): Promise<UserDirectoryEntryDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const pattern = query.q ? `%${query.q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const where: SQL | undefined = and(
    eq(users.type, "staff"),
    eq(users.isActive, true),
    pattern ? or(ilike(users.name, pattern), ilike(users.username, pattern)) : undefined,
  );
  const candidates = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      type: users.type,
      syncVersion: users.syncVersion,
    })
    .from(users)
    .where(where)
    .orderBy(asc(users.name), asc(users.id))
    .limit(CANDIDATES);
  const found: UserDirectoryEntryDto[] = [];
  for (const candidate of candidates) {
    if (found.length >= query.pageSize) break;
    const access = await loadAccess(candidate);
    if (!sharesBranch(context.actor.branchIds, access.branchIds, query.branchId)) continue;
    found.push({ id: candidate.id, name: candidate.name, username: candidate.username });
  }
  return found;
}
