CREATE TABLE "loyalty_liability_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_date" date NOT NULL,
	"opening_points" integer NOT NULL,
	"closing_points" integer NOT NULL,
	"opening_liability_paisa" bigint NOT NULL,
	"closing_liability_paisa" bigint NOT NULL,
	"movements" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"expected_redemption_bp" integer NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "loyalty_liability_runs_amounts_ck" CHECK ("loyalty_liability_runs"."opening_points" >= 0 and "loyalty_liability_runs"."closing_points" >= 0 and "loyalty_liability_runs"."opening_liability_paisa" >= 0 and "loyalty_liability_runs"."closing_liability_paisa" >= 0 and "loyalty_liability_runs"."expected_redemption_bp" between 1 and 10000)
);
--> statement-breakpoint
ALTER TABLE "loyalty_liability_runs" ADD CONSTRAINT "loyalty_liability_runs_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loyalty_liability_runs" ADD CONSTRAINT "loyalty_liability_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_liability_runs_date_uq" ON "loyalty_liability_runs" USING btree ("business_date");--> statement-breakpoint
CREATE INDEX "loyalty_liability_runs_journal_entry_idx" ON "loyalty_liability_runs" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "loyalty_liability_runs_created_by_idx" ON "loyalty_liability_runs" USING btree ("created_by");--> statement-breakpoint
CREATE TRIGGER "loyalty_liability_runs_append_only" BEFORE UPDATE OR DELETE ON "loyalty_liability_runs" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
