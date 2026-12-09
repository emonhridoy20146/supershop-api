/**
 * Phase 8 exit check, API side (docs/PROGRESS.md: "staging deployed; backup restored
 * successfully; security checklist signed off"; D-245). Not part of `pnpm check`: it needs root,
 * Docker, PostgreSQL server binaries and pgBackRest, which CI does not have. Run it on a machine
 * that has them:
 *
 *   pnpm exit:phase8                      (builds supershop-api:phase8-exit from the workspace)
 *   EXIT_IMAGE=supershop-api:<release> pnpm exit:phase8      (checks a built release instead)
 *
 * On a fresh PostgreSQL cluster, with the built image only, it goes through what a production
 * release does: the migration gate on the image's migrations; ops/postgres/roles.sql; migrate
 * and seed as the non-superuser owner, which grants the runtime role; the API and worker in
 * production mode as `supershop_app`, read-only and without capabilities; a pgBackRest backup
 * with continuous WAL archiving; then ops/deploy/restore-drill.sh to a point in time, its run
 * recorded through `ops-cli record-backup --stdin`, and an independent restore proving that
 * what was written just before the target is there and what was written just after is not.
 * EXIT_KEEP=1 keeps the cluster, containers and files for inspection.
 */
import { execFileSync, spawnSync, type ExecFileSyncOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startS3Stub, type S3Stub } from "../test/s3-stub";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKSPACE = path.resolve(API_ROOT, "..");
const WORK = process.env.EXIT_WORKDIR ?? "/srv/supershop-exit";
const CLUSTER = "exit8";
const PORT = 5440;
const DRILL_PORT = 5441;
const CHECK_PORT = 5442;
const API_PORT = 4540;
const IMAGE = process.env.EXIT_IMAGE ?? "supershop-api:phase8-exit";
const CONTAINERS = ["supershop-exit-api", "supershop-exit-worker"] as const;
const KEEP = process.env.EXIT_KEEP === "1";
const PASSWORD_BYTES = 18;
const SEED_PASSWORD_BYTES = 9;
const CIPHER_BYTES = 24;
const SECRET_BYTES = 32;
const OUTPUT_TAIL_CHARS = 4000;
const POLL_MS = 1000;
const MS_PER_SECOND = 1000;
const SETUP_TIMEOUT_MS = 120_000;
const START_SECONDS = 90;
const ARCHIVE_SECONDS = 120;
const MARKER_GAP_MS = 2000;
const NOTE_CHARS = 400;
const UNAUTHORIZED = 401;
const CONFIG_MODE = 0o640;
const SECRET_FILE_MODE = 0o600;
const DATA_DIR_MODE = 0o700;
const ownerPassword = randomBytes(PASSWORD_BYTES).toString("hex");
const appPassword = randomBytes(PASSWORD_BYTES).toString("hex");
const seedPassword = `Exit-${randomBytes(SEED_PASSWORD_BYTES).toString("hex")}`;
const ownerUrl = `postgres://supershop_owner:${ownerPassword}@127.0.0.1:${String(PORT)}/supershop`;
const appUrl = `postgres://supershop_app:${appPassword}@127.0.0.1:${String(PORT)}/supershop`;
const pgbackrestConfig = path.join(WORK, "pgbackrest.conf");

/** A major-version directory name: matches "17", rejects "17.2" and "common" (https://regex101.com/?regex=%5E%5Cd%2B%24). */
const MAJOR_VERSION = /^\d+$/;

function pgVersion(): string {
  const versions = readdirSync("/usr/lib/postgresql").filter((name) => MAJOR_VERSION.test(name));
  const chosen = process.env.EXIT_PG_VERSION ?? versions.sort((a, b) => Number(b) - Number(a))[0];
  if (!chosen) throw new Error("no PostgreSQL server under /usr/lib/postgresql");
  return chosen;
}
const VERSION = pgVersion();
const PG_BIN = `/usr/lib/postgresql/${VERSION}/bin`;

