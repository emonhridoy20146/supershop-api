import { BUSINESS_RULES, OWNER_ROLE } from "@supershop/shared";
import { forbidden, ruleError } from "../../lib/errors";
import type { Actor } from "../../lib/request-context";

/**
 * Nobody can hand out access they do not hold (docs/06-security.md §12a): granting, assigning
 * or removing a permission or a role needs every permission involved, and only an owner may
 * touch the owner role. Owners hold every staff permission, so they pass.
 */
export function assertCanGrantPermissions(actor: Actor, permissions: Iterable<string>): void {
  if (actor.isOwner) return;
  const missing = [...new Set(permissions)].filter(
    (permission) => !(actor.permissions as ReadonlySet<string>).has(permission),
  );
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PRIVILEGE_ESCALATION,
      "You cannot grant or remove access you do not have yourself",
      { missing: missing.sort() },
    );
  }
}

export function assertCanHandleRoles(
  actor: Actor,
  roles: readonly { key: string; permissions: readonly string[] }[],
): void {
  if (roles.some((role) => role.key === OWNER_ROLE) && !actor.isOwner) {
    throw ruleError(
      BUSINESS_RULES.PRIVILEGE_ESCALATION,
      "Only an owner can grant or remove the owner role",
    );
  }
  assertCanGrantPermissions(
    actor,
    roles.flatMap((role) => role.permissions),
  );
}

/** Branch-scoped actors may only assign or remove branches they work in themselves. */
export function assertBranchesInScope(actor: Actor, branchIds: Iterable<string>): void {
  if (actor.branchIds === "all") return;
  const scope = actor.branchIds;
  const outside = [...branchIds].filter((id) => !scope.has(id));
  if (outside.length > 0)
    throw forbidden("You can only manage branches you have access to", { outside });
}

/** A user is visible to an actor who shares a branch with them; owners are visible to owners only. */
export function isUserInScope(
  actor: Actor,
  target: { readonly isOwner: boolean; readonly branchIds: readonly string[] },
): boolean {
  if (actor.isOwner) return true;
  if (target.isOwner) return false;
  const scope = actor.branchIds;
  if (scope === "all") return true;
  return target.branchIds.some((id) => scope.has(id));
}

export function assertNotSelf(actor: Actor, targetId: string, message: string): void {
  if (actor.id === targetId) throw ruleError(BUSINESS_RULES.SELF_CHANGE, message);
}
