ALTER TYPE "public"."document_type" ADD VALUE 'vds_certificate';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'tds_certificate';--> statement-breakpoint
ALTER TABLE "withholdings" ADD COLUMN "voided_at" timestamp with time zone;