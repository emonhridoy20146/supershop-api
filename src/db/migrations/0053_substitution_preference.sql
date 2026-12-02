CREATE TYPE "public"."substitution_preference" AS ENUM('call_me', 'send_similar', 'skip');--> statement-breakpoint
ALTER TABLE "cart_items" ADD COLUMN "substitution" "substitution_preference";--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "substitution" "substitution_preference";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "substitution_preference" "substitution_preference" DEFAULT 'call_me' NOT NULL;