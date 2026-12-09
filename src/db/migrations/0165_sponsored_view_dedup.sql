ALTER TYPE "public"."doc_ref_type" ADD VALUE 'shelf_capture';--> statement-breakpoint
ALTER TABLE "ad_events" ADD COLUMN "visitor_hash" text;--> statement-breakpoint
ALTER TABLE "ad_events" ADD COLUMN "counted" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "ad_events_visitor_idx" ON "ad_events" USING btree ("visitor_hash","booking_id","product_id","occurred_at") WHERE "ad_events"."visitor_hash" is not null and "ad_events"."counted";--> statement-breakpoint
ALTER TABLE "ad_events" ADD CONSTRAINT "ad_events_counted_ck" CHECK ("ad_events"."kind"::text = 'impression' or ("ad_events"."counted" and "ad_events"."visitor_hash" is null));--> statement-breakpoint
-- D-227: the supplier portal reads whether a view counted (its proof shows the excluded ones),
-- never who it was served to.
GRANT SELECT (counted) ON ad_events TO supershop_supplier_portal;