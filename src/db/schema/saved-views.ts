import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, updatedAt } from "./columns";
import { users } from "./users";

/**
 * Saved views of data tables (docs/05-design-system.md §6a): a user's named table state for one
 * screen, private or shared with every colleague. Not a financial record; deletable.
 */
export const savedViews = pgTable(
  "saved_views",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    screen: text().notNull(),
    name: text().notNull(),
    config: jsonb().$type<Record<string, unknown>>().notNull(),
    isShared: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("saved_views_user_screen_name_uq").on(t.userId, t.screen, sql`lower(${t.name})`),
    index("saved_views_screen_shared_idx").on(t.screen, t.isShared),
    check("saved_views_screen_ck", sql`${t.screen} ~ '^[a-z][a-z0-9]*([-.][a-z0-9]+)*$'`),
  ],
);
