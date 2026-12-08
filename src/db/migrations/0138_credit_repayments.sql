CREATE TYPE "public"."credit_repayment_source" AS ENUM('statement_link', 'app');--> statement-breakpoint
CREATE TYPE "public"."credit_transfer_claim_status" AS ENUM('pending', 'verified', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."file_purpose" ADD VALUE 'transfer_slip';--> statement-breakpoint
ALTER TYPE "public"."payment_intent_purpose" ADD VALUE 'credit_repayment';--> statement-breakpoint
ALTER TYPE "public"."payment_refund_reason" ADD VALUE 'overpaid';--> statement-breakpoint
CREATE TABLE "credit_transfer_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"source" "credit_repayment_source" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"bank_name" text NOT NULL,
	"reference" text NOT NULL,
	"transferred_on" date NOT NULL,
	"slip_file_id" uuid,
	"note" text,
	"status" "credit_transfer_claim_status" DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"customer_payment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_transfer_claims_amount_ck" CHECK ("credit_transfer_claims"."amount_paisa" > 0),
	CONSTRAINT "credit_transfer_claims_decision_ck" CHECK (("credit_transfer_claims"."status" = 'pending' and "credit_transfer_claims"."decided_at" is null and "credit_transfer_claims"."customer_payment_id" is null)
        or ("credit_transfer_claims"."status" = 'verified' and "credit_transfer_claims"."decided_at" is not null and "credit_transfer_claims"."customer_payment_id" is not null)
        or ("credit_transfer_claims"."status" = 'rejected' and "credit_transfer_claims"."decided_at" is not null and "credit_transfer_claims"."customer_payment_id" is null and "credit_transfer_claims"."decision_note" is not null))
);
--> statement-breakpoint
ALTER TABLE "payment_intents" DROP CONSTRAINT "payment_intents_purpose_ck";--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "intent_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_slip_file_id_files_id_fk" FOREIGN KEY ("slip_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_customer_payment_id_customer_payments_id_fk" FOREIGN KEY ("customer_payment_id") REFERENCES "public"."customer_payments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "credit_transfer_claims_customer_idx" ON "credit_transfer_claims" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "credit_transfer_claims_status_idx" ON "credit_transfer_claims" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "credit_transfer_claims_branch_id_idx" ON "credit_transfer_claims" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "credit_transfer_claims_slip_file_id_idx" ON "credit_transfer_claims" USING btree ("slip_file_id");--> statement-breakpoint
CREATE INDEX "credit_transfer_claims_decided_by_idx" ON "credit_transfer_claims" USING btree ("decided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_transfer_claims_reference_uq" ON "credit_transfer_claims" USING btree (lower("reference")) WHERE "credit_transfer_claims"."status" <> 'rejected';--> statement-breakpoint
CREATE UNIQUE INDEX "credit_transfer_claims_payment_uq" ON "credit_transfer_claims" USING btree ("customer_payment_id") WHERE "credit_transfer_claims"."customer_payment_id" is not null;--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_intent_id_payment_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_payments_intent_uq" ON "customer_payments" USING btree ("intent_id") WHERE "customer_payments"."intent_id" is not null;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_purpose_ck" CHECK (("payment_intents"."purpose" = 'pos_sale' and "payment_intents"."terminal_id" is not null) or ("payment_intents"."purpose" = 'online_order' and "payment_intents"."order_id" is not null) or ("payment_intents"."purpose"::text = 'credit_repayment' and "payment_intents"."customer_id" is not null and "payment_intents"."order_id" is null and "payment_intents"."terminal_id" is null));