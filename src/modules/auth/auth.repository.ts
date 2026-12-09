import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  investors,
  otpCodes,
  roles,
  suppliers,
  trustedDevices,
  userRoles,
  users,
} from "../../db/schema";

export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_MINUTES = 15;

export async function findStaffByPhone(database: DbOrTx, phone: string) {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.type, "staff"), eq(users.phone, phone)));
  return row;
}

export async function findStaffByUsername(database: DbOrTx, username: string) {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.type, "staff"), eq(users.username, username)));
  return row;
}

/** AUTH-05: a supplier-portal user by phone or e-mail; null-ed out when the supplier is inactive. */
export async function findSupplierUser(
  database: DbOrTx,
  by: { phone: string } | { email: string },
) {
  const [row] = await database
    .select({ user: users, supplierActive: suppliers.isActive })
    .from(users)
    .innerJoin(suppliers, eq(suppliers.id, users.supplierId))
    .where(
      and(
        eq(users.type, "supplier"),
        "phone" in by ? eq(users.phone, by.phone) : eq(users.email, by.email),
      ),
    );
  return row;
}

/** FRN-05: an investor-portal user by phone or e-mail; with whether the investor is active. */
export async function findInvestorUser(
  database: DbOrTx,
  by: { phone: string } | { email: string },
) {
  const [row] = await database
    .select({ user: users, investorActive: investors.isActive })
    .from(users)
    .innerJoin(investors, eq(investors.id, users.investorId))
    .where(
      and(
        eq(users.type, "investor"),
        "phone" in by ? eq(users.phone, by.phone) : eq(users.email, by.email),
      ),
    );
  return row;
}

export async function findUser(database: DbOrTx, userId: string) {
  const [row] = await database.select().from(users).where(eq(users.id, userId));
  return row;
}

/**
 * Counts a failed sign-in atomically (parallel attempts cannot lose a count). The fifth failure
 * locks the account for 15 minutes and restarts the counter (docs/06-security.md §1).
 */
export async function recordFailedLogin(
  database: DbOrTx,
  userId: string,
  now: Date,
): Promise<{ locked: boolean; lockedUntil: Date | null }> {
  const until = new Date(now.getTime() + LOCKOUT_MINUTES * 60_000);
  const [row] = await database
    .update(users)
    .set({
      failedLogins: sql`case when ${users.failedLogins} + 1 >= ${LOCKOUT_THRESHOLD} then 0 else ${users.failedLogins} + 1 end`,
      lockedUntil: sql`case when ${users.failedLogins} + 1 >= ${LOCKOUT_THRESHOLD} then ${until} else ${users.lockedUntil} end`,
    })
    .where(eq(users.id, userId))
    .returning({ lockedUntil: users.lockedUntil });
  const lockedUntil = row?.lockedUntil ?? null;
  return { locked: lockedUntil !== null && lockedUntil.getTime() > now.getTime(), lockedUntil };
}

export async function recordSuccessfulLogin(
  database: DbOrTx,
  userId: string,
  now: Date,
  rehashedPassword: string | null,
): Promise<void> {
  await database
    .update(users)
    .set({
      failedLogins: 0,
      lockedUntil: null,
      lastLoginAt: now,
      ...(rehashedPassword ? { passwordHash: rehashedPassword } : {}),
    })
    .where(eq(users.id, userId));
}

export async function updatePassword(
  database: DbOrTx,
  userId: string,
  passwordHash: string,
  at: Date,
): Promise<void> {
  await database
    .update(users)
    .set({
      passwordHash,
      passwordChangedAt: at,
      mustChangePassword: false,
      failedLogins: 0,
      lockedUntil: null,
      updatedAt: at,
      updatedBy: userId,
    })
    .where(eq(users.id, userId));
}

export async function updatePin(
  database: DbOrTx,
  userId: string,
  pinHash: string,
  at: Date,
): Promise<void> {
  await database
    .update(users)
    .set({ pinHash, pinChangedAt: at, updatedAt: at, updatedBy: userId })
    .where(eq(users.id, userId));
}

const branchColumns = { id: branches.id, code: branches.code, name: branches.name };

