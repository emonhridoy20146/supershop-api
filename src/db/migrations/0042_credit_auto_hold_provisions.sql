CREATE TABLE "credit_provisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"as_of" date NOT NULL,
	"required_paisa" bigint NOT NULL,
	"previous_paisa" bigint NOT NULL,
	"change_paisa" bigint NOT NULL,
	"detail" jsonb NOT NULL,
	"reason" text NOT NULL,
	"journal_entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "credit_provisions_amounts_ck" CHECK ("credit_provisions"."required_paisa" >= 0 and "credit_provisions"."previous_paisa" >= 0 and "credit_provisions"."change_paisa" = "credit_provisions"."required_paisa" - "credit_provisions"."previous_paisa")
);
--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "auto_hold" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_provisions" ADD CONSTRAINT "credit_provisions_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_provisions" ADD CONSTRAINT "credit_provisions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "credit_provisions_as_of_idx" ON "credit_provisions" USING btree ("as_of");--> statement-breakpoint
CREATE INDEX "credit_provisions_created_by_idx" ON "credit_provisions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "credit_provisions_journal_entry_idx" ON "credit_provisions" USING btree ("journal_entry_id");--> statement-breakpoint
-- CRD-22: a provision posting is never changed or removed; the next posting adjusts it.
CREATE TRIGGER credit_provisions_immutable BEFORE UPDATE ON credit_provisions
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();--> statement-breakpoint
CREATE TRIGGER credit_provisions_no_delete BEFORE DELETE ON credit_provisions
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
