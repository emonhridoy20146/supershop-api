/**
 * The production command line (D-245). The image runs compiled JavaScript only, so the deploy,
 * backup and restore-drill scripts call:
 *
 *   node dist/ops-cli.js check-migrations            (the expand/contract gate on the image's own
 *                                                     migrations, src/db/migration-gate.ts)
 *   node dist/ops-cli.js migrate                     (as the table owner; see src/db/migrate.ts)
 *   node dist/ops-cli.js seed                        (idempotent base data, every deploy; 03 §5)
 *   node dist/ops-cli.js restore-point <label>       (a named point-in-time-recovery target,
 *                                                     marked by deploy.sh before migrating)
 *   node dist/ops-cli.js record-backup --status …    (see src/db/record-backup.ts)
 *   node dist/ops-cli.js record-backup --stdin       (one JSON run on standard input: what the
 *                                                     database server sends over its SSH key)
 */
export {};

const [command, ...args] = process.argv.slice(2);

async function migrateCommand(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { runMigrations } = await import("./db/migrate");
  await runMigrations(url, process.env.DATABASE_APP_ROLE || undefined);
  console.warn("Migrations applied.");
}

/** Letters, digits, dots, dashes and underscores, e.g. `before-2026.12.1` (https://regex101.com/?regex=%5E%5BA-Za-z0-9._-%5D%7B1%2C60%7D%24). */
const RESTORE_POINT_LABEL = /^[A-Za-z0-9._-]{1,60}$/;

async function restorePointCommand(): Promise<void> {
  const url = process.env.DATABASE_URL;
  const label = args[0] ?? "";
  if (!url) throw new Error("DATABASE_URL is not set");
  if (!RESTORE_POINT_LABEL.test(label)) throw new Error(`invalid restore point label: ${label}`);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url, application_name: "supershop-deploy" });
  await client.connect();
  try {
    const result = await client.query<{ lsn: string }>(
      "select pg_create_restore_point($1)::text as lsn",
      [label],
    );
    console.warn(`Restore point ${label} at ${result.rows[0]?.lsn ?? "?"}.`);
  } finally {
    await client.end();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

async function checkMigrationsCommand(): Promise<void> {
  const { MIGRATIONS_FOLDER } = await import("./db/migrate");
  const { gatedMigrations, ungatedContractSteps } = await import("./db/migration-gate");
  const findings = ungatedContractSteps(MIGRATIONS_FOLDER);
  if (findings.length > 0) {
    findings.forEach((finding) =>
      console.error(`${finding.file}: ${finding.phrase} — ${finding.statement}`),
    );
    throw new Error("migrations remove or reshape something the live release uses (D-245)");
  }
  console.warn(
    `Migration gate passed (${String(gatedMigrations(MIGRATIONS_FOLDER).length)} gated).`,
  );
}

async function seedCommand(): Promise<void> {
  const { seedDatabase, seedOptionsFromEnv } = await import("./db/seed");
  const { db, closeDatabase } = await import("./db/client");
  try {
    const options = seedOptionsFromEnv(process.env);
    const result = await db.transaction((tx) => seedDatabase(tx, options));
    console.warn("Seed complete:", { ...result, generatedOwnerPassword: undefined });
    if (result.generatedOwnerPassword) {
      // First deploy only: shown once on the operator's terminal, never logged elsewhere.
      console.warn(
        `\nOwner account created. Sign in as "${options.owner.username}" with this temporary password:\n\n  ${result.generatedOwnerPassword}\n`,
      );
    }
  } finally {
    await closeDatabase();
  }
}

async function recordBackupCommand(): Promise<void> {
  const { backupRunFromArgs, backupRunFromJson } = await import("./db/record-backup");
  const input =
    args[0] === "--stdin" ? backupRunFromJson(await readStdin()) : backupRunFromArgs(args);
  const { closeDatabase } = await import("./db/client");
  const { recordBackup } = await import("./modules/system/health.service");
  try {
    const run = await recordBackup(input);
    console.warn("Recorded:", { id: run.id, kind: run.kind, status: run.status });
  } finally {
    await closeDatabase();
  }
}

const COMMANDS: Readonly<Record<string, () => Promise<void>>> = {
  "check-migrations": checkMigrationsCommand,
  migrate: migrateCommand,
  seed: seedCommand,
  "restore-point": restorePointCommand,
  "record-backup": recordBackupCommand,
};

const run = command ? COMMANDS[command] : undefined;
if (!run) {
  console.error(`Usage: node dist/ops-cli.js <${Object.keys(COMMANDS).join("|")}> [options]`);
  process.exit(2);
}
try {
  await run();
} catch (error) {
  console.error(`${command ?? ""} failed:`, error);
  process.exit(1);
}
