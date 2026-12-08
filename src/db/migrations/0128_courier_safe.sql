ALTER TABLE "products" ADD COLUMN "courier_safe" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "courier_hazards" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_courier_hazards_ck" CHECK ("products"."courier_hazards" <@ array['liquid', 'glass']::text[]);