function run(command: string, args: readonly string[], options: ExecFileSyncOptions = {}): string {
  try {
    return execFileSync(command, [...args], { encoding: "utf8", stdio: "pipe", ...options })
      .toString()
      .trim();
  } catch (error) {
    const failed = error as { stdout?: Buffer | string; stderr?: Buffer | string };
    const output = `${String(failed.stdout ?? "")}\n${String(failed.stderr ?? "")}`.trim();
    throw new Error(`${command} ${args.join(" ")} failed:\n${output.slice(-OUTPUT_TAIL_CHARS)}`, {
      cause: error,
    });
  }
}

/** A command as the postgres operating-system user, with extra environment. */
function asPostgres(args: readonly string[], env: Record<string, string> = {}): string {
  const assignments = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return run("runuser", ["-u", "postgres", "--", "env", ...assignments, ...args], { cwd: "/tmp" });
}

function pgbackrest(args: readonly string[]): string {
  return asPostgres(["pgbackrest", "--stanza=supershop", ...args], {
    PGBACKREST_CONFIG: pgbackrestConfig,
  });
}

/**
 * The image's ops command line, as the table owner (the deploy's migrate step). The CLI reports
 * on stderr, so both streams are returned; a non-zero exit throws with them.
 */
function opsCli(args: readonly string[], env: Record<string, string>, input?: string): string {
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--network",
      "host",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--init",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      ...flags,
      IMAGE,
      "node",
      "dist/ops-cli.js",
      ...args,
    ],
    { encoding: "utf8", input: input ?? "" },
  );
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (result.status !== 0) {
    throw new Error(`ops-cli ${args.join(" ")} failed:\n${output.slice(-OUTPUT_TAIL_CHARS)}`);
  }
  return output;
}

