/**
 * `pnpm backup:record -- --status succeeded --started … --finished … [--kind restore_test]
 * [--size bytes] [--destination label] [--checksum sha256] [--note text]` (ADM-04/05, D-230):
 * the backup script and the monthly restore drill report each run here; the system health page
 * shows it and a failure alerts the owner.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { backupRunInputSchema, type BackupRunInput } from "@supershop/shared";

const OPTIONS = {
  kind: { type: "string" },
  status: { type: "string" },
  started: { type: "string" },
  finished: { type: "string" },
  size: { type: "string" },
  destination: { type: "string" },
  checksum: { type: "string" },
  note: { type: "string" },
} as const;

/** The command-line flags as a checked backup run. */
export function backupRunFromArgs(args: readonly string[]): BackupRunInput {
  const { values } = parseArgs({ args: [...args], options: OPTIONS, strict: true });
  return backupRunInputSchema.parse({
    kind: values.kind,
    status: values.status,
    startedAt: values.started,
    finishedAt: values.finished,
    sizeBytes: values.size,
    destination: values.destination,
    checksum: values.checksum,
    note: values.note,
  });
}

/** One run sent as JSON (`{ "kind", "status", "startedAt", "finishedAt", … }`). */
export function backupRunFromJson(text: string): BackupRunInput {
  return backupRunInputSchema.parse(JSON.parse(text) as unknown);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const input = backupRunFromArgs(process.argv.slice(2).filter((arg) => arg !== "--"));
  const { closeDatabase } = await import("./client");
  const { recordBackup } = await import("../modules/system/health.service");
  try {
    const run = await recordBackup(input);
    console.warn("Recorded:", { id: run.id, kind: run.kind, status: run.status });
  } finally {
    await closeDatabase();
  }
}
