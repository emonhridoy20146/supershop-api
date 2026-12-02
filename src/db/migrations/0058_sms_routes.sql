CREATE TYPE "public"."sms_route" AS ENUM('masking', 'non_masking');--> statement-breakpoint
ALTER TABLE "sms_messages" ADD COLUMN "route" "sms_route" DEFAULT 'masking' NOT NULL;