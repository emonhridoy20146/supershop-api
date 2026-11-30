import { sql } from "drizzle-orm";
import { bigint, check, date, index, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, restrict } from "./columns";
import { users } from "./users";

/**
 * ORG-14: statutory rates, thresholds, calendar and labour values by the date they take effect.
 * Entries are added, never edited; one not yet in force may be removed.
 */
export const statutoryValues = pgTable(
  "statutory_values",
  {
    id: id(),
    key: text().notNull(),
    effectiveFrom: date({ mode: "string" }).notNull(),
    value: bigint({ mode: "number" }).notNull(),
    source: text().notNull(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("statutory_values_key_date_uq").on(t.key, t.effectiveFrom),
    index("statutory_values_created_by_idx").on(t.createdBy),
    check("statutory_values_value_ck", sql`${t.value} >= 0`),
  ],
);
