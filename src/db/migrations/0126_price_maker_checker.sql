ALTER TYPE "public"."price_change_status" ADD VALUE 'pending_approval';--> statement-breakpoint
ALTER TYPE "public"."price_change_status" ADD VALUE 'rejected';--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "approved_by" uuid;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "rejected_by" uuid;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "rejected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "reject_reason" text;--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_rejected_by_users_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "price_changes_approved_by_idx" ON "price_changes" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "price_changes_rejected_by_idx" ON "price_changes" USING btree ("rejected_by");--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_rejected_ck" CHECK (("price_changes"."status"::text = 'rejected') = ("price_changes"."rejected_by" is not null and "price_changes"."rejected_at" is not null and "price_changes"."reject_reason" is not null));--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_maker_checker_ck" CHECK ("price_changes"."approved_by" is null or "price_changes"."approved_by" is distinct from "price_changes"."created_by");