CREATE TYPE "public"."assortment_action" AS ENUM('expand', 'keep', 'review', 'delist');--> statement-breakpoint
CREATE TYPE "public"."forecast_event_kind" AS ENUM('festival', 'promotion', 'holiday', 'weather', 'other');--> statement-breakpoint
CREATE TYPE "public"."xyz_class" AS ENUM('X', 'Y', 'Z');--> statement-breakpoint
CREATE TABLE "forecast_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" "forecast_event_kind" NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"uplift_bp" integer NOT NULL,
	"branch_ids" jsonb,
	"category_ids" jsonb,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "forecast_events_window_ck" CHECK ("forecast_events"."ends_on" >= "forecast_events"."starts_on"),
	CONSTRAINT "forecast_events_uplift_ck" CHECK ("forecast_events"."uplift_bp" between -9000 and 50000)
);
--> statement-breakpoint
CREATE TABLE "forecasts" (
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"forecast_date" date NOT NULL,
	"qty_milli" bigint NOT NULL,
	"base_daily_milli" bigint NOT NULL,
	"weekday_index_bp" integer NOT NULL,
	"event_uplift_bp" integer NOT NULL,
	"promotion_uplift_bp" integer NOT NULL,
	"event_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "forecasts_branch_id_variant_id_forecast_date_pk" PRIMARY KEY("branch_id","variant_id","forecast_date"),
	CONSTRAINT "forecasts_qty_ck" CHECK ("forecasts"."qty_milli" >= 0 and "forecasts"."base_daily_milli" >= 0)
);
--> statement-breakpoint
CREATE TABLE "variant_classes" (
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"abc" "abc_class" NOT NULL,
	"xyz" "xyz_class" NOT NULL,
	"sales_paisa" bigint NOT NULL,
	"qty_milli" bigint NOT NULL,
	"margin_paisa" bigint NOT NULL,
	"cv_bp" integer,
	"stockout_days" integer NOT NULL,
	"last_sold_on" date,
	"on_hand_milli" bigint NOT NULL,
	"action" "assortment_action" NOT NULL,
	"reason" text NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "variant_classes_branch_id_variant_id_pk" PRIMARY KEY("branch_id","variant_id")
);
--> statement-breakpoint
ALTER TABLE "forecast_events" ADD CONSTRAINT "forecast_events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD CONSTRAINT "forecast_events_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "forecasts" ADD CONSTRAINT "forecasts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "forecasts" ADD CONSTRAINT "forecasts_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "variant_classes" ADD CONSTRAINT "variant_classes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "variant_classes" ADD CONSTRAINT "variant_classes_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "forecast_events_window_idx" ON "forecast_events" USING btree ("starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "forecast_events_created_by_idx" ON "forecast_events" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "forecast_events_updated_by_idx" ON "forecast_events" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "forecasts_variant_idx" ON "forecasts" USING btree ("variant_id","forecast_date");--> statement-breakpoint
CREATE INDEX "forecasts_branch_date_idx" ON "forecasts" USING btree ("branch_id","forecast_date");--> statement-breakpoint
CREATE INDEX "variant_classes_variant_idx" ON "variant_classes" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "variant_classes_branch_class_idx" ON "variant_classes" USING btree ("branch_id","abc","xyz");