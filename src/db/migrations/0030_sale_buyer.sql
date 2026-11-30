ALTER TABLE "sales" ADD COLUMN "buyer_name" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "buyer_address" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "buyer_bin" text;--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_buyer_bin_ck" CHECK ("buyer_bin" ~ '^[0-9]{9}([0-9]{4})?$');--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_buyer_ck" CHECK (("buyer_name" is null) = ("buyer_address" is null) and ("buyer_bin" is null or "buyer_name" is not null));