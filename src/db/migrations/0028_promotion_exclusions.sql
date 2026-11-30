ALTER TABLE "categories" ADD COLUMN "promotion_excluded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "promotion_excluded" boolean DEFAULT false NOT NULL;