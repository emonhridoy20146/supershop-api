ALTER TYPE "public"."vat_note_source" ADD VALUE 'supplier_claim';--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD COLUMN "vat_paisa" bigint;