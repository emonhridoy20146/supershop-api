/**
 * CUS-07 and CUS-13 (D-197): the consent records that count for a customer. For a customer under
 * `sms.guardianAge`, a "yes" to anything but fulfilment counts only when a guardian gave it.
 */
import { businessDateOf, effectiveConsentEvents, isMinorOn } from "@supershop/shared";
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { customers } from "../../db/schema";
import { getSetting } from "../org/settings.service";
import * as consents from "./consents.repository";
import type { ConsentRow } from "./consents.repository";

/** Whether the customer is under the guardian age today (unknown birth date: no). */
export async function isMinor(
  database: DbOrTx,
  customerId: string,
  now = new Date(),
): Promise<boolean> {
  const [row] = await database
    .select({ birthDate: customers.birthDate })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!row?.birthDate) return false;
  const age = await getSetting("sms.guardianAge", undefined, database);
  return isMinorOn(row.birthDate, businessDateOf(now), age);
}

/** Every record that counts, oldest first, for `consentAllows`. */
export async function effectiveEventsOf(
  database: DbOrTx,
  customerId: string,
): Promise<ConsentRow[]> {
  const [events, minor] = await Promise.all([
    consents.consentEventsOf(database, customerId),
    isMinor(database, customerId),
  ]);
  return effectiveConsentEvents(events, minor);
}

/** Whether the customer has said yes to the loyalty programme (or it is not required). */
export async function earnsPoints(database: DbOrTx, customerId: string): Promise<boolean> {
  if (!(await getSetting("loyalty.consentRequired", undefined, database))) return true;
  const events = await effectiveEventsOf(database, customerId);
  const latest = events.filter((event) => event.purpose === "loyalty").at(-1);
  return latest?.action === "grant";
}

/** The customers among `customerIds` who have said yes to loyalty, as it counts now (CUS-13). */
export async function loyaltyMembers(
  database: DbOrTx,
  customerIds: readonly string[],
  now = new Date(),
): Promise<Set<string>> {
  if (customerIds.length === 0) return new Set();
  const [events, people, age] = await Promise.all([
    consents.loyaltyEventsOf(database, customerIds),
    database
      .select({ id: customers.id, birthDate: customers.birthDate })
      .from(customers)
      .where(inArray(customers.id, [...customerIds])),
    getSetting("sms.guardianAge", undefined, database),
  ]);
  const today = businessDateOf(now);
  const members = people.filter((person) => {
    const own = events.filter((event) => event.customerId === person.id);
    const counted = effectiveConsentEvents(own, isMinorOn(person.birthDate, today, age));
    return counted.at(-1)?.action === "grant";
  });
  return new Set(members.map((person) => person.id));
}
