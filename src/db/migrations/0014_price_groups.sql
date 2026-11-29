CREATE TABLE "price_group_prices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_group_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"price_paisa" bigint,
	"sync_version" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "price_group_prices_group_variant_uq" UNIQUE("price_group_id","variant_id"),
	CONSTRAINT "price_group_prices_price_ck" CHECK ("price_group_prices"."price_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "price_group_regions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_group_id" uuid NOT NULL,
	"region_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "price_group_regions_region_uq" UNIQUE("region_id")
);
--> statement-breakpoint
CREATE TABLE "price_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"sync_version" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "price_groups_code_uq" UNIQUE("code"),
	CONSTRAINT "price_groups_code_ck" CHECK ("price_groups"."code" ~ '^[A-Z0-9]{2,8}$')
);
--> statement-breakpoint
ALTER TABLE "price_changes" DROP CONSTRAINT "price_changes_base_price_ck";--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "price_group_id" uuid;--> statement-breakpoint
ALTER TABLE "price_group_prices" ADD CONSTRAINT "price_group_prices_price_group_id_price_groups_id_fk" FOREIGN KEY ("price_group_id") REFERENCES "public"."price_groups"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_group_prices" ADD CONSTRAINT "price_group_prices_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_group_prices" ADD CONSTRAINT "price_group_prices_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_group_regions" ADD CONSTRAINT "price_group_regions_price_group_id_price_groups_id_fk" FOREIGN KEY ("price_group_id") REFERENCES "public"."price_groups"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_group_regions" ADD CONSTRAINT "price_group_regions_region_id_regions_id_fk" FOREIGN KEY ("region_id") REFERENCES "public"."regions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_group_regions" ADD CONSTRAINT "price_group_regions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_groups" ADD CONSTRAINT "price_groups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_groups" ADD CONSTRAINT "price_groups_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "price_group_prices_variant_id_idx" ON "price_group_prices" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "price_group_prices_updated_by_idx" ON "price_group_prices" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "price_group_regions_group_idx" ON "price_group_regions" USING btree ("price_group_id");--> statement-breakpoint
CREATE INDEX "price_group_regions_created_by_idx" ON "price_group_regions" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "price_groups_name_lower_uq" ON "price_groups" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "price_groups_created_by_idx" ON "price_groups" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "price_groups_updated_by_idx" ON "price_groups" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_price_group_id_price_groups_id_fk" FOREIGN KEY ("price_group_id") REFERENCES "public"."price_groups"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "price_changes_price_group_id_idx" ON "price_changes" USING btree ("price_group_id");--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_one_target_ck" CHECK ("price_changes"."branch_id" is null or "price_changes"."price_group_id" is null);--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_base_price_ck" CHECK ("price_changes"."branch_id" is not null or "price_changes"."price_group_id" is not null or "price_changes"."new_price_paisa" is not null);--> statement-breakpoint
-- Terminals pull group prices (docs/08-offline-sync.md §4).
CREATE TRIGGER price_groups_sync_version BEFORE INSERT OR UPDATE ON price_groups
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();--> statement-breakpoint
CREATE TRIGGER price_group_prices_sync_version BEFORE INSERT OR UPDATE ON price_group_prices
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
