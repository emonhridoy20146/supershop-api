ALTER TYPE "public"."document_type" ADD VALUE 'vat_transfer_challan';--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "challan_no" text;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "vehicle_no" text;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "carrier_name" text;--> statement-breakpoint
ALTER TABLE "vat_notes" ADD COLUMN "party_address" text;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_challan_no_uq" UNIQUE("challan_no");