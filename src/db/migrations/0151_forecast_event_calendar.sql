CREATE TYPE "public"."forecast_event_recurrence" AS ENUM('once', 'hijri', 'yearly', 'monthly', 'dated');--> statement-breakpoint
CREATE TYPE "public"."standard_forecast_event" AS ENUM('ramadan', 'eid_ul_fitr', 'eid_ul_adha', 'shab_e_barat', 'durga_puja', 'pohela_boishakh', 'payday');--> statement-breakpoint
CREATE TABLE "forecast_event_dates" (
	"event_id" uuid NOT NULL,
	"cycle" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "forecast_event_dates_event_id_cycle_pk" PRIMARY KEY("event_id","cycle"),
	CONSTRAINT "forecast_event_dates_window_ck" CHECK ("forecast_event_dates"."ends_on" >= "forecast_event_dates"."starts_on")
);
--> statement-breakpoint
CREATE TABLE "promotion_forecast_lifts" (
	"promotion_id" uuid PRIMARY KEY NOT NULL,
	"uplift_bp" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "promotion_forecast_lifts_uplift_ck" CHECK ("promotion_forecast_lifts"."uplift_bp" between 0 and 50000)
);
--> statement-breakpoint
ALTER TABLE "forecast_events" ALTER COLUMN "starts_on" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ALTER COLUMN "ends_on" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "recurrence" "forecast_event_recurrence" DEFAULT 'once' NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "hijri_month" integer;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "hijri_day" integer;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "month" integer;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "day_of_month" integer;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "length_days" integer;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "ramp_up_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "ramp_up_bp" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "ramp_down_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "ramp_down_bp" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "forecast_events" ADD COLUMN "standard_key" "standard_forecast_event";--> statement-breakpoint
ALTER TABLE "forecast_event_dates" ADD CONSTRAINT "forecast_event_dates_event_id_forecast_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."forecast_events"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "forecast_event_dates" ADD CONSTRAINT "forecast_event_dates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "forecast_event_dates" ADD CONSTRAINT "forecast_event_dates_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "promotion_forecast_lifts" ADD CONSTRAINT "promotion_forecast_lifts_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "promotion_forecast_lifts" ADD CONSTRAINT "promotion_forecast_lifts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "forecast_event_dates_created_by_idx" ON "forecast_event_dates" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "forecast_event_dates_updated_by_idx" ON "forecast_event_dates" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "promotion_forecast_lifts_updated_by_idx" ON "promotion_forecast_lifts" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "forecast_events" ADD CONSTRAINT "forecast_events_standard_key_uq" UNIQUE("standard_key");--> statement-breakpoint
ALTER TABLE "forecast_events" ADD CONSTRAINT "forecast_events_rule_ck" CHECK (case "forecast_events"."recurrence"
        when 'once' then "forecast_events"."starts_on" is not null and "forecast_events"."ends_on" is not null
          and num_nonnulls("forecast_events"."hijri_month", "forecast_events"."hijri_day", "forecast_events"."month", "forecast_events"."day_of_month", "forecast_events"."length_days") = 0
        when 'hijri' then num_nonnulls("forecast_events"."hijri_month", "forecast_events"."hijri_day", "forecast_events"."length_days") = 3
          and num_nonnulls("forecast_events"."starts_on", "forecast_events"."ends_on", "forecast_events"."month", "forecast_events"."day_of_month") = 0
        when 'yearly' then num_nonnulls("forecast_events"."month", "forecast_events"."day_of_month", "forecast_events"."length_days") = 3
          and num_nonnulls("forecast_events"."starts_on", "forecast_events"."ends_on", "forecast_events"."hijri_month", "forecast_events"."hijri_day") = 0
        when 'monthly' then num_nonnulls("forecast_events"."day_of_month", "forecast_events"."length_days") = 2
          and num_nonnulls("forecast_events"."starts_on", "forecast_events"."ends_on", "forecast_events"."hijri_month", "forecast_events"."hijri_day", "forecast_events"."month") = 0
        else "forecast_events"."length_days" is not null
          and num_nonnulls("forecast_events"."starts_on", "forecast_events"."ends_on", "forecast_events"."hijri_month", "forecast_events"."hijri_day", "forecast_events"."month", "forecast_events"."day_of_month") = 0
        end);--> statement-breakpoint
ALTER TABLE "forecast_events" ADD CONSTRAINT "forecast_events_ranges_ck" CHECK (coalesce("forecast_events"."hijri_month" between 1 and 12, true) and coalesce("forecast_events"."hijri_day" between 1 and 30, true)
        and coalesce("forecast_events"."month" between 1 and 12, true) and coalesce("forecast_events"."day_of_month" between 1 and 31, true)
        and coalesce("forecast_events"."length_days" between 1 and 60, true)
        and "forecast_events"."ramp_up_days" between 0 and 30 and "forecast_events"."ramp_down_days" between 0 and 30
        and "forecast_events"."ramp_up_bp" between -9000 and 50000 and "forecast_events"."ramp_down_bp" between -9000 and 50000
        and ("forecast_events"."ramp_up_days" > 0 or "forecast_events"."ramp_up_bp" = 0) and ("forecast_events"."ramp_down_days" > 0 or "forecast_events"."ramp_down_bp" = 0));