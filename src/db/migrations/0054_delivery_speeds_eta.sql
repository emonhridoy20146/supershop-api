CREATE TYPE "public"."delivery_speed" AS ENUM('scheduled', 'express', 'next_day');--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_delayed';--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD COLUMN "express_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD COLUMN "express_surcharge_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD COLUMN "express_minutes" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD COLUMN "next_day_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "speed" "delivery_speed" DEFAULT 'scheduled' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "eta_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delay_notified_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "orders_eta_idx" ON "orders" USING btree ("eta_at");--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_express_ck" CHECK ("delivery_zones"."express_surcharge_paisa" >= 0 and "delivery_zones"."express_minutes" between 15 and 720);