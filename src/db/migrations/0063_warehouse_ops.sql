CREATE TYPE "public"."quarantine_release_to" AS ENUM('stock', 'damaged');--> statement-breakpoint
ALTER TYPE "public"."location_type" ADD VALUE 'quarantine';--> statement-breakpoint
CREATE TABLE "putaway_zone_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"zone" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "putaway_zone_rules_uq" UNIQUE("branch_id","category_id"),
	CONSTRAINT "putaway_zone_rules_zone_ck" CHECK ("putaway_zone_rules"."zone" ~ '^[A-Z0-9]{1,6}$')
);
--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD COLUMN "location_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "released_to" "quarantine_release_to";--> statement-breakpoint
ALTER TABLE "putaway_zone_rules" ADD CONSTRAINT "putaway_zone_rules_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_zone_rules" ADD CONSTRAINT "putaway_zone_rules_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_zone_rules" ADD CONSTRAINT "putaway_zone_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "putaway_zone_rules_category_id_idx" ON "putaway_zone_rules" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "putaway_zone_rules_created_by_idx" ON "putaway_zone_rules" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "putaway_tasks_location_id_idx" ON "putaway_tasks" USING btree ("location_id");--> statement-breakpoint
ALTER TABLE "quality_checks" ADD CONSTRAINT "quality_checks_released_to_ck" CHECK (("quality_checks"."released_at" is null) = ("quality_checks"."released_to" is null) and ("quality_checks"."released_at" is null) = ("quality_checks"."released_by" is null));