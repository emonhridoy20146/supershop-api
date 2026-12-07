CREATE TYPE "public"."analytics_frequency" AS ENUM('daily', 'weekly', 'monthly');--> statement-breakpoint
CREATE TYPE "public"."analytics_period" AS ENUM('yesterday', 'last_7_days', 'last_week', 'month_to_date', 'last_month', 'last_30_days');--> statement-breakpoint
CREATE TYPE "public"."analytics_run_status" AS ENUM('sent', 'failed', 'skipped');--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'analytics_report';--> statement-breakpoint
CREATE TABLE "analytics_schedule_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"run_on" date NOT NULL,
	"status" "analytics_run_status" NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"rows" integer DEFAULT 0 NOT NULL,
	"error" text,
	"message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_schedule_runs_day_uq" UNIQUE("schedule_id","run_on")
);
--> statement-breakpoint
CREATE TABLE "analytics_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"query" jsonb NOT NULL,
	"period" "analytics_period" NOT NULL,
	"frequency" "analytics_frequency" NOT NULL,
	"weekday" integer,
	"month_day" integer,
	"recipients" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"next_run_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_schedules_timing_ck" CHECK (("analytics_schedules"."frequency" <> 'weekly' or "analytics_schedules"."weekday" between 0 and 6) and ("analytics_schedules"."frequency" <> 'monthly' or "analytics_schedules"."month_day" between 1 and 28))
);
--> statement-breakpoint
CREATE TABLE "fact_basket_daily" (
	"business_date" date NOT NULL,
	"branch_id" uuid NOT NULL,
	"channel" "sale_channel" NOT NULL,
	"bills" integer NOT NULL,
	"items_milli" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_basket_daily_business_date_branch_id_channel_pk" PRIMARY KEY("business_date","branch_id","channel"),
	CONSTRAINT "fact_basket_daily_bills_ck" CHECK ("fact_basket_daily"."bills" > 0 and "fact_basket_daily"."items_milli" >= 0)
);
--> statement-breakpoint
CREATE TABLE "fact_refreshes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"sales_rows" integer NOT NULL,
	"basket_rows" integer NOT NULL,
	"stock_rows" integer NOT NULL,
	"refreshed_by" uuid,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_refreshes_range_ck" CHECK ("fact_refreshes"."to_date" >= "fact_refreshes"."from_date")
);
--> statement-breakpoint
CREATE TABLE "fact_sales_daily" (
	"business_date" date NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"channel" "sale_channel" NOT NULL,
	"qty_milli" bigint NOT NULL,
	"gross_paisa" bigint NOT NULL,
	"discount_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"cost_paisa" bigint NOT NULL,
	"returns_qty_milli" bigint NOT NULL,
	"returns_paisa" bigint NOT NULL,
	"returns_vat_paisa" bigint NOT NULL,
	"returns_cost_paisa" bigint NOT NULL,
	"lines" integer NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_sales_daily_business_date_branch_id_variant_id_channel_pk" PRIMARY KEY("business_date","branch_id","variant_id","channel"),
	CONSTRAINT "fact_sales_daily_amounts_ck" CHECK ("fact_sales_daily"."qty_milli" >= 0 and "fact_sales_daily"."returns_qty_milli" >= 0 and "fact_sales_daily"."lines" >= 0)
);
--> statement-breakpoint
CREATE TABLE "fact_stock_daily" (
	"business_date" date NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"value_paisa" bigint NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_stock_daily_business_date_branch_id_variant_id_pk" PRIMARY KEY("business_date","branch_id","variant_id")
);
--> statement-breakpoint
ALTER TABLE "analytics_schedule_runs" ADD CONSTRAINT "analytics_schedule_runs_schedule_id_analytics_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."analytics_schedules"("id") ON DELETE cascade ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "analytics_schedules" ADD CONSTRAINT "analytics_schedules_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_basket_daily" ADD CONSTRAINT "fact_basket_daily_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_refreshes" ADD CONSTRAINT "fact_refreshes_refreshed_by_users_id_fk" FOREIGN KEY ("refreshed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_sales_daily" ADD CONSTRAINT "fact_sales_daily_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_sales_daily" ADD CONSTRAINT "fact_sales_daily_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_stock_daily" ADD CONSTRAINT "fact_stock_daily_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fact_stock_daily" ADD CONSTRAINT "fact_stock_daily_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "analytics_schedules_owner_idx" ON "analytics_schedules" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "analytics_schedules_due_idx" ON "analytics_schedules" USING btree ("next_run_on") WHERE "analytics_schedules"."is_active";--> statement-breakpoint
CREATE INDEX "fact_refreshes_to_idx" ON "fact_refreshes" USING btree ("to_date");--> statement-breakpoint
CREATE INDEX "fact_refreshes_refreshed_by_idx" ON "fact_refreshes" USING btree ("refreshed_by");--> statement-breakpoint
CREATE INDEX "fact_sales_daily_branch_idx" ON "fact_sales_daily" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "fact_sales_daily_variant_idx" ON "fact_sales_daily" USING btree ("variant_id","business_date");--> statement-breakpoint
CREATE INDEX "fact_stock_daily_branch_idx" ON "fact_stock_daily" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "fact_stock_daily_variant_idx" ON "fact_stock_daily" USING btree ("variant_id","business_date");