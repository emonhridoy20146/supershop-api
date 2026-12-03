ALTER TYPE "public"."serial_event" ADD VALUE 'dispatched';--> statement-breakpoint
ALTER TYPE "public"."serial_event" ADD VALUE 'supplier_returned';--> statement-breakpoint
ALTER TYPE "public"."serial_status" ADD VALUE 'supplier_returned';--> statement-breakpoint
ALTER TABLE "adjustment_items" ADD COLUMN "serial_nos" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "destruction_items" ADD COLUMN "serial_nos" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "serials" ADD COLUMN "transfer_id" uuid;--> statement-breakpoint
CREATE INDEX "serials_transfer_idx" ON "serials" USING btree ("transfer_id");