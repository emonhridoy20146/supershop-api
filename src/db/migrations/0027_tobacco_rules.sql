CREATE TYPE "public"."sensitive_site" AS ENUM('school', 'hospital', 'playground');--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "content_count" integer;--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN "near_sensitive_site" "sensitive_site";--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_content_count_ck" CHECK ("variants"."content_count" between 1 and 10000);