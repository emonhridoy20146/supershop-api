CREATE TYPE "public"."do_not_call_source" AS ENUM('customer', 'staff', 'registry');--> statement-breakpoint
ALTER TYPE "public"."campaign_skip_reason" ADD VALUE 'do_not_call';--> statement-breakpoint
CREATE TABLE "do_not_call_numbers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"phone" text NOT NULL,
	"source" "do_not_call_source" NOT NULL,
	"reason" text,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	"remove_reason" text,
	CONSTRAINT "do_not_call_numbers_removed_ck" CHECK (("do_not_call_numbers"."removed_at" is null) = ("do_not_call_numbers"."removed_by" is null) and ("do_not_call_numbers"."removed_at" is null) = ("do_not_call_numbers"."remove_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "campaign_messages" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "do_not_call_numbers" ADD CONSTRAINT "do_not_call_numbers_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "do_not_call_numbers" ADD CONSTRAINT "do_not_call_numbers_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "do_not_call_numbers_active_uq" ON "do_not_call_numbers" USING btree ("phone") WHERE "do_not_call_numbers"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "do_not_call_numbers_added_by_idx" ON "do_not_call_numbers" USING btree ("added_by");--> statement-breakpoint
CREATE INDEX "do_not_call_numbers_removed_by_idx" ON "do_not_call_numbers" USING btree ("removed_by");