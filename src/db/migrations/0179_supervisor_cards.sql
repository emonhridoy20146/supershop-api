ALTER TABLE "users" DROP CONSTRAINT "users_card_hash_uq";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "card_index" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "card_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_card_index_uq" UNIQUE("card_index");