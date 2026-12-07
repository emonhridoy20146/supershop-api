CREATE TYPE "public"."kpi_key" AS ENUM('net_sales', 'gross_margin', 'margin_bp', 'bills', 'avg_basket', 'items_per_bill');--> statement-breakpoint
CREATE TYPE "public"."kpi_period" AS ENUM('day', 'week', 'month', 'quarter', 'year');--> statement-breakpoint
CREATE TYPE "public"."kpi_subject" AS ENUM('business', 'branch', 'staff', 'supplier', 'warehouse', 'category');--> statement-breakpoint
CREATE TABLE "kpi_targets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"subject" "kpi_subject" NOT NULL,
	"subject_id" uuid,
	"branch_id" uuid,
	"kpi" "kpi_key" NOT NULL,
	"period" "kpi_period" NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"target" bigint NOT NULL,
	"alert_below_bp" integer DEFAULT 9000 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_alerted_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "kpi_targets_subject_period_uq" UNIQUE NULLS NOT DISTINCT("subject","subject_id","branch_id","kpi","period","starts_on"),
	CONSTRAINT "kpi_targets_window_ck" CHECK ("kpi_targets"."ends_on" >= "kpi_targets"."starts_on"),
	CONSTRAINT "kpi_targets_target_ck" CHECK ("kpi_targets"."target" >= 0),
	CONSTRAINT "kpi_targets_alert_ck" CHECK ("kpi_targets"."alert_below_bp" between 1000 and 10000),
	CONSTRAINT "kpi_targets_subject_ck" CHECK (("kpi_targets"."subject" = 'business') = ("kpi_targets"."subject_id" is null))
);
--> statement-breakpoint
ALTER TABLE "kpi_targets" ADD CONSTRAINT "kpi_targets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "kpi_targets" ADD CONSTRAINT "kpi_targets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "kpi_targets" ADD CONSTRAINT "kpi_targets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "kpi_targets_window_idx" ON "kpi_targets" USING btree ("starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "kpi_targets_branch_idx" ON "kpi_targets" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "kpi_targets_created_by_idx" ON "kpi_targets" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "kpi_targets_updated_by_idx" ON "kpi_targets" USING btree ("updated_by");