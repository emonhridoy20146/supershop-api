CREATE TYPE "public"."restricted_class" AS ENUM('tobacco', 'infant_formula', 'banned_packaging');--> statement-breakpoint
CREATE TABLE "product_aliases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product_id" uuid NOT NULL,
	"alias" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "bfsa_no" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "bfsa_valid_until" date;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "restricted_class" "restricted_class";--> statement-breakpoint
ALTER TABLE "product_aliases" ADD CONSTRAINT "product_aliases_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_aliases_product_alias_uq" ON "product_aliases" USING btree ("product_id",lower("alias"));--> statement-breakpoint
CREATE INDEX "product_aliases_alias_trgm_idx" ON "product_aliases" USING gin ("alias" gin_trgm_ops);