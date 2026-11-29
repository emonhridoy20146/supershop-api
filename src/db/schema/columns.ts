import { bigint, timestamp, uuid } from "drizzle-orm/pg-core";

/** Foreign keys are `on delete restrict` unless noted (docs/03-database.md §1). */
export const restrict = { onDelete: "restrict", onUpdate: "restrict" } as const;

/** Primary key: UUIDv7 supplied by the application (`lib/ids.ts`), never by the database. */
export const id = () => uuid().primaryKey();

export const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

export const createdAt = () => timestamptz().notNull().defaultNow();

/** Set by the application on every update (docs/03-database.md §1). */
export const updatedAt = () => timestamptz().notNull().defaultNow();

/**
 * Change-feed version for tables the desktop POS pulls. Always assigned by the
 * `set_sync_version` trigger from the global `sync_version_seq` (docs/08-offline-sync.md §4);
 * the default is never visible.
 */
export const syncVersion = () => bigint({ mode: "number" }).notNull().default(0);

/** Money: integer paisa in a `bigint` column (docs/07-business-rules.md §1). */
export const paisaColumn = () => bigint({ mode: "number" });

/** Quantity: integer milli-units in a `bigint` column (docs/07-business-rules.md §2). */
export const milliColumn = () => bigint({ mode: "number" });