/** Active branches for the branch switcher: all of them for an owner, else the assigned ones. */
/**
 * The active branches a user may act in: every branch for an owner, else the branches of their
 * access — explicit ones and those of their regions and legal entities (AUTH-11).
 */
export async function activeBranchesOf(database: DbOrTx, branchIds: ReadonlySet<string> | "all") {
  if (branchIds !== "all" && branchIds.size === 0) return [];
  return database
    .select(branchColumns)
    .from(branches)
    .where(
      and(
        eq(branches.isActive, true),
        branchIds === "all" ? undefined : inArray(branches.id, [...branchIds]),
      ),
    )
    .orderBy(asc(branches.code));
}

// ---------------------------------------------------------------------------------------------
// AUTH-04: customer sign-in codes

export async function lockActiveCode(
  tx: Tx,
  phone: string,
  purpose: (typeof otpCodes.$inferSelect)["purpose"] = "customer_login",
) {
  const [row] = await tx
    .select()
    .from(otpCodes)
    .where(
      and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, purpose), isNull(otpCodes.consumedAt)),
    )
    .for("update");
  return row;
}

export async function consumeCode(tx: Tx, id: string, at: Date): Promise<void> {
  await tx.update(otpCodes).set({ consumedAt: at }).where(eq(otpCodes.id, id));
}

export async function insertCode(tx: Tx, values: typeof otpCodes.$inferInsert): Promise<void> {
  await tx.insert(otpCodes).values(values);
}

export async function countAttempt(tx: Tx, id: string): Promise<number> {
  const [row] = await tx
    .update(otpCodes)
    .set({ attempts: sql`${otpCodes.attempts} + 1` })
    .where(eq(otpCodes.id, id))
    .returning({ attempts: otpCodes.attempts });
  return row?.attempts ?? 0;
}

export async function findCustomerUser(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.type, "customer"), eq(users.customerId, customerId), isNull(users.phone)));
  return row;
}

export async function customerRoleId(database: DbOrTx): Promise<string | undefined> {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, "customer"), eq(roles.audience, "customer")));
  return row?.id;
}

export async function insertCustomerUser(
  tx: Tx,
  values: typeof users.$inferInsert,
  roleId: string,
): Promise<void> {
  await tx.insert(users).values(values);
  await tx.insert(userRoles).values({ userId: values.id, roleId });
}

export type TrustedDeviceRow = typeof trustedDevices.$inferSelect;

/** AUTH-03: the user's remembered device with this token hash, while it lasts. */
export async function findTrustedDevice(
  database: DbOrTx,
  userId: string,
  deviceHash: string,
  now: Date,
): Promise<TrustedDeviceRow | undefined> {
  const [row] = await database
    .select()
    .from(trustedDevices)
    .where(
      and(
        eq(trustedDevices.userId, userId),
        eq(trustedDevices.deviceHash, deviceHash),
        gt(trustedDevices.expiresAt, now),
      ),
    );
  return row;
}

export async function touchTrustedDevice(tx: Tx, id: string, at: Date): Promise<void> {
  await tx.update(trustedDevices).set({ lastUsedAt: at }).where(eq(trustedDevices.id, id));
}

export async function insertTrustedDevice(
  tx: Tx,
  values: typeof trustedDevices.$inferInsert,
): Promise<void> {
  await tx.insert(trustedDevices).values(values);
}

/** The user's remembered devices still in force, newest first. */
export async function listTrustedDevices(
  database: DbOrTx,
  userId: string,
  now: Date,
): Promise<TrustedDeviceRow[]> {
  return database
    .select()
    .from(trustedDevices)
    .where(and(eq(trustedDevices.userId, userId), gt(trustedDevices.expiresAt, now)))
    .orderBy(desc(trustedDevices.createdAt));
}

/** Forgets every remembered device of the user; returns how many were in force. */
export async function clearTrustedDevices(tx: Tx, userId: string, now: Date): Promise<number> {
  const removed = await tx
    .delete(trustedDevices)
    .where(eq(trustedDevices.userId, userId))
    .returning({ expiresAt: trustedDevices.expiresAt });
  return removed.filter((row) => row.expiresAt.getTime() > now.getTime()).length;
}
