CREATE TYPE "public"."sms_template_key" AS ENUM('otp', 'order_confirmed', 'order_out_for_delivery', 'order_delivered', 'due_reminder', 'receipt_link', 'owner_daily_summary');--> statement-breakpoint
CREATE TABLE "sms_templates" (
	"key" "sms_template_key" PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "sms_templates_body_ck" CHECK (length("sms_templates"."body") between 1 and 480)
);
--> statement-breakpoint
ALTER TABLE "sms_templates" ADD CONSTRAINT "sms_templates_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "sms_templates_updated_by_idx" ON "sms_templates" USING btree ("updated_by");