CREATE TYPE "public"."geocoder" AS ENUM('barikoi', 'fake');--> statement-breakpoint
CREATE TABLE "geocode_cache" (
	"address_key" text PRIMARY KEY NOT NULL,
	"provider" "geocoder" NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "geocoded" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "geocode_attempted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "geocode_cache_created_idx" ON "geocode_cache" USING btree ("created_at");