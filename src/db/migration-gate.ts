import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * D-245 zero-downtime deploys (expand / contract). While a release goes out, the previous
 * release keeps serving on the migrated database, so a migration may only add: new tables, new
 * nullable or defaulted columns, new indexes, new functions. Removing or reshaping something the
 * previous release uses (drop, rename, type change, NOT NULL on an existing column, emptying a
 * table) waits for the release after the code stopped using it, and needs a decision record in
 * `MIGRATION_GATE_ALLOWED` naming why it is safe then.
 */

/** Migrations from this number on are gated; older ones shipped before blue/green deploys. */
export const FIRST_GATED_MIGRATION = 176;

/** `<file>` → decision that allows its contract step, e.g. `"0181_drop_legacy_phone.sql": "D-250"`. */
export const MIGRATION_GATE_ALLOWED: Readonly<Record<string, string>> = {};

/** Plain phrases (lower case, single spaces) that remove or reshape something. */
const CONTRACT_PHRASES = [
  "drop table",
  "drop column",
  "drop function",
  "drop type",
  "drop view",
  "drop materialized view",
  " rename ",
  "set data type",
  "set not null",
  "truncate ",
] as const;

/** `ALTER COLUMN "qty" TYPE bigint` written by hand (https://regex101.com/?regex=alter+column+%22%3F%5Ba-z0-9_%5D%2B%22%3F+type+). */
const ALTER_COLUMN_TYPE = /alter column "?[a-z0-9_]+"? type /;
/** `-- a comment` to the end of its line (https://regex101.com/?regex=--%5B%5E%5Cn%5D*). */
const LINE_COMMENT = /--[^\n]*/g;
/** Runs of spaces, tabs and newlines (https://regex101.com/?regex=%5Cs%2B). */
const WHITESPACE = /\s+/g;

export interface GateFinding {
  readonly file: string;
  readonly phrase: string;
  readonly statement: string;
}

/** What one migration's SQL does that the previous release could trip on. */
export function contractStepsIn(file: string, text: string): GateFinding[] {
  const statements = text
    .replace(LINE_COMMENT, "")
    .split("--> statement-breakpoint")
    .join(";")
    .split(";")
    .map((statement) => ` ${statement.replace(WHITESPACE, " ").trim().toLowerCase()} `)
    .filter((statement) => statement.trim() !== "");
  return statements.flatMap((statement) => {
    const phrases: string[] = CONTRACT_PHRASES.filter((phrase) => statement.includes(phrase));
    if (ALTER_COLUMN_TYPE.test(statement)) phrases.push("alter column … type");
    return phrases.map((phrase) => ({ file, phrase: phrase.trim(), statement: statement.trim() }));
  });
}

/** The gated migrations in a folder, by file name. */
export function gatedMigrations(folder: string): string[] {
  return readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .filter(
      (name) => Number.parseInt(name.slice(0, name.indexOf("_")), 10) >= FIRST_GATED_MIGRATION,
    )
    .sort();
}

/** Contract steps in gated migrations that no decision allows. */
export function ungatedContractSteps(folder: string): GateFinding[] {
  return gatedMigrations(folder)
    .filter((name) => MIGRATION_GATE_ALLOWED[name] === undefined)
    .flatMap((name) => contractStepsIn(name, readFileSync(path.join(folder, name), "utf8")));
}
