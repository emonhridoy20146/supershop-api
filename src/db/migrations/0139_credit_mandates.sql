CREATE TYPE "public"."credit_mandate_status" AS ENUM('pending', 'active', 'cancelled', 'failed');--> statement-breakpoint
CREATE TYPE "public"."mandate_provider" AS ENUM('bkash');--> statement-breakpoint
CREATE TABLE "credit_mandates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"provider" "mandate_provider" NOT NULL,
	"source" "credit_repayment_source" NOT NULL,
	"status" "credit_mandate_status" DEFAULT 'pending' NOT NULL,
	"max_per_charge_paisa" bigint NOT NULL,
	"day_of_month" integer NOT NULL,
	"reference" text NOT NULL,
	"provider_payment_id" text,
	"redirect_url" text,
	"agreement_id" text,
	"payer_masked" text,
	"raw" jsonb,
	"failure_reason" text,
	"activated_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"charge_period" text,
	"charge_attempts" integer DEFAULT 0 NOT NULL,
	"charged_in_period" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_mandates_reference_uq" UNIQUE("reference"),
	CONSTRAINT "credit_mandates_cap_ck" CHECK ("credit_mandates"."max_per_charge_paisa" > 0),
	CONSTRAINT "credit_mandates_day_ck" CHECK ("credit_mandates"."day_of_month" between 1 and 28),
	CONSTRAINT "credit_mandates_attempts_ck" CHECK ("credit_mandates"."charge_attempts" >= 0),
	CONSTRAINT "credit_mandates_active_ck" CHECK ("credit_mandates"."status" <> 'active' or ("credit_mandates"."agreement_id" is not null and "credit_mandates"."activated_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "mandate_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_mandates" ADD CONSTRAINT "credit_mandates_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_mandates" ADD CONSTRAINT "credit_mandates_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_mandates" ADD CONSTRAINT "credit_mandates_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_mandates" ADD CONSTRAINT "credit_mandates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "credit_mandates_customer_idx" ON "credit_mandates" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "credit_mandates_status_idx" ON "credit_mandates" USING btree ("status","day_of_month");--> statement-breakpoint
CREATE INDEX "credit_mandates_branch_id_idx" ON "credit_mandates" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "credit_mandates_cancelled_by_idx" ON "credit_mandates" USING btree ("cancelled_by");--> statement-breakpoint
CREATE INDEX "credit_mandates_created_by_idx" ON "credit_mandates" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_mandates_live_uq" ON "credit_mandates" USING btree ("customer_id") WHERE "credit_mandates"."status" in ('pending', 'active');--> statement-breakpoint
CREATE UNIQUE INDEX "credit_mandates_agreement_uq" ON "credit_mandates" USING btree ("provider","agreement_id") WHERE "credit_mandates"."agreement_id" is not null;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_mandate_id_credit_mandates_id_fk" FOREIGN KEY ("mandate_id") REFERENCES "public"."credit_mandates"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "payment_intents_mandate_id_idx" ON "payment_intents" USING btree ("mandate_id");