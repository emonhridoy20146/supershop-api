ALTER TYPE "public"."document_type" ADD VALUE 'replenishment';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'pick_list';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'shipment';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'gate_pass';--> statement-breakpoint
DROP INDEX "shipments_transfer_id_idx";--> statement-breakpoint
ALTER TABLE "pick_lists" ADD COLUMN "location_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "pick_lists" ADD CONSTRAINT "pick_lists_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "pick_lists_location_id_idx" ON "pick_lists" USING btree ("location_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pick_lists_live_ref_uq" ON "pick_lists" USING btree ("ref_type","ref_id") WHERE "pick_lists"."status" <> 'cancelled';--> statement-breakpoint
CREATE UNIQUE INDEX "shipments_transfer_uq" ON "shipments" USING btree ("transfer_id");