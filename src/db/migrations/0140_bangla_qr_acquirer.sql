CREATE TYPE "public"."payment_dispute_reason" AS ENUM('not_authorised', 'not_received', 'duplicate', 'amount_differs', 'refund_not_processed', 'other');--> statement-breakpoint
CREATE TYPE "public"."payment_dispute_status" AS ENUM('open', 'responded', 'won', 'lost');--> statement-breakpoint
ALTER TYPE "public"."file_purpose" ADD VALUE 'dispute_evidence';--> statement-breakpoint
ALTER TYPE "public"."settlement_line_match" ADD VALUE 'outlet_mismatch';--> statement-breakpoint
ALTER TYPE "public"."settlement_line_match" ADD VALUE 'dispute';--> statement-breakpoint
CREATE TABLE "payment_disputes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" "payment_intent_provider" NOT NULL,
	"intent_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"case_reference" text NOT NULL,
	"reason" "payment_dispute_reason" NOT NULL,
	"status" "payment_dispute_status" DEFAULT 'open' NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"lost_paisa" bigint,
	"opened_on" date NOT NULL,
	"respond_by" date NOT NULL,
	"note" text,
	"response" text,
	"resolution_note" text,
	"journal_entry_id" uuid,
	"settlement_id" uuid,
	"created_by" uuid NOT NULL,
	"responded_by" uuid,
	"resolved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"responded_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_disputes_amount_ck" CHECK ("payment_disputes"."amount_paisa" > 0),
	CONSTRAINT "payment_disputes_lost_ck" CHECK (("payment_disputes"."status" = 'lost') = ("payment_disputes"."lost_paisa" is not null) and ("payment_disputes"."lost_paisa" is null or ("payment_disputes"."lost_paisa" > 0 and "payment_disputes"."lost_paisa" <= "payment_disputes"."amount_paisa"))),
	CONSTRAINT "payment_disputes_deadline_ck" CHECK ("payment_disputes"."respond_by" >= "payment_disputes"."opened_on")
);
--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "sub_merchant_id" text;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD COLUMN "sub_merchant_id" text;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD COLUMN "dispute_id" uuid;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_intent_id_payment_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_settlement_id_payment_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."payment_settlements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_responded_by_users_id_fk" FOREIGN KEY ("responded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_disputes" ADD CONSTRAINT "payment_disputes_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_disputes_case_uq" ON "payment_disputes" USING btree ("provider",lower("case_reference"));--> statement-breakpoint
CREATE INDEX "payment_disputes_intent_id_idx" ON "payment_disputes" USING btree ("intent_id");--> statement-breakpoint
CREATE INDEX "payment_disputes_branch_status_idx" ON "payment_disputes" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "payment_disputes_status_respond_by_idx" ON "payment_disputes" USING btree ("status","respond_by");--> statement-breakpoint
CREATE INDEX "payment_disputes_settlement_id_idx" ON "payment_disputes" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "payment_disputes_created_by_idx" ON "payment_disputes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payment_disputes_responded_by_idx" ON "payment_disputes" USING btree ("responded_by");--> statement-breakpoint
CREATE INDEX "payment_disputes_resolved_by_idx" ON "payment_disputes" USING btree ("resolved_by");--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_dispute_id_payment_disputes_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."payment_disputes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "payment_settlement_lines_dispute_id_idx" ON "payment_settlement_lines" USING btree ("dispute_id");