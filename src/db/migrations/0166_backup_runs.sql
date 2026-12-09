CREATE TYPE "public"."backup_kind" AS ENUM('backup', 'restore_test');--> statement-breakpoint
CREATE TYPE "public"."backup_status" AS ENUM('succeeded', 'failed');--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "backup_kind" NOT NULL,
	"status" "backup_status" NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"size_bytes" bigint,
	"destination" text,
	"checksum" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backup_runs_times_ck" CHECK ("backup_runs"."started_at" <= "backup_runs"."finished_at"),
	CONSTRAINT "backup_runs_size_ck" CHECK ("backup_runs"."size_bytes" is null or "backup_runs"."size_bytes" >= 0),
	CONSTRAINT "backup_runs_checksum_ck" CHECK ("backup_runs"."checksum" is null or "backup_runs"."checksum" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "backup_runs_failed_note_ck" CHECK ("backup_runs"."status" = 'succeeded' or nullif(btrim("backup_runs"."note"), '') is not null)
);
--> statement-breakpoint
CREATE INDEX "backup_runs_kind_finished_idx" ON "backup_runs" USING btree ("kind","finished_at");--> statement-breakpoint
CREATE TRIGGER "backup_runs_append_only" BEFORE UPDATE OR DELETE ON "backup_runs" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
