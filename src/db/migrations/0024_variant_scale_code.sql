ALTER TABLE "variants" ADD COLUMN "scale_code" text;--> statement-breakpoint
CREATE UNIQUE INDEX "variants_scale_code_uq" ON "variants" USING btree ("scale_code");--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_scale_code_ck" CHECK ("variants"."scale_code" ~ '^[0-9]{5}$');