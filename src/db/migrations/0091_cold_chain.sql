CREATE TYPE "public"."cold_deviation_kind" AS ENUM('too_warm', 'too_cold', 'missed_log');--> statement-breakpoint
CREATE TYPE "public"."cold_deviation_severity" AS ENUM('minor', 'critical');--> statement-breakpoint
CREATE TYPE "public"."cold_deviation_status" AS ENUM('open', 'acknowledged', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."cold_dispatch_condition" AS ENUM('chilled', 'frozen');--> statement-breakpoint
CREATE TYPE "public"."cold_product_action" AS ENUM('none_needed', 'moved_to_other_unit', 'sold_quickly', 'marked_down', 'returned_to_supplier', 'discarded');--> statement-breakpoint
CREATE TYPE "public"."cold_unit_kind" AS ENUM('chiller', 'display_chiller', 'freezer', 'ice_cream_freezer', 'cold_room', 'cool_box');--> statement-breakpoint
CREATE TYPE "public"."temperature_source" AS ENUM('manual', 'sensor');--> statement-breakpoint
CREATE TABLE "cold_deviations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"kind" "cold_deviation_kind" NOT NULL,
	"severity" "cold_deviation_severity" DEFAULT 'minor' NOT NULL,
	"status" "cold_deviation_status" DEFAULT 'open' NOT NULL,
	"min_temp_deci" integer NOT NULL,
	"max_temp_deci" integer NOT NULL,
	"first_reading_deci" integer,
	"peak_reading_deci" integer,
	"reading_count" integer DEFAULT 0 NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"back_in_range_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"acknowledge_note" text,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"corrective_action" text,
	"root_cause" text,
	"product_action" "cold_product_action",
	"stock_document_type" text,
	"stock_document_id" uuid,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cold_deviations_number_uq" UNIQUE("number"),
	CONSTRAINT "cold_deviations_resolved_ck" CHECK (("cold_deviations"."status" = 'resolved') = ("cold_deviations"."resolved_at" is not null and "cold_deviations"."corrective_action" is not null and "cold_deviations"."product_action" is not null)),
	CONSTRAINT "cold_deviations_stock_document_ck" CHECK (("cold_deviations"."stock_document_type" is null) = ("cold_deviations"."stock_document_id" is null) and ("cold_deviations"."stock_document_type" is null or "cold_deviations"."stock_document_type" in ('adjustment', 'destruction')))
);
--> statement-breakpoint
CREATE TABLE "cold_dispatch_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"condition" "cold_dispatch_condition" NOT NULL,
	"unit_id" uuid,
	"temperature_deci" integer NOT NULL,
	"min_temp_deci" integer NOT NULL,
	"max_temp_deci" integer NOT NULL,
	"passed" boolean NOT NULL,
	"coolant_packs" integer,
	"note" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_by" uuid
);
--> statement-breakpoint
CREATE TABLE "cold_units" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" "cold_unit_kind" NOT NULL,
	"min_temp_deci" integer NOT NULL,
	"max_temp_deci" integer NOT NULL,
	"sensor_id" text,
	"log_interval_minutes" integer DEFAULT 240 NOT NULL,
	"alert_delay_minutes" integer DEFAULT 0 NOT NULL,
	"location" text,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cold_units_code_uq" UNIQUE("branch_id","code"),
	CONSTRAINT "cold_units_range_ck" CHECK ("cold_units"."max_temp_deci" > "cold_units"."min_temp_deci"),
	CONSTRAINT "cold_units_minutes_ck" CHECK ("cold_units"."log_interval_minutes" between 5 and 1440 and "cold_units"."alert_delay_minutes" between 0 and 240)
);
--> statement-breakpoint
CREATE TABLE "temperature_logs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"temperature_deci" integer NOT NULL,
	"min_temp_deci" integer NOT NULL,
	"max_temp_deci" integer NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	"source" "temperature_source" NOT NULL,
	"deviation_id" uuid,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recorded_by" uuid
);
--> statement-breakpoint
ALTER TABLE "cold_deviations" ADD CONSTRAINT "cold_deviations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_deviations" ADD CONSTRAINT "cold_deviations_unit_id_cold_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."cold_units"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_deviations" ADD CONSTRAINT "cold_deviations_acknowledged_by_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_deviations" ADD CONSTRAINT "cold_deviations_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_dispatch_checks" ADD CONSTRAINT "cold_dispatch_checks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_dispatch_checks" ADD CONSTRAINT "cold_dispatch_checks_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_dispatch_checks" ADD CONSTRAINT "cold_dispatch_checks_unit_id_cold_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."cold_units"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_dispatch_checks" ADD CONSTRAINT "cold_dispatch_checks_checked_by_users_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_units" ADD CONSTRAINT "cold_units_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cold_units" ADD CONSTRAINT "cold_units_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "temperature_logs" ADD CONSTRAINT "temperature_logs_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "temperature_logs" ADD CONSTRAINT "temperature_logs_unit_id_cold_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."cold_units"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "temperature_logs" ADD CONSTRAINT "temperature_logs_deviation_id_cold_deviations_id_fk" FOREIGN KEY ("deviation_id") REFERENCES "public"."cold_deviations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "temperature_logs" ADD CONSTRAINT "temperature_logs_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "cold_deviations_open_uq" ON "cold_deviations" USING btree ("unit_id","kind") WHERE "cold_deviations"."status" <> 'resolved';--> statement-breakpoint
CREATE INDEX "cold_deviations_branch_status_idx" ON "cold_deviations" USING btree ("branch_id","status","opened_at");--> statement-breakpoint
CREATE INDEX "cold_deviations_unit_idx" ON "cold_deviations" USING btree ("unit_id","opened_at");--> statement-breakpoint
CREATE INDEX "cold_deviations_acknowledged_by_idx" ON "cold_deviations" USING btree ("acknowledged_by");--> statement-breakpoint
CREATE INDEX "cold_deviations_resolved_by_idx" ON "cold_deviations" USING btree ("resolved_by");--> statement-breakpoint
CREATE INDEX "cold_dispatch_checks_order_idx" ON "cold_dispatch_checks" USING btree ("order_id","condition","checked_at");--> statement-breakpoint
CREATE INDEX "cold_dispatch_checks_branch_idx" ON "cold_dispatch_checks" USING btree ("branch_id","checked_at");--> statement-breakpoint
CREATE INDEX "cold_dispatch_checks_unit_id_idx" ON "cold_dispatch_checks" USING btree ("unit_id");--> statement-breakpoint
CREATE INDEX "cold_dispatch_checks_checked_by_idx" ON "cold_dispatch_checks" USING btree ("checked_by");--> statement-breakpoint
CREATE UNIQUE INDEX "cold_units_sensor_uq" ON "cold_units" USING btree ("sensor_id") WHERE "cold_units"."sensor_id" is not null;--> statement-breakpoint
CREATE INDEX "cold_units_created_by_idx" ON "cold_units" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "temperature_logs_unit_read_idx" ON "temperature_logs" USING btree ("unit_id","read_at");--> statement-breakpoint
CREATE INDEX "temperature_logs_branch_read_idx" ON "temperature_logs" USING btree ("branch_id","read_at");--> statement-breakpoint
CREATE INDEX "temperature_logs_deviation_id_idx" ON "temperature_logs" USING btree ("deviation_id");--> statement-breakpoint
CREATE INDEX "temperature_logs_recorded_by_idx" ON "temperature_logs" USING btree ("recorded_by");--> statement-breakpoint
CREATE UNIQUE INDEX "temperature_logs_sensor_uq" ON "temperature_logs" USING btree ("unit_id","read_at") WHERE "temperature_logs"."source" = 'sensor';--> statement-breakpoint
CREATE SEQUENCE IF NOT EXISTS cold_deviation_number_seq;--> statement-breakpoint
-- D-156: temperature logs and dispatch checks are append-only records.
CREATE TRIGGER temperature_logs_append_only BEFORE UPDATE OR DELETE ON temperature_logs FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER cold_dispatch_checks_append_only BEFORE UPDATE OR DELETE ON cold_dispatch_checks FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
