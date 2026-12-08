CREATE TYPE "public"."recall_authority" AS ENUM('bfsa', 'bsti', 'dgda', 'dncrp', 'other');--> statement-breakpoint
CREATE TYPE "public"."recall_authority_method" AS ENUM('letter', 'email', 'portal', 'phone', 'in_person');--> statement-breakpoint
CREATE TYPE "public"."recall_disclosure_kind" AS ENUM('authority', 'public');--> statement-breakpoint
CREATE TYPE "public"."recall_public_channel" AS ENUM('newspaper', 'website', 'in_store', 'social_media', 'sms_broadcast', 'press_release', 'other');--> statement-breakpoint
CREATE TYPE "public"."consumer_case_authority" AS ENUM('dncrp', 'mobile_court', 'consumer_court', 'other');--> statement-breakpoint
CREATE TYPE "public"."consumer_case_event_kind" AS ENUM('received', 'response_submitted', 'hearing_scheduled', 'hearing_held', 'decision', 'payment', 'note');--> statement-breakpoint
CREATE TYPE "public"."consumer_case_status" AS ENUM('received', 'responded', 'hearing', 'settled', 'penalised', 'dismissed', 'withdrawn');--> statement-breakpoint
CREATE TABLE "recall_disclosures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recall_id" uuid NOT NULL,
	"kind" "recall_disclosure_kind" NOT NULL,
	"authority" "recall_authority",
	"method" "recall_authority_method",
	"channel" "recall_public_channel",
	"recipient" text NOT NULL,
	"reference" text,
	"made_at" timestamp with time zone NOT NULL,
	"summary" text NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recall_disclosures_kind_ck" CHECK (("recall_disclosures"."kind" = 'authority' and "recall_disclosures"."authority" is not null and "recall_disclosures"."method" is not null and "recall_disclosures"."channel" is null) or ("recall_disclosures"."kind" = 'public' and "recall_disclosures"."channel" is not null and "recall_disclosures"."authority" is null and "recall_disclosures"."method" is null))
);
--> statement-breakpoint
CREATE TABLE "consumer_case_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"kind" "consumer_case_event_kind" NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text,
	"hearing_on" date,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_case_events_hearing_ck" CHECK (("consumer_case_events"."kind" = 'hearing_scheduled') = ("consumer_case_events"."hearing_on" is not null))
);
--> statement-breakpoint
CREATE TABLE "consumer_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"authority" "consumer_case_authority" NOT NULL,
	"reference_no" text NOT NULL,
	"received_on" date NOT NULL,
	"respond_by" date,
	"complainant_name" text NOT NULL,
	"complainant_phone" text,
	"customer_id" uuid,
	"ticket_id" uuid,
	"sale_id" uuid,
	"allegation" text NOT NULL,
	"sections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "consumer_case_status" DEFAULT 'received' NOT NULL,
	"next_hearing_on" date,
	"assigned_to" uuid,
	"decided_on" date,
	"decision_note" text,
	"fine_paisa" bigint,
	"complainant_share_paisa" bigint,
	"compensation_paisa" bigint,
	"paid_on" date,
	"payment_reference" text,
	"expense_id" uuid,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reply_reminded_on" date,
	"hearing_reminded_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_cases_reference_uq" UNIQUE("authority","reference_no"),
	CONSTRAINT "consumer_cases_respond_by_ck" CHECK ("consumer_cases"."respond_by" is null or "consumer_cases"."respond_by" >= "consumer_cases"."received_on"),
	CONSTRAINT "consumer_cases_decided_ck" CHECK (("consumer_cases"."status" in ('settled', 'penalised', 'dismissed', 'withdrawn')) = ("consumer_cases"."decided_on" is not null)),
	CONSTRAINT "consumer_cases_fine_ck" CHECK (("consumer_cases"."status" = 'penalised') = ("consumer_cases"."fine_paisa" is not null and "consumer_cases"."fine_paisa" > 0)),
	CONSTRAINT "consumer_cases_share_ck" CHECK ("consumer_cases"."complainant_share_paisa" is null or ("consumer_cases"."complainant_share_paisa" >= 0 and "consumer_cases"."complainant_share_paisa" <= "consumer_cases"."fine_paisa")),
	CONSTRAINT "consumer_cases_compensation_ck" CHECK ("consumer_cases"."compensation_paisa" is null or "consumer_cases"."compensation_paisa" >= 0),
	CONSTRAINT "consumer_cases_paid_ck" CHECK (("consumer_cases"."paid_on" is null) = ("consumer_cases"."payment_reference" is null) and ("consumer_cases"."paid_on" is null or "consumer_cases"."decided_on" is not null))
);
--> statement-breakpoint
ALTER TABLE "recalls" ADD COLUMN "authority_notice_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recalls" ADD COLUMN "authority_alerted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "statutory_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "statutory_warned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "statutory_breached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_disclosures" ADD CONSTRAINT "recall_disclosures_recall_id_recalls_id_fk" FOREIGN KEY ("recall_id") REFERENCES "public"."recalls"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recall_disclosures" ADD CONSTRAINT "recall_disclosures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_case_events" ADD CONSTRAINT "consumer_case_events_case_id_consumer_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."consumer_cases"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_case_events" ADD CONSTRAINT "consumer_case_events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_expense_id_expenses_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expenses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consumer_cases" ADD CONSTRAINT "consumer_cases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "recall_disclosures_recall_idx" ON "recall_disclosures" USING btree ("recall_id","kind");--> statement-breakpoint
CREATE INDEX "recall_disclosures_created_by_idx" ON "recall_disclosures" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "consumer_case_events_case_idx" ON "consumer_case_events" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "consumer_case_events_created_by_idx" ON "consumer_case_events" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "consumer_cases_branch_status_idx" ON "consumer_cases" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "consumer_cases_customer_idx" ON "consumer_cases" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "consumer_cases_ticket_idx" ON "consumer_cases" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "consumer_cases_sale_idx" ON "consumer_cases" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "consumer_cases_assigned_idx" ON "consumer_cases" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "consumer_cases_expense_idx" ON "consumer_cases" USING btree ("expense_id");--> statement-breakpoint
CREATE INDEX "consumer_cases_created_by_idx" ON "consumer_cases" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "tickets_statutory_due_idx" ON "tickets" USING btree ("statutory_due_at") WHERE "tickets"."statutory_due_at" is not null and "tickets"."first_responded_at" is null;--> statement-breakpoint
CREATE TRIGGER "recall_disclosures_append_only" BEFORE UPDATE OR DELETE ON "recall_disclosures" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER "consumer_case_events_append_only" BEFORE UPDATE OR DELETE ON "consumer_case_events" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
