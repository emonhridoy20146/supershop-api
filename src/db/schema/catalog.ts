import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text } from "drizzle-orm/pg-core";
import { createdAt, id, syncVersion, updatedAt } from "./columns";

/**
 * Units of measure (CAT-01). Created in phase 1 because the seed provides them; the rest of the
 * catalog schema arrives in task 2.2.
 */
export const units = pgTable(
  "units",
  {
    id: id(),
    code: text().notNull().unique("units_code_uq"),
    name: text().notNull(),
    allowsFraction: boolean().notNull(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("units_code_ck", sql`${t.code} ~ '^[a-z]{1,8}$'`)],
);
