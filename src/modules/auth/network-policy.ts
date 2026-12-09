/**
 * 06 §12a (task 8.2a, D-232): the back-office network allow-list and the shorter session
 * lifetimes of privileged roles, both from settings.
 */
import type { SessionClient, SettingValue } from "@supershop/shared";
import { ipAllowed } from "../../lib/ip-ranges";
import { getSetting } from "../org/settings.service";
import { SESSION_LIFETIMES } from "./session-tokens";

/** Whether a staff request (or sign-in) from this address may use this kind of session. */
export async function backOfficeAllows(ip: string | null, client: SessionClient): Promise<boolean> {
  return policyAllows(await getSetting("security.backOfficeIpAllowList"), ip, client);
}

/** The allow-list decision itself (pure, for its tests). */
export function policyAllows(
  policy: SettingValue<"security.backOfficeIpAllowList">,
  ip: string | null,
  client: SessionClient,
): boolean {
  if (!policy.enabled || !policy.clients.includes(client)) return true;
  return ipAllowed(ip, policy.ranges);
}

/** A staff session's lifetime: the principal's, shortened by any role listed in the setting. */
export async function staffSessionLifetime(
  roleKeys: readonly string[],
): Promise<{ idleMinutes: number; absoluteMinutes: number }> {
  const rows = await getSetting("security.roleSessionLifetimes");
  return rows
    .filter((row) => roleKeys.includes(row.role))
    .reduce(
      (shortest, row) => ({
        idleMinutes: Math.min(shortest.idleMinutes, row.idleMinutes),
        absoluteMinutes: Math.min(shortest.absoluteMinutes, row.absoluteMinutes),
      }),
      SESSION_LIFETIMES.staff,
    );
}
