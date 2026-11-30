/**
 * Writes in-app notifications (NTF-03) for one user or for a role, at a branch or company-wide.
 * A notification with a `key` is written once: a job that runs again the same day finds it.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { notifications } from "../../db/schema";
import { newId } from "../../lib/ids";

export interface NotificationInput {
  readonly audience: { readonly userId: string } | { readonly roleKey: string };
  readonly branchId: string | null;
  readonly type: string;
  readonly title: string;
  readonly body?: string | null;
  readonly link?: string | null;
  readonly data?: Record<string, unknown>;
  /** Written once per key (and audience and branch). */
  readonly key?: string;
}

export async function notify(database: DbOrTx, input: NotificationInput): Promise<boolean> {
  const audience = "userId" in input.audience ? input.audience : null;
  const role = "roleKey" in input.audience ? input.audience.roleKey : null;
  if (input.key) {
    const [existing] = await database
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.type, input.type),
          audience ? eq(notifications.userId, audience.userId) : isNull(notifications.userId),
          role ? eq(notifications.roleKey, role) : isNull(notifications.roleKey),
          input.branchId
            ? eq(notifications.branchId, input.branchId)
            : isNull(notifications.branchId),
          sql`${notifications.data}->>'key' = ${input.key}`,
        ),
      )
      .limit(1);
    if (existing) return false;
  }
  await database.insert(notifications).values({
    id: newId(),
    userId: audience?.userId ?? null,
    roleKey: role,
    branchId: input.branchId,
    type: input.type,
    title: input.title,
    body: input.body ?? null,
    link: input.link ?? null,
    data: { ...(input.data ?? {}), ...(input.key ? { key: input.key } : {}) },
  });
  return true;
}
