import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate";
import {
  contractStepsIn,
  gatedMigrations,
  MIGRATION_GATE_ALLOWED,
  ungatedContractSteps,
} from "./migration-gate";

describe("migration gate (D-245 expand / contract)", () => {
  it("finds nothing in the gated migrations that the previous release could trip on", () => {
    expect(gatedMigrations(MIGRATIONS_FOLDER)[0]).toBe("0176_runtime_role_definer.sql");
    expect(ungatedContractSteps(MIGRATIONS_FOLDER)).toEqual([]);
  });

  it("names a decision for every allowed contract step", () => {
    for (const [file, decision] of Object.entries(MIGRATION_GATE_ALLOWED)) {
      expect(file.endsWith(".sql")).toBe(true);
      expect(decision.startsWith("D-")).toBe(true);
    }
  });

  it("spots drops, renames, type changes, NOT NULL and emptying, and lets additions through", () => {
    const found = contractStepsIn(
      "0999_example.sql",
      [
        'ALTER TABLE "customers" DROP COLUMN "phone";',
        "--> statement-breakpoint",
        'ALTER TABLE "units" RENAME COLUMN "name" TO "label";',
        'ALTER TABLE "units" ALTER COLUMN "code" SET DATA TYPE varchar(8);',
        'ALTER TABLE "units" ALTER COLUMN "code" TYPE varchar(8);',
        'ALTER TABLE "units" ALTER COLUMN "name" SET NOT NULL;',
        "DROP TABLE old_things;",
        "TRUNCATE sessions;",
        "-- DROP TABLE in a comment is fine",
        'ALTER TABLE "units" ADD COLUMN "note" text;',
        'CREATE INDEX "units_note_idx" ON "units" ("note");',
      ].join("\n"),
    );
    expect(found.map((finding) => finding.phrase)).toEqual([
      "drop column",
      "rename",
      "set data type",
      "alter column … type",
      "set not null",
      "drop table",
      "truncate",
    ]);
  });
});
