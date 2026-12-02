/**
 * Who can be given warehouse work (WMS-05/06): pickers for pick lists, drivers for shipments.
 * Supervisors choose from these lists without needing `user.view`; only id, name and phone are
 * shown, and only for people who work in the branch.
 */
import type { Permission, WarehouseStaffDto } from "@supershop/shared";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import * as authRepository from "../auth/auth.repository";
import { assertBranchInScope } from "../inventory/scope";
import { loadAccess } from "../users/access.service";

async function staffOf(
  branchId: string,
  permission: Permission | null,
  openWork: ReturnType<typeof sql>,
): Promise<WarehouseStaffDto[]> {
  const result = await db.execute<{
    id: string;
    name: string;
    phone: string | null;
    open_work: number;
  }>(sql`
    select u.id, u.name, u.phone, (${openWork})::int as open_work
    from users u
    where u.type = 'staff' and u.is_active
    order by u.name, u.id`);
  const out: WarehouseStaffDto[] = [];
  for (const row of result.rows) {
    const user = await authRepository.findUser(db, row.id);
    if (!user) continue;
    const access = await loadAccess(user);
    if (permission && !access.permissions.has(permission)) continue;
    if (access.branchIds !== "all" && !access.branchIds.has(branchId)) continue;
    out.push({ id: row.id, name: row.name, phone: row.phone, openWork: row.open_work });
  }
  return out;
}

/** People who can pick in the branch, with their open pick lists. */
export function pickers(context: AuthedContext, branchId: string): Promise<WarehouseStaffDto[]> {
  assertBranchInScope(context, branchId);
  return staffOf(
    branchId,
    "pick.perform",
    sql`select count(*) from pick_lists p where p.assigned_to = u.id and p.status in ('open', 'picking')`,
  );
}

/** Staff of the branch who can drive a shipment, with the shipments on the road with them. */
export function drivers(context: AuthedContext, branchId: string): Promise<WarehouseStaffDto[]> {
  assertBranchInScope(context, branchId);
  return staffOf(
    branchId,
    null,
    sql`select count(*) from shipments s where s.driver_id = u.id and s.status = 'dispatched'`,
  );
}
