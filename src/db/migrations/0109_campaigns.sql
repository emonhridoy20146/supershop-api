CREATE TYPE "public"."automation_trigger" AS ENUM('birthday', 'first_purchase', 'after_purchase', 'lapsed', 'tier_changed', 'points_expiring', 'cart_abandoned');--> statement-breakpoint
CREATE TYPE "public"."campaign_message_status" AS ENUM('queued', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."campaign_skip_reason" AS ENUM('no_consent', 'no_address', 'not_set_up', 'inactive_customer', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."campaign_status" AS ENUM('draft', 'scheduled', 'sending', 'active', 'paused', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."feedback_source" AS ENUM('sms_link', 'receipt_qr', 'storefront', 'staff');--> statement-breakpoint
CREATE TYPE "public"."referral_status" AS ENUM('pending', 'qualified', 'rewarded', 'cancelled');--> statement-breakpoint
CREATE TABLE "automations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"trigger" "automation_trigger" NOT NULL,
	"delay" integer DEFAULT 1 NOT NULL,
	"segment_id" uuid,
	"channel" "message_channel" NOT NULL,
	"fallback_to_sms" boolean DEFAULT false NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"promotion_id" uuid,
	"coupon_valid_days" integer DEFAULT 14 NOT NULL,
	"is_active" boolean DEFAULT false NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "automations_values_ck" CHECK ("automations"."delay" between 1 and 365 and "automations"."coupon_valid_days" between 1 and 365)
);
--> statement-breakpoint
CREATE TABLE "campaign_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"campaign_id" uuid,
	"automation_id" uuid,
	"dedupe_key" text,
	"customer_id" uuid NOT NULL,
	"status" "campaign_message_status" DEFAULT 'queued' NOT NULL,
	"skip_reason" "campaign_skip_reason",
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"channel" "message_channel",
	"coupon_id" uuid,
	"feedback_request_id" uuid,
	"message_id" uuid,
	"cost_paisa" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	CONSTRAINT "campaign_messages_source_ck" CHECK (("campaign_messages"."campaign_id" is null) <> ("campaign_messages"."automation_id" is null)),
	CONSTRAINT "campaign_messages_skip_ck" CHECK (("campaign_messages"."status" = 'skipped') = ("campaign_messages"."skip_reason" is not null)),
	CONSTRAINT "campaign_messages_cost_ck" CHECK ("campaign_messages"."cost_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"segment_id" uuid NOT NULL,
	"channel" "message_channel" NOT NULL,
	"fallback_to_sms" boolean DEFAULT false NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"promotion_id" uuid,
	"coupon_valid_days" integer DEFAULT 14 NOT NULL,
	"scheduled_at" timestamp with time zone,
	"throttle_per_minute" integer,
	"status" "campaign_status" DEFAULT 'draft' NOT NULL,
	"launched_at" timestamp with time zone,
	"launched_by" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "campaigns_values_ck" CHECK ("campaigns"."coupon_valid_days" between 1 and 365 and ("campaigns"."throttle_per_minute" is null or "campaigns"."throttle_per_minute" between 1 and 1000))
);
--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid,
	"customer_id" uuid,
	"sale_id" uuid,
	"sale_number" text,
	"request_id" uuid,
	"source" "feedback_source" NOT NULL,
	"nps" integer,
	"rating" integer,
	"comment" text,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_values_ck" CHECK (("feedback"."nps" is null or "feedback"."nps" between 0 and 10) and ("feedback"."rating" is null or "feedback"."rating" between 1 and 5) and num_nulls("feedback"."nps", "feedback"."rating", "feedback"."comment") < 3)
);
--> statement-breakpoint
CREATE TABLE "feedback_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"customer_id" uuid,
	"branch_id" uuid,
	"sale_id" uuid,
	"reference" text,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_requests_token_hash_uq" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "referrals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"referrer_id" uuid NOT NULL,
	"referee_id" uuid NOT NULL,
	"status" "referral_status" DEFAULT 'pending' NOT NULL,
	"qualify_by" date NOT NULL,
	"qualifying_sale_id" uuid,
	"qualifying_sale_number" text,
	"referrer_points" integer DEFAULT 0 NOT NULL,
	"referee_points" integer DEFAULT 0 NOT NULL,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"rewarded_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "referrals_not_self_ck" CHECK ("referrals"."referrer_id" <> "referrals"."referee_id"),
	CONSTRAINT "referrals_points_ck" CHECK ("referrals"."referrer_points" >= 0 and "referrals"."referee_points" >= 0)
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "referral_code" text;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_segment_id_segments_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."segments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaign_messages" ADD CONSTRAINT "campaign_messages_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaign_messages" ADD CONSTRAINT "campaign_messages_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaign_messages" ADD CONSTRAINT "campaign_messages_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaign_messages" ADD CONSTRAINT "campaign_messages_coupon_id_coupons_id_fk" FOREIGN KEY ("coupon_id") REFERENCES "public"."coupons"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_segment_id_segments_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."segments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_launched_by_users_id_fk" FOREIGN KEY ("launched_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_request_id_feedback_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."feedback_requests"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback_requests" ADD CONSTRAINT "feedback_requests_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "feedback_requests" ADD CONSTRAINT "feedback_requests_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referrer_id_customers_id_fk" FOREIGN KEY ("referrer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referee_id_customers_id_fk" FOREIGN KEY ("referee_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "automations_trigger_idx" ON "automations" USING btree ("trigger") WHERE "automations"."is_active";--> statement-breakpoint
CREATE INDEX "automations_segment_id_idx" ON "automations" USING btree ("segment_id");--> statement-breakpoint
CREATE INDEX "automations_promotion_id_idx" ON "automations" USING btree ("promotion_id");--> statement-breakpoint
CREATE INDEX "automations_created_by_idx" ON "automations" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "automations_updated_by_idx" ON "automations" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "campaign_messages_campaign_idx" ON "campaign_messages" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE INDEX "campaign_messages_automation_idx" ON "campaign_messages" USING btree ("automation_id","created_at");--> statement-breakpoint
CREATE INDEX "campaign_messages_queued_idx" ON "campaign_messages" USING btree ("created_at") WHERE "campaign_messages"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "campaign_messages_customer_idx" ON "campaign_messages" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "campaign_messages_coupon_id_idx" ON "campaign_messages" USING btree ("coupon_id");--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_messages_campaign_customer_uq" ON "campaign_messages" USING btree ("campaign_id","customer_id") WHERE "campaign_messages"."campaign_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_messages_automation_dedupe_uq" ON "campaign_messages" USING btree ("automation_id","customer_id","dedupe_key") WHERE "campaign_messages"."automation_id" is not null;--> statement-breakpoint
CREATE INDEX "campaigns_status_idx" ON "campaigns" USING btree ("status","scheduled_at");--> statement-breakpoint
CREATE INDEX "campaigns_segment_id_idx" ON "campaigns" USING btree ("segment_id");--> statement-breakpoint
CREATE INDEX "campaigns_promotion_id_idx" ON "campaigns" USING btree ("promotion_id");--> statement-breakpoint
CREATE INDEX "campaigns_launched_by_idx" ON "campaigns" USING btree ("launched_by");--> statement-breakpoint
CREATE INDEX "campaigns_created_by_idx" ON "campaigns" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "campaigns_updated_by_idx" ON "campaigns" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "feedback_branch_idx" ON "feedback" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "feedback_customer_id_idx" ON "feedback" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "feedback_recorded_by_idx" ON "feedback" USING btree ("recorded_by");--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_request_uq" ON "feedback" USING btree ("request_id") WHERE "feedback"."request_id" is not null;--> statement-breakpoint
CREATE INDEX "feedback_requests_customer_id_idx" ON "feedback_requests" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "feedback_requests_branch_idx" ON "feedback_requests" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "referrals_referee_uq" ON "referrals" USING btree ("referee_id");--> statement-breakpoint
CREATE INDEX "referrals_referrer_idx" ON "referrals" USING btree ("referrer_id","created_at");--> statement-breakpoint
CREATE INDEX "referrals_status_idx" ON "referrals" USING btree ("status") WHERE "referrals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "referrals_created_by_idx" ON "referrals" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "referrals_cancelled_by_idx" ON "referrals" USING btree ("cancelled_by");--> statement-breakpoint
CREATE TRIGGER feedback_append_only BEFORE UPDATE OR DELETE ON feedback FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
