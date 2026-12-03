CREATE TYPE "public"."production_order_status" AS ENUM('planned', 'in_progress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."recipe_status" AS ENUM('draft', 'active', 'retired');--> statement-breakpoint
ALTER TYPE "public"."stock_movement_type" ADD VALUE 'production_out';--> statement-breakpoint
ALTER TYPE "public"."stock_movement_type" ADD VALUE 'production_in';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'production_order';--> statement-breakpoint
CREATE TABLE "production_order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"in_recipe" boolean DEFAULT true NOT NULL,
	"planned_qty_milli" bigint NOT NULL,
	"standard_qty_milli" bigint,
	"actual_qty_milli" bigint,
	"batch_id" uuid,
	"unit_cost_paisa" bigint,
	"value_paisa" bigint,
	CONSTRAINT "production_order_items_variant_uq" UNIQUE("order_id","variant_id"),
	CONSTRAINT "production_order_items_line_uq" UNIQUE("order_id","line_no"),
	CONSTRAINT "production_order_items_ck" CHECK ("production_order_items"."planned_qty_milli" >= 0 and coalesce("production_order_items"."actual_qty_milli", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "production_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"recipe_id" uuid NOT NULL,
	"output_variant_id" uuid NOT NULL,
	"status" "production_order_status" DEFAULT 'planned' NOT NULL,
	"planned_qty_milli" bigint NOT NULL,
	"planned_date" date NOT NULL,
	"location_id" uuid NOT NULL,
	"notes" text,
	"started_at" timestamp with time zone,
	"started_by" uuid,
	"business_date" date,
	"output_qty_milli" bigint,
	"rejected_qty_milli" bigint,
	"output_batch_id" uuid,
	"output_unit_cost_paisa" bigint,
	"output_value_paisa" bigint,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_orders_number_uq" UNIQUE("number"),
	CONSTRAINT "production_orders_planned_ck" CHECK ("production_orders"."planned_qty_milli" > 0),
	CONSTRAINT "production_orders_completed_ck" CHECK (("production_orders"."status" = 'completed') = ("production_orders"."completed_at" is not null and "production_orders"."output_qty_milli" is not null and "production_orders"."business_date" is not null and "production_orders"."output_value_paisa" is not null)
        and ("production_orders"."output_qty_milli" is null or "production_orders"."output_qty_milli" > 0) and coalesce("production_orders"."rejected_qty_milli", 0) >= 0),
	CONSTRAINT "production_orders_cancelled_ck" CHECK (("production_orders"."status" = 'cancelled') = ("production_orders"."cancelled_at" is not null and "production_orders"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "recipe_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recipe_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"wastage_bp" integer DEFAULT 0 NOT NULL,
	"note" text,
	CONSTRAINT "recipe_items_variant_uq" UNIQUE("recipe_id","variant_id"),
	CONSTRAINT "recipe_items_line_uq" UNIQUE("recipe_id","line_no"),
	CONSTRAINT "recipe_items_ck" CHECK ("recipe_items"."qty_milli" > 0 and "recipe_items"."wastage_bp" between 0 and 5000)
);
--> statement-breakpoint
CREATE TABLE "recipes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"name" text NOT NULL,
	"status" "recipe_status" DEFAULT 'draft' NOT NULL,
	"output_variant_id" uuid NOT NULL,
	"batch_output_qty_milli" bigint NOT NULL,
	"shelf_life_days" integer,
	"instructions" text,
	"revises_recipe_id" uuid,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"retire_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipes_code_version_uq" UNIQUE("code","version"),
	CONSTRAINT "recipes_batch_ck" CHECK ("recipes"."batch_output_qty_milli" > 0)
);
--> statement-breakpoint
ALTER TABLE "production_order_items" ADD CONSTRAINT "production_order_items_order_id_production_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."production_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_order_items" ADD CONSTRAINT "production_order_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_order_items" ADD CONSTRAINT "production_order_items_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_recipe_id_recipes_id_fk" FOREIGN KEY ("recipe_id") REFERENCES "public"."recipes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_output_variant_id_variants_id_fk" FOREIGN KEY ("output_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_output_batch_id_stock_batches_id_fk" FOREIGN KEY ("output_batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_completed_by_users_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_recipe_id_recipes_id_fk" FOREIGN KEY ("recipe_id") REFERENCES "public"."recipes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_output_variant_id_variants_id_fk" FOREIGN KEY ("output_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "production_order_items_variant_id_idx" ON "production_order_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "production_order_items_batch_id_idx" ON "production_order_items" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "production_orders_branch_date_idx" ON "production_orders" USING btree ("branch_id","planned_date","status");--> statement-breakpoint
CREATE INDEX "production_orders_recipe_id_idx" ON "production_orders" USING btree ("recipe_id");--> statement-breakpoint
CREATE INDEX "production_orders_output_variant_id_idx" ON "production_orders" USING btree ("output_variant_id");--> statement-breakpoint
CREATE INDEX "production_orders_location_id_idx" ON "production_orders" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "production_orders_output_batch_id_idx" ON "production_orders" USING btree ("output_batch_id");--> statement-breakpoint
CREATE INDEX "production_orders_started_by_idx" ON "production_orders" USING btree ("started_by");--> statement-breakpoint
CREATE INDEX "production_orders_completed_by_idx" ON "production_orders" USING btree ("completed_by");--> statement-breakpoint
CREATE INDEX "production_orders_cancelled_by_idx" ON "production_orders" USING btree ("cancelled_by");--> statement-breakpoint
CREATE INDEX "production_orders_created_by_idx" ON "production_orders" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "recipe_items_variant_id_idx" ON "recipe_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_active_output_uq" ON "recipes" USING btree ("output_variant_id") WHERE "recipes"."status" = 'active';--> statement-breakpoint
CREATE INDEX "recipes_output_variant_id_idx" ON "recipes" USING btree ("output_variant_id");--> statement-breakpoint
CREATE INDEX "recipes_created_by_idx" ON "recipes" USING btree ("created_by");