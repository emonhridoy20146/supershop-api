ALTER TYPE "public"."lease_status" ADD VALUE 'terminated';--> statement-breakpoint
CREATE TABLE "lease_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lease_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"effective_month" text NOT NULL,
	"liability_before_paisa" bigint NOT NULL,
	"liability_after_paisa" bigint NOT NULL,
	"right_of_use_adjustment_paisa" bigint DEFAULT 0 NOT NULL,
	"penalty_paisa" bigint DEFAULT 0 NOT NULL,
	"gain_paisa" bigint DEFAULT 0 NOT NULL,
	"reason" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "lease_changes_kind_ck" CHECK ("lease_changes"."kind" in ('renewal', 'termination'))
);
--> statement-breakpoint
ALTER TABLE "leases" DROP CONSTRAINT "leases_term_ck";--> statement-breakpoint
ALTER TABLE "leases" ADD COLUMN "rent_timing" text DEFAULT 'arrears' NOT NULL;--> statement-breakpoint
ALTER TABLE "leases" ADD COLUMN "escalation" jsonb;--> statement-breakpoint
ALTER TABLE "leases" ADD COLUMN "remeasurement_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "leases" ADD COLUMN "terminated_on" date;--> statement-breakpoint
ALTER TABLE "lease_changes" ADD CONSTRAINT "lease_changes_lease_id_leases_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."leases"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "lease_changes" ADD CONSTRAINT "lease_changes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "lease_changes" ADD CONSTRAINT "lease_changes_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "lease_changes" ADD CONSTRAINT "lease_changes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "lease_changes_lease_idx" ON "lease_changes" USING btree ("lease_id","created_at");--> statement-breakpoint
CREATE INDEX "lease_changes_branch_id_idx" ON "lease_changes" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "lease_changes_journal_entry_id_idx" ON "lease_changes" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "lease_changes_created_by_idx" ON "lease_changes" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_rent_timing_ck" CHECK ("leases"."rent_timing" in ('arrears', 'advance'));--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_term_ck" CHECK ("leases"."term_months" between 2 and 720);