async function query<Row extends pg.QueryResultRow>(
  url: string,
  text: string,
  values: readonly unknown[] = [],
): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<Row>(text, [...values])).rows;
  } finally {
    await client.end();
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` once a second until it holds, for at most `seconds`. */
async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  seconds: number,
): Promise<void> {
  const deadline = Date.now() + seconds * MS_PER_SECOND;
  const attempt = async (): Promise<void> => {
    if (await check().catch(() => false)) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(POLL_MS);
    await attempt();
  };
  await attempt();
}

function removeEverything(): void {
  CONTAINERS.forEach((name) => {
    try {
      run("docker", ["rm", "-f", name]);
    } catch {
      // not running
    }
  });
  try {
    run("pg_dropcluster", [VERSION, CLUSTER, "--stop"]);
  } catch {
    // no cluster yet
  }
  rmSync(WORK, { recursive: true, force: true });
}

let s3: S3Stub;

beforeAll(async () => {
  if (process.getuid?.() !== 0) throw new Error("the phase-8 exit check runs as root");
  run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  run("pgbackrest", ["version"]);
  removeEverything();
  mkdirSync(path.join(WORK, "repo"), { recursive: true });
  ["spool", "log", "drill-log"].forEach((dir) => mkdirSync(path.join(WORK, dir)));
  writeFileSync(
    pgbackrestConfig,
    [
      "[global]",
      `repo1-path=${WORK}/repo`,
      "repo1-retention-full=2",
      "repo1-bundle=y",
      "repo1-block=y",
      "repo1-cipher-type=aes-256-cbc",
      `repo1-cipher-pass=${randomBytes(CIPHER_BYTES).toString("hex")}`,
      "compress-type=zst",
      "start-fast=y",
      "archive-async=y",
      `spool-path=${WORK}/spool`,
      `lock-path=${WORK}/spool`,
      `log-path=${WORK}/log`,
      "log-level-console=warn",
      "",
      "[supershop]",
      `pg1-path=/var/lib/postgresql/${VERSION}/${CLUSTER}`,
      `pg1-port=${String(PORT)}`,
      "",
    ].join("\n"),
    { mode: CONFIG_MODE },
  );
  run("chown", ["-R", "postgres", WORK]);
  s3 = await startS3Stub("0.0.0.0");
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await s3?.close();
  if (!KEEP) removeEverything();
});

describe("phase 8 exit, API side (D-245)", () => {
  it("builds the release image, or takes the one given", () => {
    if (!process.env.EXIT_IMAGE) {
      const proxy = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"].flatMap((key) =>
        process.env[key] ? ["--build-arg", `${key}=${process.env[key] ?? ""}`] : [],
      );
      run(
        "docker",
        [
          "build",
          "--network",
          "host",
          ...proxy,
          "-f",
          "api/ops/deploy/Dockerfile",
          "-t",
          IMAGE,
          ".",
        ],
        { cwd: WORKSPACE, env: { ...process.env, DOCKER_BUILDKIT: "1" } },
      );
    }
    expect(run("docker", ["run", "--rm", IMAGE, "id", "-un"])).toBe("node");
  });

  it("passes the migration gate on the image's own migrations", () => {
    expect(opsCli(["check-migrations"], {})).toContain("Migration gate passed");
  });

  it("creates the server's roles and database with ops/postgres/roles.sql", async () => {
    run("pg_createcluster", [VERSION, CLUSTER, "--port", String(PORT)]);
    writeFileSync(
      `/etc/postgresql/${VERSION}/${CLUSTER}/conf.d/90-supershop.conf`,
      [
        "wal_level = replica",
        "archive_mode = on",
        `archive_command = 'PGBACKREST_CONFIG=${pgbackrestConfig} pgbackrest --stanza=supershop archive-push %p'`,
        "archive_timeout = 60s",
        "password_encryption = scram-sha-256",
        "",
      ].join("\n"),
    );
    run("pg_ctlcluster", [VERSION, CLUSTER, "start"]);
    asPostgres([
      "psql",
      "-p",
      String(PORT),
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      `owner_password=${ownerPassword}`,
      "-v",
      `app_password=${appPassword}`,
      "-f",
      path.join(API_ROOT, "ops/postgres/roles.sql"),
    ]);
    const roles = await query<{ name: string; superuser: boolean; bypass: boolean }>(
      ownerUrl,
      `select rolname as name, rolsuper as superuser, rolbypassrls as bypass from pg_roles
       where rolname in ('supershop_owner', 'supershop_app') order by rolname`,
    );
    expect(roles).toEqual([
      { name: "supershop_app", superuser: false, bypass: true },
      { name: "supershop_owner", superuser: false, bypass: false },
    ]);
  });

  it("migrates and seeds as the non-superuser owner, which grants the runtime role", async () => {
    const owner = {
      NODE_ENV: "production",
      DATABASE_URL: ownerUrl,
      DATABASE_APP_ROLE: "supershop_app",
    };
    expect(opsCli(["migrate"], owner)).toContain("Migrations applied.");
    const seedEnv = {
      ...productionEnv(ownerUrl),
      SEED_OWNER_PHONE: "01700000000",
      SEED_OWNER_PASSWORD: seedPassword,
    };
    expect(opsCli(["seed"], seedEnv)).toContain("Seed complete");
    // Twice: the seed runs on every deploy and only adds what is missing.
    expect(opsCli(["seed"], seedEnv)).toContain("Seed complete");

    const owned = await query<{ n: number }>(
      ownerUrl,
      `select count(*)::int as n from pg_class c join pg_namespace s on s.oid = c.relnamespace
       where s.nspname in ('public', 'pgboss') and pg_get_userbyid(c.relowner) <> 'supershop_owner'
         and c.relkind in ('r', 'p', 'S', 'v', 'm')
         and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')`,
    );
    // Extension members (pg_stat_statements' views) belong to the superuser that created them.
    expect(owned[0]?.n).toBe(0);
    const refused = await query<{ code: string }>(
      appUrl,
      `select case when has_table_privilege('stock_movements', 'update')
         or has_table_privilege('audit_log', 'delete') or has_table_privilege('units', 'truncate')
         then 'too much' else 'ok' end as code`,
    );
    expect(refused[0]?.code).toBe("ok");
  });

  it("serves in production mode as the runtime role: API and worker, read-only containers", async () => {
    const envFile = path.join(WORK, "api.env");
    writeFileSync(
      envFile,
      Object.entries({ ...productionEnv(appUrl), API_PORT: String(API_PORT), API_WORKERS: "2" })
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
      { mode: SECRET_FILE_MODE },
    );
    const common = [
      "run",
      "-d",
      "--network",
      "host",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--init",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--env-file",
      envFile,
    ];
    run("docker", [...common, "--name", "supershop-exit-api", IMAGE]);
    run("docker", [...common, "--name", "supershop-exit-worker", IMAGE, "node", "dist/worker.js"]);
    const base = `http://127.0.0.1:${String(API_PORT)}/api/v1`;
    await waitFor(
      "API readiness",
      async () => (await fetch(`${base}/health/ready`)).ok,
      START_SECONDS,
    );
    const wrong = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "owner", password: "not-the-password-1" }),
    });
    expect(wrong.status).toBe(UNAUTHORIZED);
    await waitFor(
      "the worker",
      async () => run("docker", ["logs", "supershop-exit-worker"]).includes("worker started"),
      START_SECONDS,
    );
    const runs = await query<{ n: number }>(appUrl, "select count(*)::int as n from pgboss.queue");
    expect(runs[0]?.n).toBeGreaterThan(0);
  });

  it("backs up, restores to a point in time with the drill script, and records the drill", async () => {
    pgbackrest(["stanza-create"]);
    pgbackrest(["check"]);
    pgbackrest(["--type=full", "backup"]);

    await query(
      appUrl,
      `insert into units (id, code, name, allows_fraction)
       values (gen_random_uuid(), 'exa', 'Before the target', false)`,
    );
    await pause(MARKER_GAP_MS);
    const [moment] = await query<{ at: string }>(
      appUrl,
      `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') || '+00' as at`,
    );
    const target = moment?.at ?? "";
    await pause(MARKER_GAP_MS);
    await query(
      appUrl,
      `insert into units (id, code, name, allows_fraction)
       values (gen_random_uuid(), 'exb', 'After the target', false)`,
    );
    const [segment] = await query<{ wal: string }>(
      ownerUrl,
      "select pg_walfile_name(pg_current_wal_lsn()) as wal",
    );
    asPostgres(["psql", "-p", String(PORT), "-Atc", "select pg_switch_wal()"]);
    await waitFor(
      "the WAL with both markers to be archived",
      async () => {
        const [archiver] = await query<{ wal: string | null }>(
          appUrl,
          "select last_archived_wal as wal from pg_stat_archiver",
        );
        return (archiver?.wal ?? "") >= (segment?.wal ?? "~");
      },
      ARCHIVE_SECONDS,
    );

    const started = new Date().toISOString();
    const drill = asPostgres(
      [
        "bash",
        path.join(API_ROOT, "ops/deploy/restore-drill.sh"),
        "--repo",
        "1",
        "--target",
        target,
      ],
      {
        PGBACKREST_CONFIG: pgbackrestConfig,
        PG_BIN,
        DRILL_DATA: path.join(WORK, "drill"),
        DRILL_PORT: String(DRILL_PORT),
        LOG_DIR: path.join(WORK, "drill-log"),
        REPORT_TARGET: "nobody@127.0.0.1",
        REPORT_KEY: "/nonexistent",
      },
    );
    const outcome = drill.split("\n").find((line) => line.startsWith("succeeded: ")) ?? drill;
    expect(outcome).toContain(`succeeded: restored to ${target}`);
    expect(outcome).toContain("audit gaps: 0");
    expect(existsSync(path.join(WORK, "drill"))).toBe(false);

    // The drill's report, as report-backup.sh hands it to the live release.
    const report = JSON.stringify({
      kind: "restore_test",
      status: "succeeded",
      startedAt: started,
      finishedAt: new Date().toISOString(),
      destination: "phase-8 exit check, pgbackrest repo1",
      note: outcome.replace("succeeded: ", "").slice(0, NOTE_CHARS),
    });
    expect(opsCli(["record-backup", "--stdin"], productionEnv(appUrl), report)).toContain(
      "Recorded:",
    );
    const recorded = await query<{ n: number }>(
      appUrl,
      "select count(*)::int as n from backup_runs where kind = 'restore_test' and status = 'succeeded'",
    );
    expect(recorded[0]?.n).toBe(1);

    // An independent restore to the same moment: the marker before it is there, the one after
    // it is not.
    const copy = path.join(WORK, "check");
    mkdirSync(copy, { mode: DATA_DIR_MODE });
    run("chown", ["postgres", copy]);
    pgbackrest([
      "--repo=1",
      `--pg1-path=${copy}`,
      "--type=time",
      `--target=${target}`,
      "--target-action=promote",
      "--archive-mode=off",
      "restore",
    ]);
    writeFileSync(path.join(copy, "postgresql.conf"), "listen_addresses = 'localhost'\n");
    writeFileSync(path.join(copy, "pg_hba.conf"), "local all postgres peer\n");
    const checkLog = path.join(WORK, "check.log");
    writeFileSync(checkLog, "");
    run("chown", ["-R", "postgres", copy, checkLog]);
    // The copy's restore_command is a bare pgbackrest call: it finds the repository through
    // PGBACKREST_CONFIG, as under the drill script.
    asPostgres(
      [
        `${PG_BIN}/pg_ctl`,
        "-D",
        copy,
        "-w",
        "-l",
        checkLog,
        "-o",
        `-p ${String(CHECK_PORT)} -c archive_mode=off`,
        "start",
      ],
      { PGBACKREST_CONFIG: pgbackrestConfig },
    );
    try {
      await waitFor(
        "the copy to leave recovery",
        async () =>
          asPostgres(["psql", "-p", String(CHECK_PORT), "-Atc", "select pg_is_in_recovery()"]) ===
          "f",
        ARCHIVE_SECONDS,
      );
      const markers = asPostgres([
        "psql",
        "-p",
        String(CHECK_PORT),
        "-d",
        "supershop",
        "-Atc",
        "select string_agg(code, ',' order by code) from units where code like 'ex%'",
      ]);
      expect(markers).toBe("exa");
    } finally {
      asPostgres([`${PG_BIN}/pg_ctl`, "-D", copy, "-m", "fast", "stop"]);
    }
  });

  it("keeps WAL archiving healthy after all of it (the wal_archiving_failed rule)", async () => {
    const [archiver] = await query<{ ok: boolean }>(
      appUrl,
      `select last_archived_time is not null
         and (last_failed_time is null or last_archived_time > last_failed_time) as ok
       from pg_stat_archiver`,
    );
    expect(archiver?.ok).toBe(true);
  });
});

/** The production settings the API refuses to start without (src/config/env.ts), stubbed. */
function productionEnv(databaseUrl: string): Record<string, string> {
  return {
    NODE_ENV: "production",
    DATABASE_URL: databaseUrl,
    SESSION_SECRET: sessionSecret,
    CORS_ORIGINS: "https://shop.example.com.bd",
    PUBLIC_WEB_URL: "https://shop.example.com.bd",
    RATE_LIMIT_STORE: "postgres",
    LOG_LEVEL: "info",
    STORAGE_DRIVER: "s3",
    S3_ENDPOINT: s3.endpoint,
    S3_BUCKET: "supershop-files",
    S3_ACCESS_KEY_ID: "exit-check",
    S3_SECRET_ACCESS_KEY: "exit-check",
    // Never reached: no SMS is sent by this check.
    SMS_PROVIDER: "sslwireless",
    SMS_API_URL: "https://sms.invalid/api",
    SMS_API_TOKEN: "exit-check",
    SMS_SENDER_ID: "SUPERSHOP",
  };
}
const sessionSecret = randomBytes(SECRET_BYTES).toString("hex");
